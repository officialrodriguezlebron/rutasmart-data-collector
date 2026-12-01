from fastapi import FastAPI, Request, HTTPException, Depends, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from slowapi.errors import RateLimitExceeded
from app.rate_limit import (
    ADMIN_HEAVY_LIMIT, HEAVY_ANALYTICS_LIMIT, api_identity, api_limits_disabled, limiter,
    rate_limit_exceeded_handler,
)
from app.analytics_cache import CACHE_HIT, CACHE_MISS
from app.public_live import get_live_route_cached
from sqlalchemy.orm import Session
from datetime import datetime
import os, csv, io, re, uuid, logging, secrets, time

from app.database import engine, Base, get_db
from app.models.trip import Trip, TripStatusEnum
from app.models.gps_log import GPSLog, GPSQualityEnum
from app.models.user import User
from app.models.published_stop_zone import PublishedStopZone
from app.routes.stop_zone_routes import router as stop_zone_router, _canonical_zone_labels
from app.routes.auth_routes import router as auth_router
from app.routes.trip_routes import router as trip_router
from app.routes.gps_routes import router as gps_router
from app.routes.analytics_routes import router as analytics_router
from app.analytics.ml_optimized_dbscan import router as ml_router
from app.analytics.route_geometry import in_envelope
from app.routes.ml_random_forest import router as rf_router
from app.security import require_role

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%S",
)
logger = logging.getLogger("rutasmart")

app = FastAPI(title="RutaSmart API", version="1.0.0")
# One limiter for every router, so the 429 handler can read the window that
# refused the request and send a real Retry-After (app/rate_limit.py).
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, rate_limit_exceeded_handler)

ALLOWED_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "https://rutasmart-data-collector.onrender.com",
    "https://rutasmart-data-collector.vercel.app",
    "https://rutas-frontend.vercel.app",
    "https://rutasmart-data-collector-2asmhbpm.vercel.app",
    "https://rutasmart-data-collector-7dnn1rvqq.vercel.app",
]

FRONTEND_URL = os.getenv("FRONTEND_URL", "")
if FRONTEND_URL and FRONTEND_URL not in ALLOWED_ORIGINS:
    ALLOWED_ORIGINS.append(FRONTEND_URL)

API_KEY = os.getenv("RUTASMART_API_KEY", "")

# Paths that stay reachable without an API key:
#   "/"                          — liveness/health probe (platform healthcheck
#                                  and the frontend useBackendHealth hook)
#   /docs, /redoc, /openapi.json — interactive API documentation
EXEMPT_PATHS = {"/", "/docs", "/openapi.json", "/redoc"}

# Prefixes that stay reachable without an API key.
# The passenger-facing dashboard at /route/{id} is anonymous by design and
# calls these endpoints with no credentials of any kind. They were previously
# subject to the API-key check, so configuring RUTASMART_API_KEY — i.e. any
# real deployment — returned 401 to every passenger. The failure is invisible
# locally because the key is unset there.
EXEMPT_PREFIXES = ("/public/",)


def _api_key_required(request: Request) -> bool:
    """Whether this request must carry a valid X-API-Key header.

    Exempt from the check:
      * No key configured — local development runs open by design.
      * CORS preflight. A browser never attaches custom headers to the
        OPTIONS preflight, so enforcing the key here would reject every
        cross-origin POST/DELETE before the real request is ever sent.
      * Health probe and documentation paths (EXEMPT_PATHS).
      * Anonymous public endpoints (EXEMPT_PREFIXES).
    """
    if not API_KEY:
        return False
    if request.method == "OPTIONS":
        return False
    path = request.url.path
    if path in EXEMPT_PATHS:
        return False
    if path.startswith(EXEMPT_PREFIXES):
        return False
    return True


