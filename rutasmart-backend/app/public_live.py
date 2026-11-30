"""Live passenger view for GET /public/route/{route_id}.

Every open passenger dashboard polls this endpoint every 5 s and every viewer
gets the same answer, so it was recomputed once per viewer per poll, and each
computation issued one "latest log" query per active jeepney (N+1).

Now:
  * the latest log of every active trip comes from one grouped query, so the
    database work is the same whether 1 or 20 jeepneys are active;
  * the finished response is shared for PUBLIC_ROUTE_CACHE_TTL_SECONDS
    (default 3 s), so N viewers polling cost one computation per window;
  * concurrent misses on the same route wait for one computation instead of
    each starting their own.

With a 3 s window and 5 s polling, a viewer sees data at most 3 s older than
before; `polled_at` says when it was computed.

Position and freshness (2026-12-01)
-----------------------------------
A jeepney's live position is its reading with the newest OBSERVATION time:
the phone's GPS fix time (gps_timestamp) when present, else the server
receipt time (timestamp). Receipt time alone is wrong after a reconnect: a
phone uploading its offline queue makes many old positions arrive "now", and
the newest-received one need not be the newest fix. A fix time later than its
own receipt (+60 s) is a wrong phone clock and the receipt time is used.

Freshness, from the observation time and the server clock (never the
viewer's clock):
  live     age <= LIVE_MAX_AGE_S      (readings arrive every few seconds)
  stale    age <= STALE_MAX_AGE_S     (shown at its last known place, marked)
  offline  older                      (an ACTIVE trip that stopped reporting,
                                       e.g. a phone that died mid-trip; not a
                                       current position, so not mapped)
Every ACTIVE trip with a reading stays in `jeepneys` (backward compatible:
`active_count` keeps its meaning) and carries `freshness` and `age_s`;
`live_count`, `stale_count` and `offline_count` summarise them. Times are ISO
8601 UTC with "Z".
"""
from __future__ import annotations

import os
from datetime import datetime, timedelta
from typing import Callable, Dict, Optional

from sqlalchemy import func

from app.models.gps_log import GPSLog
from app.models.trip import Trip, TripStatusEnum
from app.ttl_cache import SharedTTLCache  # noqa: F401  (re-exported for tests)


LIVE_MAX_AGE_S = 90
STALE_MAX_AGE_S = 600
RECENT_READINGS = 60          # newest-received readings examined per trip
CLOCK_SKEW_S = 60             # fix time may lead receipt time by at most this


def observed_at(log) -> Optional[datetime]:
    """When the reading was taken: the GPS fix time unless it is missing or
    claims to be later than the server received it (a wrong phone clock)."""
    fix, recv = log.gps_timestamp, log.timestamp
    if fix is not None and (recv is None or fix <= recv + timedelta(seconds=CLOCK_SKEW_S)):
        return fix
    return recv


def freshness(age_s: Optional[float]) -> str:
    if age_s is None:
        return "offline"
    if age_s <= LIVE_MAX_AGE_S:
        return "live"
    if age_s <= STALE_MAX_AGE_S:
        return "stale"
    return "offline"


def _iso(ts: Optional[datetime]) -> Optional[str]:
    return ts.isoformat() + "Z" if ts else None


def _ttl_from_env() -> float:
    try:
        v = float(os.getenv("PUBLIC_ROUTE_CACHE_TTL_SECONDS", "").strip())
        return v if v >= 0 else 3.0
    except ValueError:
        return 3.0


def _active_trips(route_id: str, db):
    normalized = route_id.strip().upper().replace(" ", "")
    if normalized in ("MR-001", "MR001", "MR_001"):
        return (
            db.query(Trip)
            .filter(
                Trip.status == TripStatusEnum.ACTIVE,
                func.replace(func.replace(func.upper(Trip.route_id), "_", ""), "-", "").in_(["MR001"])
            )
            .all()
        )
    return (
        db.query(Trip)
        .filter(Trip.route_id == route_id, Trip.status == TripStatusEnum.ACTIVE)
        .all()
    )


