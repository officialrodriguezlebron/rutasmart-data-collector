from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import ValidationError
from sqlalchemy import insert
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session
from datetime import datetime, timezone
from typing import Optional
import uuid, logging

from app.database import get_db
from app.models.gps_log import GPSLog, GPSQualityEnum
from app.models.trip import Trip, TripStatusEnum
from app.rate_limit import (
    GPS_BATCH_MAX_SIZE, GPS_BATCH_RATE_LIMIT_PER_MINUTE, GPS_BATCH_USER_RATE_LIMIT_PER_MINUTE,
    GPS_RATE_LIMIT_PER_MINUTE, GPS_USER_RATE_LIMIT_PER_MINUTE,
    gps_identity, gps_limits_disabled, gps_user_identity, limiter,
)
from app.schemas.gps_schema import (
    GPSBatchCreate, GPSBatchItemResult, GPSBatchResponse, GPSLogCreate, GPSLogResponse,
)
from app.security import require_role

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/log", tags=["GPS Logs"])

# GPS acceptance envelope around the route (app/analytics/route_geometry.py).
from app.analytics.route_geometry import ENVELOPE_LAT, ENVELOPE_LON  # noqa: E402
LAT_MIN, LAT_MAX = ENVELOPE_LAT
LON_MIN, LON_MAX = ENVELOPE_LON


# ── Per-record rules, shared by the single and the batch endpoint ────────────
# Both endpoints call these, so a log stored through either one is classified
# exactly the same way. They are the original single-endpoint rules, moved
# here unchanged.

def _classify(log: GPSLogCreate):
    """(gps_quality, out_of_corridor).

    GPS corridor check is soft — it never rejects, it flags instead. Hard
    rejection was removed: a conductor detouring slightly or GPS drifting
    outside the bounding box would silently produce an empty trip. Out-of-
    corridor logs are forced to POOR regardless of reported accuracy, so they
    are excluded from DBSCAN spatial clustering while their occupancy_count is
    preserved for load factor and demand intensity computation.
    """
    out_of_corridor = not (
        LAT_MIN <= log.latitude <= LAT_MAX and
        LON_MIN <= log.longitude <= LON_MAX
    )
    if out_of_corridor:
        quality = GPSQualityEnum.POOR
    elif log.accuracy <= 20:
        quality = GPSQualityEnum.GOOD
    elif log.accuracy <= 50:
        quality = GPSQualityEnum.ACCEPTABLE
    else:
        quality = GPSQualityEnum.POOR
    return quality, out_of_corridor


def _gps_ts(log: GPSLogCreate) -> Optional[datetime]:
    """gps_timestamp: sent as epoch-ms integer → naive UTC DateTime."""
    if log.gps_timestamp is None:
        return None
    try:
        return datetime.fromtimestamp(
            log.gps_timestamp / 1000.0, tz=timezone.utc
        ).replace(tzinfo=None)  # store as naive UTC, consistent with other cols
    except (OSError, OverflowError, ValueError):
        return None  # malformed value — store NULL rather than reject


def _online_at(log: GPSLogCreate) -> Optional[datetime]:
    """client_online_event_at: sent as ISO-8601 string → DateTime."""
    if log.client_online_event_at is None:
        return None
    try:
        return datetime.fromisoformat(
            log.client_online_event_at.replace("Z", "+00:00")
        ).replace(tzinfo=None)
    except ValueError:
        return None