# ── Request IDs and the request log (R6) ─────────────────────────────────────
# Every response carries X-Request-ID. A caller-supplied X-Request-ID is kept
# only if it is a plain token (letters, digits, . _ -, 8-64 chars), so it can
# never inject anything into the log line; otherwise a fresh one is made.
#
# One line per request, key=value:
#   request_id  method  route (the route template, e.g. /trip/end-trip/{trip_id},
#   or the raw path when no route matched)  status  duration_ms  cache
# cache is HIT / MISS / BYPASS for the cached analytics endpoints and "-"
# elsewhere. Nothing else is logged: no query string, headers, API key,
# token, request body or GPS payload.
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{8,64}$")


def _request_id(request: Request) -> str:
    incoming = (request.headers.get("x-request-id") or "").strip()
    return incoming if _REQUEST_ID_RE.match(incoming) else uuid.uuid4().hex


_UNSAFE_LOG_CHARS = re.compile(r"[^!-~]")


def _route_label(request: Request) -> str:
    route = request.scope.get("route")
    template = getattr(route, "path", None)
    if template:
        return template
    # No route matched: the raw path is whatever the caller sent (decoded),
    # so keep it printable and short; it can never break the log line.
    return _UNSAFE_LOG_CHARS.sub("?", request.url.path)[:200]


def _log_request(request: Request, status: int, start: float) -> None:
    logger.info(
        "request_id=%s method=%s route=%s status=%d duration_ms=%.1f cache=%s",
        request.state.request_id, request.method, _route_label(request), status,
        (time.perf_counter() - start) * 1000,
        getattr(request.state, "analytics_cache", None) or "-",
    )


@app.middleware("http")
async def request_logger_and_api_key(request: Request, call_next):
    start = time.perf_counter()
    request.state.request_id = rid = _request_id(request)
    if _api_key_required(request):
        client_key = request.headers.get("X-API-Key", "")
        # compare_digest on bytes: constant-time, and tolerant of non-ASCII
        # header values that would make a str comparison raise.
        if not secrets.compare_digest(client_key.encode("utf-8"),
                                      API_KEY.encode("utf-8")):
            logger.warning("Rejected request — invalid API key | path=%s ip=%s request_id=%s",
                           request.url.path, request.client.host if request.client else "?",
                           rid)
            # Returned, not raised. An HTTPException raised inside
            # BaseHTTPMiddleware bypasses FastAPI's exception handlers and
            # surfaces to the client as a 500; returning the response here
            # produces a true 401.
            return JSONResponse(
                status_code=401,
                content={"detail": "Missing or invalid API key."},
                headers={"X-Request-ID": rid},
            )
    try:
        response = await call_next(request)
    except Exception:
        _log_request(request, 500, start)   # the traceback is logged by the handler below
        raise
    response.headers["X-Request-ID"] = rid
    cache = getattr(request.state, "analytics_cache", None)
    if cache in (CACHE_HIT, CACHE_MISS):
        response.headers["X-Cache"] = cache
    _log_request(request, response.status_code, start)
    return response


# ── CORS — registered LAST so that it is the OUTERMOST middleware ────────────
# Starlette applies user middleware in reverse registration order, so whatever
# is added last wraps everything added before it. Registering CORS after the
# API-key middleware guarantees that a 401 raised by that middleware still
# travels back out through CORSMiddleware and carries the
# Access-Control-Allow-Origin header. With the opposite ordering the browser
# cannot read the response and reports an opaque network error instead of 401.
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    # The frontend (Vercel) and this API (Railway) are different origins, so
    # browser code can read only CORS-safelisted response headers unless they
    # are listed here. Retry-After drives the GPS queue's and the GET retry's
    # waits; X-Request-ID lets a reported error be matched to its log line;
    # X-Cache is sent only by the admin analytics endpoints.
    expose_headers=["Retry-After", "X-Request-ID", "X-Cache"],
)


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    # The request middleware has already assigned (and, on the way out,
    # logged) this request's ID; reuse it so the response and both log lines
    # carry the same one. Only if the failure happened before that middleware
    # ran is a new ID made here, and it is the one logged below.
    rid = getattr(request.state, "request_id", None) or uuid.uuid4().hex
    logger.exception("Unhandled exception | path=%s request_id=%s", request.url.path, rid)
    return JSONResponse(
        status_code=500,
        content={"detail": "An internal server error occurred. Check server logs."},
        headers={"X-Request-ID": rid},
    )


