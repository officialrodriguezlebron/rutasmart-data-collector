"""Server-side cache and concurrency cap for heavy analytics (P1-2, P1-3).

What is cached
--------------
The result of a heavy endpoint (DBSCAN runs, evaluation, sensitivity grid,
stop-zone preview and recommendations) for one exact set of inputs. The key
is (endpoint, every request parameter, data version).

Why a stale result is impossible
--------------------------------
The data version is read from the database on every request, before the
cache is consulted, and covers everything the computation reads:

  * every column of every Trip row in scope (status, end time, capacity,
    direction, ...), so ending, editing or deleting a trip changes the key;
  * per trip, the number of GPS logs and the highest log id. GPS log rows
    are only ever inserted (live upload, batch upload, CSV import) and
    never updated in place, so any new or removed log changes the key;
  * for endpoints that read published stop zones, every column of those
    zones, so publishing changes the key.

A new key is simply a miss; old entries age out by TTL or by the key bound.
The TTL is therefore a memory bound, not a freshness bound.

The version read costs two or three small aggregate queries. A hit then skips
the full log fetch and the clustering work.

Concurrency
-----------
Simultaneous identical misses wait for one computation (SharedTTLCache's
per-key lock). Different heavy computations are capped at
ANALYTICS_MAX_CONCURRENT at a time, so a burst of different requests cannot
pin every worker thread and database connection on CPU-bound clustering.
A request that waits longer than ANALYTICS_QUEUE_TIMEOUT_SECONDS gets a 503
with Retry-After instead of hanging.

Analytical results are never changed: on a miss the endpoint's own,
unmodified function runs and its return value is what is stored.
"""
from __future__ import annotations

import functools
import os
import threading
from typing import Callable, Iterable, Optional

from fastapi import HTTPException
from sqlalchemy import func

from app.models.gps_log import GPSLog
from app.models.published_stop_zone import PublishedStopZone
from app.models.trip import Trip
from app.ttl_cache import SharedTTLCache


def _env_float(name: str, default: float, minimum: float = 0.0) -> float:
    try:
        v = float(os.getenv(name, "").strip())
        return v if v >= minimum else default
    except ValueError:
        return default


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    try:
        v = int(os.getenv(name, "").strip())
        return v if v >= minimum else default
    except ValueError:
        return default


# ── Configuration (read at import; restart to change) ────────────────────────
ANALYTICS_CACHE_TTL_SECONDS = _env_float("ANALYTICS_CACHE_TTL_SECONDS", 600.0)  # 0 = off
ANALYTICS_CACHE_MAX_KEYS = _env_int("ANALYTICS_CACHE_MAX_KEYS", 128)
ANALYTICS_MAX_CONCURRENT = _env_int("ANALYTICS_MAX_CONCURRENT", 2)
ANALYTICS_QUEUE_TIMEOUT_SECONDS = _env_float("ANALYTICS_QUEUE_TIMEOUT_SECONDS", 120.0, 1.0)

analytics_cache = SharedTTLCache(ANALYTICS_CACHE_TTL_SECONDS,
                                 max_keys=ANALYTICS_CACHE_MAX_KEYS, when_full="evict")
heavy_slots = threading.BoundedSemaphore(ANALYTICS_MAX_CONCURRENT)


# ── Data versions ────────────────────────────────────────────────────────────

def _row(obj, table) -> tuple:
    return tuple(getattr(obj, c.key) for c in table.columns)


def trips_version(db, trip_ids: Iterable[str]) -> tuple:
    """Version of a set of trips and all their GPS logs. Two queries."""
    ids = sorted(set(trip_ids))
    if not ids:
        return ()
    trips = tuple(sorted(
        (_row(t, Trip.__table__) for t in db.query(Trip).filter(Trip.trip_id.in_(ids)).all()),
        key=lambda r: str(r),
    ))
    logs = tuple(sorted(
        (tid, int(n), int(mx or 0))
        for tid, n, mx in (db.query(GPSLog.trip_id, func.count(GPSLog.id), func.max(GPSLog.id))
                           .filter(GPSLog.trip_id.in_(ids))
                           .group_by(GPSLog.trip_id).all())
    ))
    return (trips, logs)