def _build_row(log: GPSLogCreate, trip: Trip) -> GPSLog:
    """One GPSLog row, stamped with the server receive time.

    `timestamp` is the server time at which this record is processed, exactly
    as for the single endpoint. It is taken per record, never once per batch,
    so a batch does not collapse its records onto one instant.
    """
    quality, out_of_corridor = _classify(log)
    over_capacity = log.occupancy_count > trip.official_capacity
    if over_capacity:
        logger.warning("Over capacity | trip=%s occ=%d cap=%d",
                       log.trip_id, log.occupancy_count, trip.official_capacity)
    if out_of_corridor:
        # No coordinates in the log: the stored row (trip + seq) has them.
        logger.warning("Out-of-corridor GPS | trip=%s seq=%s accuracy=%.1f quality=%s",
                       log.trip_id, log.client_seq, log.accuracy, quality.value)
    return GPSLog(
        log_id=f"{log.trip_id}_{uuid.uuid4().hex[:6]}",
        trip_id=log.trip_id,
        device_id=log.device_id,
        latitude=log.latitude,
        longitude=log.longitude,
        accuracy=log.accuracy,
        occupancy_count=log.occupancy_count,
        over_capacity_flag=over_capacity,
        gps_quality_flag=quality,
        gps_timestamp=_gps_ts(log),
        client_seq=log.client_seq,
        client_online_event_at=_online_at(log),
        timestamp=datetime.now(timezone.utc).replace(tzinfo=None),
    )


def _same_observation(row: GPSLog, log: GPSLogCreate) -> bool:
    """True when a stored row is the same reading as an incoming one.

    A replay of the same queued log matches on every captured field. A
    different reading that reuses a (trip_id, client_seq) pair, for example
    after a device lost its sequence counter, does not, and must not be
    silently treated as already stored.
    """
    return (row.latitude == log.latitude and row.longitude == log.longitude
            and row.accuracy == log.accuracy
            and row.occupancy_count == log.occupancy_count
            and row.gps_timestamp == _gps_ts(log))


# ── Single log (unchanged contract) ──────────────────────────────────────────

@router.post("/", response_model=GPSLogResponse,
             dependencies=[Depends(require_role("CONDUCTOR", "ADMIN"))])
@limiter.limit("%d/minute" % GPS_RATE_LIMIT_PER_MINUTE, key_func=gps_identity,
               exempt_when=gps_limits_disabled)
@limiter.limit("%d/minute" % GPS_USER_RATE_LIMIT_PER_MINUTE, key_func=gps_user_identity,
               exempt_when=gps_limits_disabled)
def create_gps_log(request: Request, log: GPSLogCreate, db: Session = Depends(get_db)):

    # device_id already validated by Pydantic Field(min_length=3)
    # but keep an explicit strip-check for whitespace-only strings
    if not log.device_id.strip():
        raise HTTPException(
            status_code=400,
            detail="Valid Device ID is required"
        )

    trip = db.query(Trip).filter(Trip.trip_id == log.trip_id).first()
    if not trip:
        raise HTTPException(status_code=404, detail="Trip not found")

    if trip.status != TripStatusEnum.ACTIVE:
        raise HTTPException(
            status_code=400,
            detail="Cannot log data. Trip is not ACTIVE."
        )

    new_log = _build_row(log, trip)

    # ── Idempotent insert on (trip_id, client_seq) ───────────────────────────
    # The PWA re-sends logs after an interrupted flush: it only rewrites its
    # offline queue once a whole flush completes, so a reload mid-flush replays
    # everything in that pass, including rows already stored. Returning the
    # existing row instead of inserting a second one keeps the queue
    # converging — the client sees 200, drops the log and moves on — without
    # duplicating GPS points that DBSCAN would then cluster on.
    #
    # client_seq is optional, so a payload without one cannot be deduplicated
    # and is inserted as before.
    if log.client_seq is not None:
        existing = (
            db.query(GPSLog)
            .filter(GPSLog.trip_id == log.trip_id,
                    GPSLog.client_seq == log.client_seq)
            .first()
        )
        if existing is not None:
            logger.info("Duplicate log ignored | trip=%s seq=%s",
                        log.trip_id, log.client_seq)
            return existing

    db.add(new_log)
    try:
        db.commit()
    except IntegrityError:
        # Lost the race against a concurrent identical submission: the other
        # request already stored this (trip_id, client_seq). Return its row.
        db.rollback()
        existing = (
            db.query(GPSLog)
            .filter(GPSLog.trip_id == log.trip_id,
                    GPSLog.client_seq == log.client_seq)
            .first()
        )
        if existing is None:
            raise
        logger.info("Duplicate log resolved on conflict | trip=%s seq=%s",
                    log.trip_id, log.client_seq)
        return existing

    db.refresh(new_log)

    return new_log