# ── Schema creation, gated ───────────────────────────────────────────────────
# This used to be a bare Base.metadata.create_all(bind=engine) that ran on
# every import, including every production boot. Against a fully provisioned
# database that is only a catalog inspection, but it is still DDL issued
# automatically against whatever DATABASE_URL happens to point at, with no
# opt-in and no way to stop it short of editing this file.
#
# The rules now:
#   * ENV=production  -> never, regardless of anything else.
#   * otherwise       -> only when ALLOW_SCHEMA_CREATE is explicitly truthy.
#
# Default is OFF, so a misconfigured or forgotten variable means no DDL
# rather than silent schema creation. This creates tables only; it is not a
# migration tool and does not alter or drop anything that already exists.
_ENV = os.getenv("ENV", "development").lower()
_ALLOW_SCHEMA_CREATE = os.getenv("ALLOW_SCHEMA_CREATE", "").strip().lower() in (
    "1", "true", "yes", "on",
)

if _ENV == "production":
    logger.info(
        "RutaSmart backend starting up — schema creation skipped (ENV=production)"
    )
elif _ALLOW_SCHEMA_CREATE:
    Base.metadata.create_all(bind=engine)
    logger.info(
        "RutaSmart backend starting up — tables verified "
        "(ALLOW_SCHEMA_CREATE enabled, ENV=%s)", _ENV
    )
else:
    logger.info(
        "RutaSmart backend starting up — schema creation skipped "
        "(ALLOW_SCHEMA_CREATE not set, ENV=%s)", _ENV
    )

app.include_router(auth_router)
app.include_router(trip_router)
app.include_router(gps_router)
app.include_router(analytics_router)
app.include_router(stop_zone_router)
app.include_router(ml_router)
app.include_router(rf_router)


@app.get("/")
def read_root():
    return {"message": "RutaSmart Backend Connected to Database"}


# ── Public live route dashboard endpoint ──────────────────────────────────

@app.get("/public/route/{route_id}", tags=["Public"])
def get_live_route(route_id: str, db: Session = Depends(get_db)):
    """
    Public read-only endpoint — no authentication required.
    Returns all ACTIVE jeepneys on a given route with their last known
    GPS position and occupancy status. Polled every 5 seconds by the
    passenger-facing dashboard at /route/{route_id}.

    Occupancy tiers:
      EMPTY    — 0-40% of official capacity
      MODERATE — 41-75%
      FULL     — 76-100%
      OVERCAP  — over official capacity

    The answer is identical for every viewer, so it is computed once per
    PUBLIC_ROUTE_CACHE_TTL_SECONDS (default 3 s) and shared; see
    app/public_live.py. The session connects to the database only on a miss.
    """
    return get_live_route_cached(route_id, lambda: db)


# ── Admin endpoints ────────────────────────────────────────────────────────

TIER_DISPLAY = {
    "Critical": "High Demand",
    "High":     "High Demand",
    "Moderate": "Medium Demand",
    "Normal":   "Low Demand",
}


@app.get("/admin/trips", tags=["Admin"],
         dependencies=[Depends(require_role("ADMIN"))])
def get_all_trips(db: Session = Depends(get_db)):
    """Latest 100 trips for the admin dashboard."""
    trips = db.query(Trip).order_by(Trip.start_time.desc()).limit(100).all()
    return [
        {
            "trip_id":           t.trip_id,
            "jeep_code":         t.jeep_code,
            "route_id":          t.route_id,
            "direction":         t.direction,
            "status":            t.status,
            "start_time":        str(t.start_time),
            "end_time":          str(t.end_time) if t.end_time else None,
            "official_capacity": t.official_capacity,
        }
        for t in trips
    ]


