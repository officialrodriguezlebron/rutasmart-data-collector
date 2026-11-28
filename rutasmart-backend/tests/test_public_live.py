"""GET /public/route/{id}: grouped query equivalence and the shared 3 s cache."""
import threading
import time
from datetime import datetime, timedelta

import pytest
from sqlalchemy import desc, func

from app.models.gps_log import GPSLog, GPSQualityEnum
from app.models.trip import Trip, TripStatusEnum
from app.public_live import SharedTTLCache, compute_live_route, get_live_route_cached, live_route_cache
from tests._sqlite import add_trip, sqlite_db


def legacy_compute(route_id, db):
    """The pre-change implementation, verbatim apart from polled_at."""
    normalized = route_id.strip().upper().replace(" ", "")
    if normalized in ("MR-001", "MR001", "MR_001"):
        active_trips = (db.query(Trip).filter(
            Trip.status == TripStatusEnum.ACTIVE,
            func.replace(func.replace(func.upper(Trip.route_id), "_", ""), "-", "").in_(["MR001"])
        ).all())
    else:
        active_trips = (db.query(Trip).filter(Trip.route_id == route_id,
                                              Trip.status == TripStatusEnum.ACTIVE).all())
    jeepneys = []
    for trip in active_trips:
        last_log = (db.query(GPSLog).filter(GPSLog.trip_id == trip.trip_id)
                    .order_by(desc(GPSLog.timestamp)).first())
        if not last_log:
            continue
        occ = last_log.occupancy_count
        cap = trip.official_capacity or 26
        pct = (occ / cap * 100) if cap > 0 else 0
        if occ > cap:
            tier, color = "OVERCAP", "#c62828"
        elif pct > 75:
            tier, color = "FULL", "#ef6c00"
        elif pct > 40:
            tier, color = "MODERATE", "#f9a825"
        else:
            tier, color = "AVAILABLE", "#2e7d32"
        jeepneys.append({
            "trip_id": trip.trip_id, "jeep_code": trip.jeep_code, "direction": trip.direction,
            "occupancy": occ, "capacity": cap, "occupancy_pct": round(pct, 1), "tier": tier,
            "color": color, "last_lat": last_log.latitude, "last_lon": last_log.longitude,
            "last_accuracy": last_log.accuracy,
            "last_updated": last_log.timestamp.isoformat() if last_log.timestamp else None,
            "gps_quality": str(last_log.gps_quality_flag.value
                               if hasattr(last_log.gps_quality_flag, "value")
                               else last_log.gps_quality_flag),
        })
    jeepneys.sort(key=lambda j: j["occupancy_pct"], reverse=True)
    return {"route_id": route_id,
            "route_name": "Malanday - Recto" if route_id == "MR-001" else route_id,
            "active_count": len(jeepneys), "jeepneys": jeepneys}


def log(db, trip, i, occ, minutes, q=GPSQualityEnum.GOOD):
    db.add(GPSLog(log_id="%s_%03d" % (trip, i), trip_id=trip, device_id="RS-TEST0001",
                  latitude=14.70 + i * 1e-4, longitude=120.96, accuracy=9.0,
                  occupancy_count=occ, over_capacity_flag=occ > 26, gps_quality_flag=q,
                  client_seq=i, timestamp=datetime(2026, 11, 28, 1, 0) + timedelta(minutes=minutes)))


@pytest.fixture
def db():
    with sqlite_db() as (session, _):
        trips = [("T-A", "MR-001", 26), ("T-B", "MR_001", 26), ("T-C", "MR-001", 20),
                 ("T-D", "MR-001", 26), ("T-E", "MR-001", 26), ("T-F", "OTHER-9", 26)]
        for tid, route, cap in trips:
            add_trip(session, tid, route_id=route, capacity=cap, jeep="J" + tid[-1])
        add_trip(session, "T-DONE", status=TripStatusEnum.COMPLETED)
        # A: last reading 30 (overcap); B: 20 (full); C: 9/20 (moderate);
        # D: no logs at all; E: same pct as B (stable sort order); F: other route
        for i, (occ, m) in enumerate([(5, 1), (12, 5), (30, 9)]):
            log(session, "T-A", i, occ, m)
        for i, (occ, m) in enumerate([(20, 2), (3, 1)]):          # latest is NOT last inserted
            log(session, "T-B", i, occ, m, GPSQualityEnum.ACCEPTABLE)
        log(session, "T-C", 0, 9, 4, GPSQualityEnum.POOR)
        log(session, "T-E", 0, 20, 7)
        log(session, "T-F", 0, 1, 3)
        log(session, "T-DONE", 0, 25, 8)
        session.commit()
        yield session