def zones_version(db, route_id: str, direction: Optional[str] = None) -> tuple:
    """Version of the published stop zones one endpoint reads. One query."""
    q = db.query(PublishedStopZone).filter(PublishedStopZone.route_id == route_id)
    if direction is not None:
        q = q.filter(PublishedStopZone.direction == direction)
    return tuple(sorted((_row(z, PublishedStopZone.__table__) for z in q.all()),
                        key=lambda r: str(r)))


# ── Heavy-work cap ───────────────────────────────────────────────────────────

def _release_connection(db) -> None:
    """End the session's read transaction so its connection returns to the pool."""
    if db is None:
        return
    try:
        db.rollback()
    except Exception:  # a broken connection is discarded by the pool anyway
        pass


def run_heavy(compute: Callable[[], object], db=None):
    """Run ``compute`` while holding one of the ANALYTICS_MAX_CONCURRENT slots."""
    if not heavy_slots.acquire(blocking=False):
        # Waiting: give the pooled DB connection back while we wait, so queued
        # requests do not hold connections idle.
        _release_connection(db)
        if not heavy_slots.acquire(timeout=ANALYTICS_QUEUE_TIMEOUT_SECONDS):
            raise HTTPException(
                status_code=503,
                detail="Analytics are busy; try again shortly.",
                headers={"Retry-After": "10"},
            )
    try:
        return compute()
    finally:
        heavy_slots.release()


def cached_heavy(key: tuple, compute: Callable[[], object], db=None, request=None):
    """Cached result for ``key``, computing at most once at a time per key."""
    value, hit = analytics_cache.get(key, lambda: run_heavy(compute, db))
    mark_cache(request, CACHE_HIT if hit else CACHE_MISS)
    return value


# ── Cache outcome, for the request log and the X-Cache header (R6) ──────────
CACHE_HIT, CACHE_MISS, CACHE_BYPASS = "HIT", "MISS", "BYPASS"


def mark_cache(request, outcome: str) -> None:
    """Record this request's cache outcome on ``request.state``.

    Read by the request middleware in app/main.py, which logs it and, for
    HIT/MISS, sends it as X-Cache. Only the decorated (admin-only)
    analytics endpoints call this, so public endpoints never carry cache
    information. Set only after the computation returns: a request that
    ends in an error records nothing, since errors are never cached.
    """
    state = getattr(request, "state", None)
    if state is not None:
        state.analytics_cache = outcome


def cached_analytics(name: str, version: Callable[..., Optional[tuple]]):
    """Decorator for a heavy endpoint.

    ``version(db, **params)`` returns the data version for this request, or
    None to bypass the cache (for example input the endpoint will reject).
    The wrapped endpoint itself is called unchanged on a miss, so its
    validation, errors and output are exactly what they were. Errors are
    never cached.
    """
    def deco(fn):
        @functools.wraps(fn)
        def wrapper(*args, **kwargs):
            db = kwargs.get("db")
            params = {k: v for k, v in kwargs.items() if k not in ("db", "request")}
            ver = version(db, **params) if db is not None else None
            # Hand the pooled connection back before waiting on the key lock
            # or a heavy slot. Coalesced requests can wait for seconds, and
            # each would otherwise hold a connection idle in a transaction,
            # starving unrelated endpoints. The endpoint reconnects on its
            # first query; the version reads above loaded nothing it reuses.
            _release_connection(db)
            request = kwargs.get("request")
            if ver is None:
                result = run_heavy(lambda: fn(*args, **kwargs), db)
                mark_cache(request, CACHE_BYPASS)
                return result
            key = (name, tuple(sorted(params.items())), ver)
            return cached_heavy(key, lambda: fn(*args, **kwargs), db, request)
        wrapper._analytics_cache_name = name
        return wrapper
    return deco


# ── Version functions for the decorated endpoints ────────────────────────────

MERGED_MAX_TRIPS = 50          # same cap the merged endpoints enforce


def split_trip_ids(trip_ids: str) -> list:
    """The merged endpoints' own parsing of ?trip_ids=."""
    return [t.strip() for t in trip_ids.split(",") if t.strip()]


def trip_version(db, trip_id: str, **_):
    return trips_version(db, [trip_id])


def merged_version(db, trip_ids: str, **_):
    ids = split_trip_ids(trip_ids)
    if not ids or len(ids) > MERGED_MAX_TRIPS:
        return None            # the endpoint rejects this; nothing to cache
    return trips_version(db, ids)