@app.get("/admin/stats", tags=["Admin"],
         dependencies=[Depends(require_role("ADMIN"))])
def get_system_stats(db: Session = Depends(get_db)):
    """Overview metrics for admin dashboard."""
    from sqlalchemy import func as sqlfunc
    total_logs   = db.query(GPSLog).count()
    total_trips  = db.query(Trip).count()
    active_trips = db.query(Trip).filter(Trip.status == TripStatusEnum.ACTIVE).count()
    total_users  = db.query(User).filter(User.is_active == True).count()
    active_jeeps = (
        db.query(Trip.jeep_code)
        .filter(Trip.status == TripStatusEnum.ACTIVE)
        .distinct().all()
    )
    published_mr = (
        db.query(PublishedStopZone)
        .filter(PublishedStopZone.route_id == "MR-001",
                PublishedStopZone.direction == "MALANDAY-RECTO")
        .count()
    )
    published_rm = (
        db.query(PublishedStopZone)
        .filter(PublishedStopZone.route_id == "MR-001",
                PublishedStopZone.direction == "RECTO-MALANDAY")
        .count()
    )
    total_occ = db.query(sqlfunc.sum(GPSLog.occupancy_count)).scalar() or 0

    def _stop_card(zone):
        if not zone:
            return None
        # The same verified-stop naming as every map (never the evaluation list).
        display_name = _canonical_zone_labels([(float(zone.lat), float(zone.lon))], zone.direction)[0]["display_name"]
        return {
            "name":        display_name,
            "direction":   zone.direction,
            "demand_tier": TIER_DISPLAY.get(zone.demand_tier, zone.demand_tier),
            "point_count": zone.point_count,
        }

    most_active_zone = (
        db.query(PublishedStopZone)
        .filter(PublishedStopZone.route_id == "MR-001")
        .order_by(PublishedStopZone.point_count.desc())
        .first()
    )
    least_active_zone = (
        db.query(PublishedStopZone)
        .filter(PublishedStopZone.route_id == "MR-001")
        .order_by(PublishedStopZone.point_count.asc())
        .first()
    )

    return {
        "total_logs":            total_logs,
        "total_trips":           total_trips,
        "active_trips":          active_trips,
        "total_users":           total_users,
        "active_jeeps":          [j[0] for j in active_jeeps],
        "published_stops_mr":    published_mr,
        "published_stops_rm":    published_rm,
        "published_stops_total": published_mr + published_rm,
        "total_occupancy_sum":   int(total_occ),
        "most_active_stop":      _stop_card(most_active_zone),
        "least_active_stop":     _stop_card(least_active_zone),
    }


@app.delete("/admin/trip/{trip_id}", tags=["Admin"],
            dependencies=[Depends(require_role("ADMIN"))])
def delete_trip(trip_id: str, db: Session = Depends(get_db)):
    """Hard-delete a trip and ALL its GPS logs.

    ADMIN only. This destroys a trip and every GPS log attached to it — the
    thesis dataset — and there is no undo, so it is the first endpoint
    enforcement was applied to.
    """
    trip = db.query(Trip).filter(Trip.trip_id == trip_id).first()
    if not trip:
        raise HTTPException(status_code=404, detail="Trip not found")

    log_count = db.query(GPSLog).filter(GPSLog.trip_id == trip_id).count()
    db.query(GPSLog).filter(GPSLog.trip_id == trip_id).delete()
    db.delete(trip)
    db.commit()

    return {
        "deleted":      trip_id,
        "logs_removed": log_count,
        "message":      f"Trip {trip_id} and {log_count} associated logs deleted.",
    }


@app.post("/admin/import", tags=["Admin"],
          dependencies=[Depends(require_role("ADMIN"))])