@pytest.mark.parametrize("route", ["MR-001", "mr 001", "MR_001", "OTHER-9", "NOPE"])
def test_grouped_query_matches_per_trip_implementation(db, route):
    new = compute_live_route(route, db)
    new.pop("polled_at")
    assert new == legacy_compute(route, db)


def test_query_count_is_constant(db):
    """N+1 removed: the number of statements does not grow with active trips."""
    from sqlalchemy import event
    seen = []
    engine = db.get_bind()
    listener = lambda *a, **k: seen.append(1)
    event.listen(engine, "before_cursor_execute", listener)
    try:
        compute_live_route("MR-001", db)
    finally:
        event.remove(engine, "before_cursor_execute", listener)
    assert len(seen) == 2          # active trips + latest logs (grouped)


# ── shared cache ─────────────────────────────────────────────────────────────

class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def test_cache_hit_within_ttl_and_refresh_after():
    clock, calls = Clock(), []
    cache = SharedTTLCache(3.0, clock)
    compute = lambda: calls.append(1) or {"n": len(calls)}
    assert cache.get("MR-001", compute) == ({"n": 1}, False)
    clock.t += 2.9
    assert cache.get("MR-001", compute) == ({"n": 1}, True)
    clock.t += 0.2                     # 3.1 s after the first computation
    assert cache.get("MR-001", compute) == ({"n": 2}, False)
    assert len(calls) == 2


def test_cache_is_per_route():
    cache, calls = SharedTTLCache(3.0, Clock()), []
    cache.get("MR-001", lambda: calls.append("a") or {})
    cache.get("OTHER", lambda: calls.append("b") or {})
    assert calls == ["a", "b"]


def test_zero_ttl_disables_cache():
    cache, calls = SharedTTLCache(0, Clock()), []
    for _ in range(3):
        cache.get("MR-001", lambda: calls.append(1) or {})
    assert len(calls) == 3


def test_simultaneous_misses_compute_once():
    cache, calls = SharedTTLCache(3.0), []

    def slow():
        calls.append(1)
        time.sleep(0.05)
        return {"ok": True}

    threads = [threading.Thread(target=cache.get, args=("MR-001", slow)) for _ in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(calls) == 1


def test_cached_entry_point_opens_no_session_on_hit(db):
    live_route_cache.clear()
    opened = []

    def factory():
        opened.append(1)
        return db

    a = get_live_route_cached("MR-001", factory)
    b = get_live_route_cached("MR-001", factory)
    assert a is b and len(opened) == 1
    live_route_cache.clear()


# ── bounded: made-up route ids cannot grow memory ────────────────────────────

def test_random_route_ids_do_not_grow_the_cache():
    clock = Clock()
    cache = SharedTTLCache(3.0, clock, max_keys=8)
    for i in range(1000):
        cache.get("FAKE-%d" % i, lambda: {})
    assert len(cache) == 8
    assert len(cache._locks) <= 9           # cached keys + the one in progress


def test_expired_entries_are_dropped_and_room_is_reused():
    clock = Clock()
    cache = SharedTTLCache(3.0, clock, max_keys=2)
    cache.get("A", lambda: {"a": 1})
    cache.get("B", lambda: {"b": 1})
    clock.t += 3.1                          # A and B expire
    assert cache.get("MR-001", lambda: {"m": 1}) == ({"m": 1}, False)
    assert cache.get("MR-001", lambda: {"m": 2}) == ({"m": 1}, True)   # cached again
    assert set(cache._data) == {"MR-001"}


def test_full_cache_still_answers_uncached():
    cache, calls = SharedTTLCache(3.0, Clock(), max_keys=1), []
    cache.get("MR-001", lambda: {})
    for _ in range(3):
        value, hit = cache.get("OTHER", lambda: calls.append(1) or {"o": 1})
        assert value == {"o": 1} and hit is False
    assert len(calls) == 3
    assert cache.get("MR-001", lambda: {"x": 1})[1] is True      # the real route stays cached
