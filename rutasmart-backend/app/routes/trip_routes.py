from fastapi import APIRouter, HTTPException, Depends, Request
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session
from datetime import datetime, timezone
import uuid, csv, io, logging

from app.database import get_db
from app.models.trip import Trip, TripStatusEnum
from app.models.gps_log import GPSLog
from app.schemas.trip_schema import TripStartRequest, TripStartResponse
from app.security import require_role
from app.csv_safety import escape_cell

logger  = logging.getLogger(__name__)
router  = APIRouter(prefix="/trip", tags=["Trip Management"])
from app.rate_limit import api_identity, limiter  # one shared instance; see app/rate_limit.py

# Keyed by the signed-in user, not the client address. Behind the hosting
# proxy every conductor arrives from the same address, so an IP key made
# this one 10/minute bucket for the whole fleet. Both routes require a role,
# so a real caller always has a token; without one, api_identity falls back
# to the address. Same 10/minute, always on (not behind an off switch).
TRIP_LIMIT = "10/minute"


# 🔹 START TRIP
@router.post("/start-trip", response_model=TripStartResponse,
             dependencies=[Depends(require_role("CONDUCTOR", "ADMIN"))])
@limiter.limit(TRIP_LIMIT, key_func=api_identity)
def start_trip(body: TripStartRequest, request: Request, db: Session = Depends(get_db)):

    # 1️⃣ Prevent impossible occupancy
    if body.starting_occupancy > body.official_capacity:
        raise HTTPException(
            status_code=400,
            detail="Starting occupancy cannot exceed official capacity"
        )

    # 2️⃣ Ensure no duplicate ACTIVE trip per jeep
    existing_active = (
        db.query(Trip)
        .filter(
            Trip.jeep_code == body.jeep_code,
            Trip.status == TripStatusEnum.ACTIVE
        )
        .first()
    )

    if existing_active:
        raise HTTPException(
            status_code=409,
            detail=f"Jeep {body.jeep_code} already has an ACTIVE trip"
        )

    # 3️⃣ Generate trip_id
    trip_id = f"{datetime.now(timezone.utc).date()}_{body.jeep_code}_{body.direction}_{uuid.uuid4().hex[:4]}"

    # 4️⃣ Create trip
    now_utc = datetime.now(timezone.utc).replace(tzinfo=None)

    new_trip = Trip(
        trip_id=trip_id,
        route_id=body.route_id,
        direction=body.direction,
        recorder_id=body.recorder_id,
        jeep_code=body.jeep_code,
        official_capacity=body.official_capacity,
        starting_occupancy=body.starting_occupancy,
        status=TripStatusEnum.ACTIVE,
        start_time=now_utc,
        created_at=now_utc,
    )

    db.add(new_trip)
    db.commit()
    db.refresh(new_trip)
    logger.info("Trip started | trip=%s jeep=%s dir=%s cap=%d",
                new_trip.trip_id, body.jeep_code, body.direction, body.official_capacity)
    return TripStartResponse(
        trip_id=new_trip.trip_id,
        start_time=new_trip.start_time
    )


# 🔹 END TRIP
@router.post("/end-trip/{trip_id}",
             dependencies=[Depends(require_role("CONDUCTOR", "ADMIN"))])
@limiter.limit(TRIP_LIMIT, key_func=api_identity)
def end_trip(trip_id: str, request: Request, db: Session = Depends(get_db)):

    trip = db.query(Trip).filter(Trip.trip_id == trip_id).first()

    if not trip:
        raise HTTPException(status_code=404, detail="Trip not found")

    if trip.status != TripStatusEnum.ACTIVE:
        raise HTTPException(
            status_code=409,
            detail="Only ACTIVE trips can be ended"
        )

    trip.status   = TripStatusEnum.COMPLETED
    trip.end_time = datetime.now(timezone.utc).replace(tzinfo=None)
    db.commit()
    db.refresh(trip)
    logger.info("Trip ended | trip=%s jeep=%s", trip.trip_id, trip.jeep_code)
    return {
        "message": "Trip completed successfully",
        "trip_id": trip.trip_id,
        "end_time": trip.end_time
    }


# 🔹 EXPORT TRIP CSV
@router.get("/export/{trip_id}",
            dependencies=[Depends(require_role("CONDUCTOR", "ADMIN"))])
def export_trip_csv(trip_id: str, db: Session = Depends(get_db)):
    """Stream a completed trip and all of its GPS logs as CSV.

    CONDUCTOR or ADMIN. A read, but it emits every coordinate, timestamp and
    occupancy reading for the trip — the research dataset in bulk — so it is
    scoped alongside the write routes rather than left anonymous. Conductors
    keep access because SavedTrips and TripSummary offer the download.

    Scoped by role only for now: there is no ownership check, so any
    conductor can export any completed trip. See the ownership design
    (Phase 3B) — the same gap that lets a conductor write to another
    conductor's trip.
    """

    trip = db.query(Trip).filter(Trip.trip_id == trip_id).first()

    if not trip:
        raise HTTPException(status_code=404, detail="Trip not found")

    # 🔒 Only allow export if COMPLETED
    if trip.status != TripStatusEnum.COMPLETED:
        raise HTTPException(
            status_code=409,
            detail="Trip must be COMPLETED before export"
        )

    logs = (
        db.query(GPSLog)
        .filter(GPSLog.trip_id == trip_id)
        .order_by(GPSLog.timestamp.asc())
        .all()
    )

    if not logs:
        raise HTTPException(
            status_code=404,
            detail="No GPS logs found for this trip"
        )

    # Create CSV in memory
    output = io.StringIO()
    writer = csv.writer(output)

    # Header
    writer.writerow([
        "log_id",
        "trip_id",
        "device_id",
        "latitude",
        "longitude",
        "accuracy",
        "gps_quality_flag",
        "occupancy_count",
        "over_capacity_flag",
        "timestamp",
        # KPI instrumentation columns
        "gps_timestamp",           # browser GPS fix time (KPI #7 — jitter)
        "client_seq",              # payload sequence number (KPI #5 — lost logs)
        "client_online_event_at",  # reconnect event time (KPI #6 — flush latency)
    ])

    # Stored times are naive UTC. They are written as ISO 8601 with a "Z"
    # suffix so every value states it is UTC; the CSV importer strips the "Z".
    def _utc(ts):
        return ts.isoformat() + "Z" if ts else None

    # Rows. Client-supplied text (log_id, trip_id, device_id) is protected
    # against spreadsheet formula execution while writing only; stored values
    # are untouched and the CSV importer reverses it exactly (app/csv_safety.py).
    for log in logs:
        writer.writerow([escape_cell(v) for v in [
            log.log_id,
            log.trip_id,
            log.device_id,
            log.latitude,
            log.longitude,
            log.accuracy,
            log.gps_quality_flag,
            log.occupancy_count,
            log.over_capacity_flag,
            _utc(log.timestamp),
            _utc(log.gps_timestamp),
            log.client_seq,
            _utc(log.client_online_event_at),
        ]])

    output.seek(0)

    filename = f"{trip_id}_export.csv"

    return StreamingResponse(
        iter([output.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename={filename}"}
    )