# ── Batch upload for the offline queue ───────────────────────────────────────
#
# Statuses, one per submitted record, in submission order:
#   accepted   stored by this request                          -> client drops it
#   duplicate  the same reading is already stored              -> client drops it
#   conflict   (trip_id, client_seq) is stored with DIFFERENT  -> client keeps it
#              readings: a sequence collision, never merged       aside for review
#   rejected   invalid and will stay invalid (validation,       -> client keeps it
#              unknown trip, trip not ACTIVE)                      aside for review
#   retryable  not stored because of a transient server error  -> client retries
#
# Idempotency key: (trip_id, client_seq). Batch records must carry a
# client_seq; a record without one cannot be retried safely, so the client
# sends those through the single endpoint instead.
#
# Database work per batch, whatever its size: one query for the trips, one for
# already-stored sequence numbers, one multi-row insert and one commit.

def _result(i, raw, status, log_id=None, reason=None) -> GPSBatchItemResult:
    trip_id = raw.get("trip_id") if isinstance(raw, dict) else None
    seq = raw.get("client_seq") if isinstance(raw, dict) else None
    return GPSBatchItemResult(index=i, trip_id=trip_id if isinstance(trip_id, str) else None,
                              client_seq=seq if isinstance(seq, int) else None,
                              status=status, log_id=log_id, reason=reason)


def _validation_reason(e: ValidationError) -> str:
    parts = []
    for err in e.errors()[:3]:
        loc = ".".join(str(x) for x in err.get("loc", ()))
        parts.append("%s: %s" % (loc, err.get("msg", "invalid")) if loc else err.get("msg", "invalid"))
    return "invalid: " + "; ".join(parts)


@router.post("/batch", response_model=GPSBatchResponse,
             dependencies=[Depends(require_role("CONDUCTOR", "ADMIN"))])
@limiter.limit("%d/minute" % GPS_BATCH_RATE_LIMIT_PER_MINUTE, key_func=gps_identity,
               exempt_when=gps_limits_disabled)
@limiter.limit("%d/minute" % GPS_BATCH_USER_RATE_LIMIT_PER_MINUTE, key_func=gps_user_identity,
               exempt_when=gps_limits_disabled)