def _latest_logs(trip_ids, db) -> Dict[str, GPSLog]:
    """The reading with the newest observation time per trip, in ONE query.

    The RECENT_READINGS newest-received readings of each active trip are
    fetched with a window function (constant query count whatever the number
    of jeepneys), and the newest by observed_at() wins; ties go to the
    highest row id, so the choice is deterministic. Rows with an unusable
    coordinate are skipped.
    """
    if not trip_ids:
        return {}
    rn = func.row_number().over(partition_by=GPSLog.trip_id,
                                order_by=(GPSLog.timestamp.desc(), GPSLog.id.desc())).label("rn")
    ranked = db.query(GPSLog.id.label("id"), rn).filter(GPSLog.trip_id.in_(trip_ids)).subquery()
    rows = (
        db.query(GPSLog)
        .join(ranked, GPSLog.id == ranked.c.id)
        .filter(ranked.c.rn <= RECENT_READINGS)
        .all()
    )
    out: Dict[str, GPSLog] = {}
    for r in rows:
        if r.latitude is None or r.longitude is None:
            continue
        cur = out.get(r.trip_id)
        key = (observed_at(r) or datetime.min, r.id)
        if cur is None or key > (observed_at(cur) or datetime.min, cur.id):
            out[r.trip_id] = r
    return out


def compute_live_route(route_id: str, db, now: Optional[datetime] = None) -> dict:
    """Active jeepneys on the route, each with its freshest position."""
    now = now or datetime.utcnow()
    active_trips = _active_trips(route_id, db)
    last_by_trip = _latest_logs([t.trip_id for t in active_trips], db)

    jeepneys = []
    for trip in active_trips:
        last_log = last_by_trip.get(trip.trip_id)
        if not last_log:
            continue

        seen = observed_at(last_log)
        age_s = round(max(0.0, (now - seen).total_seconds()), 1) if seen else None
        occ = last_log.occupancy_count
        cap = trip.official_capacity or 26
        pct = (occ / cap * 100) if cap > 0 else 0

        if occ > cap:
            tier = "OVERCAP"
            color = "#c62828"
        elif pct > 75:
            tier = "FULL"
            color = "#ef6c00"
        elif pct > 40:
            tier = "MODERATE"
            color = "#f9a825"
        else:
            tier = "AVAILABLE"
            color = "#2e7d32"

        jeepneys.append({
            "trip_id":       trip.trip_id,
            "jeep_code":     trip.jeep_code,
            "direction":     trip.direction,
            "occupancy":     occ,
            "capacity":      cap,
            "occupancy_pct": round(pct, 1),
            "tier":          tier,
            "color":         color,
            "last_lat":      last_log.latitude,
            "last_lon":      last_log.longitude,
            "last_accuracy": last_log.accuracy,
            "last_updated":  _iso(seen),
            "age_s":         age_s,
            "freshness":     freshness(age_s),
            "gps_quality":   str(last_log.gps_quality_flag.value
                                 if hasattr(last_log.gps_quality_flag, "value")
                                 else last_log.gps_quality_flag),
        })

    jeepneys.sort(key=lambda j: j["occupancy_pct"], reverse=True)

    return {
        "route_id":     route_id,
        "route_name":   "Malanday - Recto" if route_id == "MR-001" else route_id,
        "active_count": len(jeepneys),
        "live_count":   sum(j["freshness"] == "live" for j in jeepneys),
        "stale_count":  sum(j["freshness"] == "stale" for j in jeepneys),
        "offline_count": sum(j["freshness"] == "offline" for j in jeepneys),
        "freshness_rule": {"live_max_age_s": LIVE_MAX_AGE_S, "stale_max_age_s": STALE_MAX_AGE_S},
        "jeepneys":     jeepneys,
        "polled_at":    _iso(now),
    }


live_route_cache = SharedTTLCache(_ttl_from_env())


def get_live_route_cached(route_id: str, db_factory: Callable[[], object]) -> dict:
    """Cached entry point. The DB session is opened only on a miss."""
    def compute():
        return compute_live_route(route_id, db_factory())
    value, _hit = live_route_cache.get(route_id, compute)
    return value