@limiter.limit(HEAVY_ANALYTICS_LIMIT, key_func=api_identity, exempt_when=api_limits_disabled)
async def import_trip_csv(request: Request, file: UploadFile = File(...),
                          db: Session = Depends(get_db)):
    """Import a trip and its GPS logs from a CSV file.

    ADMIN only. This inserts rows directly into trips and gps_logs, so an
    unauthenticated caller could otherwise fabricate research data.

    Limited per signed-in user (HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE): it
    parses the whole file and writes thousands of rows in one request.
    """
    if not file.filename.endswith(".csv"):
        raise HTTPException(status_code=400, detail="File must be a CSV")

    try:
        content = (await file.read()).decode("utf-8-sig")
    except UnicodeDecodeError:
        raise HTTPException(status_code=400, detail="CSV must be UTF-8 encoded")

    reader = csv.DictReader(io.StringIO(content))
    # Undo the export's spreadsheet formula protection (app/csv_safety.py) so
    # a RutaSmart export imports back with its original text values.
    from app.csv_safety import unescape_cell
    rows   = [{k: unescape_cell(v) for k, v in r.items()} for r in reader]

    if not rows:
        raise HTTPException(status_code=400, detail="CSV is empty")

    required = {"latitude", "longitude", "accuracy", "occupancy_count", "timestamp"}
    missing  = required - set(reader.fieldnames or [])
    if missing:
        raise HTTPException(
            status_code=400,
            detail=f"CSV missing required columns: {sorted(missing)}"
        )

    first   = rows[0]
    trip_id = first.get("trip_id") or (
        f"IMPORT_{datetime.utcnow().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}"
    )

    if db.query(Trip).filter(Trip.trip_id == trip_id).first():
        from datetime import datetime as _dt
        trip_id = f"{trip_id}_{_dt.utcnow().strftime('%H%M%S')}"

    jeep_code = first.get("jeep_code", "IMPORT")
    capacity  = int(first.get("official_capacity", 25))

    def _parse_ts(val: str):
        if not val or val in ("None", "null", ""):
            return None
        try:
            return datetime.fromisoformat(val.replace("Z", ""))
        except Exception:
            return None

    ts_first   = _parse_ts(first.get("timestamp") or first.get("gps_timestamp"))
    ts_last    = _parse_ts(rows[-1].get("timestamp") or rows[-1].get("gps_timestamp"))
    trip_start = ts_first or datetime.utcnow()
    trip_end   = ts_last  or datetime.utcnow()

    raw_start_occ  = int(first.get("occupancy_count", 0))
    safe_start_occ = min(raw_start_occ, capacity)

    new_trip = Trip(
        trip_id            = trip_id,
        route_id           = first.get("route_id", "MR-001"),
        direction          = first.get("direction", "MALANDAY-RECTO"),
        recorder_id        = first.get("device_id", "IMPORTED"),
        jeep_code          = jeep_code,
        official_capacity  = capacity,
        starting_occupancy = safe_start_occ,
        status             = TripStatusEnum.COMPLETED,
        start_time         = trip_start,
        end_time           = trip_end,
        created_at         = datetime.utcnow(),
    )
    db.add(new_trip)
    db.flush()

    log_objects = []
    skipped     = 0

    for row in rows:
        try:
            lat = float(row["latitude"])
            lon = float(row["longitude"])
            acc = float(row["accuracy"])
            occ = int(row["occupancy_count"])
        except (ValueError, KeyError):
            skipped += 1
            continue

        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0) or acc <= 0 or occ < 0:
            skipped += 1
            continue

        out_of_corridor  = not in_envelope(lat, lon)

        if out_of_corridor:
            quality = GPSQualityEnum.POOR
        elif acc <= 20:
            quality = GPSQualityEnum.GOOD
        elif acc <= 50:
            quality = GPSQualityEnum.ACCEPTABLE
        else:
            quality = GPSQualityEnum.POOR

        ts_str = row.get("timestamp") or row.get("gps_timestamp")
        try:
            from datetime import datetime as _dt
            ts = _dt.fromisoformat(ts_str.replace("Z", "")) if ts_str else None
        except Exception:
            ts = None

        log_objects.append(GPSLog(
            log_id             = str(uuid.uuid4()),
            trip_id            = trip_id,
            device_id          = row.get("device_id", "IMPORTED"),
            latitude           = lat,
            longitude          = lon,
            accuracy           = acc,
            occupancy_count    = occ,
            over_capacity_flag = (occ > capacity),
            gps_quality_flag   = quality,
            timestamp          = ts or datetime.utcnow(),
            gps_timestamp      = ts,
            client_seq         = int(row["client_seq"]) if row.get("client_seq") else None,
        ))

    db.bulk_save_objects(log_objects)
    db.commit()

    return {
        "imported":      trip_id,
        "logs_imported": len(log_objects),
        "logs_skipped":  skipped,
        "message":       f"Imported {len(log_objects)} logs into trip {trip_id}",
    }


