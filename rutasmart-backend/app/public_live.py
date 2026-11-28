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

The response format is unchanged. With a 3 s window and 5 s polling, a viewer
sees data at most 3 s older than before; `polled_at` says when it was computed.
"""
from __future__ import annotations

import os
import threading
import time
from datetime import datetime
from typing import Callable, Dict, Tuple

from sqlalchemy import and_, func

from app.models.gps_log import GPSLog
from app.models.trip import Trip, TripStatusEnum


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
    """Latest GPS log per trip, in one grouped query plus one fetch.

    Ties on the latest timestamp are broken by the highest row id, so the
    choice is deterministic. The per-trip query this replaces left ties to
    the database.
    """
    if not trip_ids:
        return {}
    latest = (
        db.query(GPSLog.trip_id.label("trip_id"), func.max(GPSLog.timestamp).label("ts"))
        .filter(GPSLog.trip_id.in_(trip_ids))
        .group_by(GPSLog.trip_id)
        .subquery()
    )
    rows = (
        db.query(GPSLog)
        .join(latest, and_(GPSLog.trip_id == latest.c.trip_id,
                           GPSLog.timestamp == latest.c.ts))
        .all()
    )
    out: Dict[str, GPSLog] = {}
    for r in rows:
        cur = out.get(r.trip_id)
        if cur is None or r.id > cur.id:
            out[r.trip_id] = r
    return out


def compute_live_route(route_id: str, db) -> dict:
    """Same output as the original per-trip implementation."""
    active_trips = _active_trips(route_id, db)
    last_by_trip = _latest_logs([t.trip_id for t in active_trips], db)

    jeepneys = []
    for trip in active_trips:
        last_log = last_by_trip.get(trip.trip_id)
        if not last_log:
            continue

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
            "last_updated":  last_log.timestamp.isoformat() if last_log.timestamp else None,
            "gps_quality":   str(last_log.gps_quality_flag.value
                                 if hasattr(last_log.gps_quality_flag, "value")
                                 else last_log.gps_quality_flag),
        })

    jeepneys.sort(key=lambda j: j["occupancy_pct"], reverse=True)

    return {
        "route_id":     route_id,
        "route_name":   "Malanday - Recto" if route_id == "MR-001" else route_id,
        "active_count": len(jeepneys),
        "jeepneys":     jeepneys,
        "polled_at":    datetime.utcnow().isoformat() + "Z",
    }


class SharedTTLCache:
    """Tiny shared cache for one public, viewer-independent response.

    Deliberately not a general caching layer: one key per route, a short TTL,
    and a per-key lock so simultaneous misses compute once.

    Bounded: the key is a public path parameter, so anyone can send endless
    made-up route ids. Expired entries and idle locks are dropped on every
    store, and at most ``max_keys`` routes are cached at once. Past that, a
    route is computed without caching, which is what every request cost
    before this cache existed.
    """

    def __init__(self, ttl_seconds: float, clock: Callable[[], float] = time.monotonic,
                 max_keys: int = 64):
        self.ttl = ttl_seconds
        self.clock = clock
        self.max_keys = max_keys
        self._data: Dict[str, Tuple[float, dict]] = {}
        self._locks: Dict[str, threading.Lock] = {}
        self._guard = threading.Lock()

    def _store(self, key: str, value: dict) -> None:
        """Drop expired entries and idle locks, then cache if there is room."""
        now = self.clock()
        with self._guard:
            for k in [k for k, (exp, _) in self._data.items() if exp <= now]:
                del self._data[k]
            for k in [k for k, lk in self._locks.items()
                      if k not in self._data and k != key and not lk.locked()]:
                del self._locks[k]
            if key in self._data or len(self._data) < self.max_keys:
                self._data[key] = (now + self.ttl, value)

    def __len__(self) -> int:
        return len(self._data)

    def get(self, key: str, compute: Callable[[], dict]) -> Tuple[dict, bool]:
        """(value, hit). A TTL of 0 disables caching."""
        if self.ttl <= 0:
            return compute(), False
        hit = self._data.get(key)
        if hit and self.clock() < hit[0]:
            return hit[1], True
        with self._guard:
            lock = self._locks.setdefault(key, threading.Lock())
        with lock:
            hit = self._data.get(key)          # another thread may have filled it
            if hit and self.clock() < hit[0]:
                return hit[1], True
            value = compute()
            self._store(key, value)
            return value, False

    def clear(self) -> None:
        with self._guard:
            self._data.clear()
            self._locks.clear()


live_route_cache = SharedTTLCache(_ttl_from_env())


def get_live_route_cached(route_id: str, db_factory: Callable[[], object]) -> dict:
    """Cached entry point. The DB session is opened only on a miss."""
    def compute():
        return compute_live_route(route_id, db_factory())
    value, _hit = live_route_cache.get(route_id, compute)
    return value