def create_gps_log_batch(request: Request, batch: GPSBatchCreate,
                         db: Session = Depends(get_db)):
    raws = batch.logs
    if len(raws) > GPS_BATCH_MAX_SIZE:
        raise HTTPException(status_code=413,
                            detail="At most %d logs per batch." % GPS_BATCH_MAX_SIZE)

    results: list = [None] * len(raws)
    parsed: dict = {}                      # index -> GPSLogCreate

    # 1. Per-record validation. One bad record never rejects its neighbours.
    for i, raw in enumerate(raws):
        if not isinstance(raw, dict):
            results[i] = _result(i, raw, "rejected", reason="invalid: not an object")
            continue
        try:
            log = GPSLogCreate.model_validate(raw)
        except ValidationError as e:
            results[i] = _result(i, raw, "rejected", reason=_validation_reason(e))
            continue
        if not log.device_id.strip():
            results[i] = _result(i, raw, "rejected", reason="Valid Device ID is required")
            continue
        if log.client_seq is None:
            results[i] = _result(i, raw, "rejected",
                                 reason="client_seq is required for batch upload")
            continue
        parsed[i] = log

    # 2. Trips, in one query.
    trip_ids = sorted({log.trip_id for log in parsed.values()})
    trips = ({t.trip_id: t for t in db.query(Trip).filter(Trip.trip_id.in_(trip_ids)).all()}
             if trip_ids else {})
    for i, log in list(parsed.items()):
        trip = trips.get(log.trip_id)
        if trip is None:
            results[i] = _result(i, raws[i], "rejected", reason="Trip not found")
            del parsed[i]
        elif trip.status != TripStatusEnum.ACTIVE:
            results[i] = _result(i, raws[i], "rejected",
                                 reason="Cannot log data. Trip is not ACTIVE.")
            del parsed[i]

    # 3. Already stored, in one query; then repeats inside this same batch.
    stored: dict = {}
    if parsed:
        seqs = sorted({log.client_seq for log in parsed.values()})
        for row in (db.query(GPSLog)
                    .filter(GPSLog.trip_id.in_(sorted({l.trip_id for l in parsed.values()})),
                            GPSLog.client_seq.in_(seqs))
                    .all()):
            stored.setdefault((row.trip_id, row.client_seq), row)

    pending: dict = {}                     # index -> GPSLog row to insert
    first_in_batch: dict = {}              # key -> index of its first occurrence
    for i, log in parsed.items():
        key = (log.trip_id, log.client_seq)
        row = stored.get(key)
        if row is not None:
            if _same_observation(row, log):
                results[i] = _result(i, raws[i], "duplicate", log_id=row.log_id)
            else:
                logger.warning("Sequence conflict | trip=%s seq=%s", *key)
                results[i] = _result(i, raws[i], "conflict", log_id=row.log_id,
                                     reason="client_seq already stored with different readings")
            continue
        j = first_in_batch.get(key)
        if j is not None:
            same = _same_observation(pending[j], log)
            results[i] = _result(i, raws[i], "duplicate" if same else "conflict",
                                 log_id=pending[j].log_id,
                                 reason=None if same else
                                 "client_seq repeated in this batch with different readings")
            continue
        first_in_batch[key] = i
        pending[i] = _build_row(log, trips[log.trip_id])

    # 4. One multi-row insert and one commit.
    #    A Core INSERT executed with a list of rows is sent as a multi-row
    #    statement; adding ORM objects one by one would issue one INSERT per
    #    record. log_ids are read before the commit so the session does not
    #    reload every row afterwards just to report them.
    if pending:
        log_ids = {i: row.log_id for i, row in pending.items()}
        try:
            db.execute(insert(GPSLog), [_row_values(row) for row in pending.values()])
            db.commit()
            for i in pending:
                results[i] = _result(i, raws[i], "accepted", log_id=log_ids[i])
        except IntegrityError:
            # A concurrent upload stored some of these between step 3 and the
            # insert. Fall back to per-row savepoints so every record still
            # gets an exact answer and nothing is stored twice.
            db.rollback()
            _insert_one_by_one(db, pending, parsed, raws, results)
        except SQLAlchemyError:
            db.rollback()
            logger.exception("GPS batch insert failed")
            for i in pending:
                results[i] = _result(i, raws[i], "retryable", reason="database error")

    counts = {s: 0 for s in ("accepted", "duplicate", "conflict", "rejected", "retryable")}
    for r in results:
        counts[r.status] += 1
    return GPSBatchResponse(received=len(raws), results=results, **counts)


_INSERT_COLUMNS = [c.name for c in GPSLog.__table__.columns if c.name != "id"]


def _row_values(row: GPSLog) -> dict:
    """Column values of an unsaved row, for the multi-row INSERT."""
    return {name: getattr(row, name) for name in _INSERT_COLUMNS}


def _insert_one_by_one(db, pending, parsed, raws, results):
    """Race fallback: commit row by row so each record gets an exact answer.

    Only reached when the multi-row insert hit the (trip_id, client_seq)
    unique rule, i.e. a concurrent upload stored some of these rows first.
    """
    for i, row in pending.items():
        log = parsed[i]
        log_id = row.log_id
        db.add(row)
        try:
            db.commit()
            results[i] = _result(i, raws[i], "accepted", log_id=log_id)
            continue
        except IntegrityError:
            db.rollback()
        except SQLAlchemyError:
            db.rollback()
            results[i] = _result(i, raws[i], "retryable", reason="database error")
            continue
        existing = (db.query(GPSLog)
                    .filter(GPSLog.trip_id == log.trip_id,
                            GPSLog.client_seq == log.client_seq).first())
        if existing is not None and _same_observation(existing, log):
            results[i] = _result(i, raws[i], "duplicate", log_id=existing.log_id)
        elif existing is not None:
            results[i] = _result(i, raws[i], "conflict", log_id=existing.log_id,
                                 reason="client_seq already stored with different readings")
        else:
            results[i] = _result(i, raws[i], "retryable", reason="insert conflict")