@app.get("/admin/aggregate", tags=["Admin"],
         dependencies=[Depends(require_role("ADMIN"))])
@limiter.limit(ADMIN_HEAVY_LIMIT, key_func=api_identity, exempt_when=api_limits_disabled)
def get_aggregate_dashboard(request: Request, date: str = None, db: Session = Depends(get_db)):
    """Aggregate analytics across completed trips — single SQL aggregation, no ORM row scan."""
    from datetime import timedelta, date as dt_date, datetime
    from sqlalchemy import func, case as sa_case

    PHT_OFFSET = timedelta(hours=8)

    def _period(h: int) -> str:
        if   6 <= h <  9: return "Morning Peak"
        elif 9 <= h < 16: return "Midday"
        elif 16 <= h < 19: return "Afternoon Peak"
        else:              return "Off-Peak"

    def _tier(occ: int, cap: int) -> str:
        if   occ > cap + 10: return "Critical"
        elif occ > cap +  5: return "High"
        elif occ > cap:      return "Moderate"
        else:                return "Normal"

    trips_q = db.query(Trip).filter(Trip.status == TripStatusEnum.COMPLETED)

    if date:
        try:
            target        = dt_date.fromisoformat(date)
            day_start_utc = datetime(target.year, target.month, target.day, 0,  0,  0) - PHT_OFFSET
            day_end_utc   = datetime(target.year, target.month, target.day, 23, 59, 59) - PHT_OFFSET
            trips_q = trips_q.filter(
                Trip.start_time >= day_start_utc,
                Trip.start_time <= day_end_utc,
            )
        except ValueError:
            pass

    trips = trips_q.order_by(Trip.start_time.desc()).all()

    if not trips:
        return {
            "total_trips":          0,
            "total_logs":           0,
            "avg_load_factor_pct":  0,
            "time_distribution":    {"Morning Peak": 0, "Midday": 0, "Afternoon Peak": 0, "Off-Peak": 0},
            "demand_distribution":  {"Normal": 0, "Moderate": 0, "High": 0, "Critical": 0},
            "peak_critical_period": None,
            "trip_summaries":       [],
        }

    trip_ids  = [t.trip_id for t in trips]
    trip_map  = {t.trip_id: t for t in trips}

    # Single aggregation query — replaces N+1 ORM log fetches
    rows = (
        db.query(
            GPSLog.trip_id,
            func.count(GPSLog.log_id).label("total"),
            func.sum(sa_case((GPSLog.gps_quality_flag == "GOOD", 1), else_=0)).label("good"),
            func.avg(GPSLog.occupancy_count).label("avg_occ"),
            func.max(GPSLog.occupancy_count).label("max_occ"),
        )
        .filter(GPSLog.trip_id.in_(trip_ids))
        .group_by(GPSLog.trip_id)
        .all()
    )
    stats = {r.trip_id: r for r in rows}

    time_dist          = {"Morning Peak": 0, "Midday": 0, "Afternoon Peak": 0, "Off-Peak": 0}
    demand_dist        = {"Normal": 0, "Moderate": 0, "High": 0, "Critical": 0}
    critical_by_period = {"Morning Peak": 0, "Midday": 0, "Afternoon Peak": 0, "Off-Peak": 0}
    all_lf_values      = []
    trip_summaries     = []

    for trip in trips:
        r   = stats.get(trip.trip_id)
        if not r or not r.total:
            continue

        cap     = trip.official_capacity or 26
        pht_dt  = (trip.start_time + PHT_OFFSET) if trip.start_time else None
        period  = _period(pht_dt.hour) if pht_dt else "Off-Peak"
        tier    = _tier(int(r.max_occ or 0), cap)
        avg_lf  = float(r.avg_occ or 0) / cap
        good_pct = round(int(r.good) / int(r.total) * 100, 1)

        all_lf_values.append(avg_lf)
        time_dist[period]  = time_dist.get(period, 0) + 1
        demand_dist[tier]  = demand_dist.get(tier, 0) + 1
        if tier == "Critical":
            critical_by_period[period] = critical_by_period.get(period, 0) + 1

        trip_summaries.append({
            "trip_id":          trip.trip_id,
            "jeep_code":        trip.jeep_code,
            "direction":        trip.direction,
            "date":             pht_dt.strftime("%Y-%m-%d") if pht_dt else "-",
            "pht_start":        pht_dt.strftime("%I:%M %p")  if pht_dt else "-",
            "log_count":        int(r.total),
            "good_count":       int(r.good),
            "acceptable_count": 0,
            "poor_count":       int(r.total) - int(r.good),
            "good_pct":         good_pct,
            "avg_lf_pct":       round(avg_lf * 100, 1),
            "max_occupancy":    int(r.max_occ or 0),
            "capacity":         cap,
            "dominant_tier":    tier,
            "dominant_period":  period,
        })

    grand_avg_lf  = sum(all_lf_values) / len(all_lf_values) if all_lf_values else 0
    peak_critical = max(critical_by_period, key=critical_by_period.get) if any(critical_by_period.values()) else None

    return {
        "total_trips":          len(trip_summaries),
        "total_logs":           sum(t["log_count"] for t in trip_summaries),
        "avg_load_factor_pct":  round(grand_avg_lf * 100, 1),
        "time_distribution":    time_dist,
        "demand_distribution":  demand_dist,
        "critical_by_period":   critical_by_period,
        "peak_critical_period": peak_critical,
        "trip_summaries":       trip_summaries,
    }


@app.post("/admin/clean-stale-trips", tags=["Admin"],
          dependencies=[Depends(require_role("ADMIN"))])
def clean_stale_trips(hours: int = 8, db: Session = Depends(get_db)):
    """Auto-end any ACTIVE trip whose start_time is older than hours.

    ADMIN only. This is an administrative cleanup operation: it mutates trip
    status, flipping ACTIVE rows to COMPLETED and stamping end_time, which
    changes what the public dashboard reports and what the analytics
    aggregate over.

    An earlier audit note claimed the conductor Recording page calls this and
    that the dependency therefore had to admit CONDUCTOR. That was wrong —
    the only mention of the path in the frontend is inside a console warning
    string, and it is not exported from api.js or called anywhere. Nothing in
    the conductor workflow reaches this endpoint, so it is scoped to ADMIN
    like the rest of /admin/*.
    """
    from datetime import timedelta
    cutoff = datetime.utcnow() - timedelta(hours=hours)

    stale = (
        db.query(Trip)
        .filter(Trip.status == TripStatusEnum.ACTIVE, Trip.start_time < cutoff)
        .all()
    )

    closed = []
    for trip in stale:
        trip.status   = TripStatusEnum.COMPLETED
        trip.end_time = datetime.utcnow()
        closed.append(trip.trip_id)

    db.commit()

    return {
        "closed_trips":    closed,
        "threshold_hours": hours,
        "message":         f"Closed {len(closed)} stale trip(s) older than {hours}h.",
    }
