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
    """Readings without a GPS fix time: same trips, same chosen reading and
    the same fields as the original implementation; the only additions are
    the freshness fields and the "Z" on times."""
    new = compute_live_route(route, db)
    for k in ("polled_at", "live_count", "stale_count", "offline_count", "freshness_rule"):
        new.pop(k)
    for j in new["jeepneys"]:
        assert j.pop("freshness") in ("live", "stale", "offline")
        j.pop("age_s")
        j["last_updated"] = j["last_updated"][:-1] if j["last_updated"] else None   # drop "Z"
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


# ── freshness and the reading that counts as "now" ───────────────────────────
from app.public_live import LIVE_MAX_AGE_S, STALE_MAX_AGE_S, observed_at  # noqa: E402

NOW = datetime(2026, 12, 1, 4, 0, 0)


def reading(db, trip, i, *, recv_s_ago, fix_s_ago=None, lat=14.70, occ=10):
    db.add(GPSLog(log_id=f"{trip}_r{i}", trip_id=trip, device_id="RS-TEST0001", latitude=lat,
                  longitude=120.96, accuracy=8.0, occupancy_count=occ, over_capacity_flag=False,
                  gps_quality_flag=GPSQualityEnum.GOOD, client_seq=i,
                  timestamp=NOW - timedelta(seconds=recv_s_ago),
                  gps_timestamp=None if fix_s_ago is None else NOW - timedelta(seconds=fix_s_ago)))


@pytest.fixture
def fresh_db():
    with sqlite_db() as (session, _):
        for tid, jeep in (("LIVE", "J1"), ("STALE", "J2"), ("GONE", "J3"), ("FLUSH", "J4"), ("SKEW", "J5")):
            add_trip(session, tid, jeep=jeep)
        add_trip(session, "DONE", status=TripStatusEnum.COMPLETED, jeep="J6")
        reading(session, "LIVE", 0, recv_s_ago=5, fix_s_ago=6)
        reading(session, "STALE", 0, recv_s_ago=300, fix_s_ago=301)
        reading(session, "GONE", 0, recv_s_ago=7200, fix_s_ago=7200)        # phone died 2 h ago
        # reconnect: newest fix at lat .705 received first, then the old queue arrives
        reading(session, "FLUSH", 0, recv_s_ago=20, fix_s_ago=10, lat=14.705)
        for i in range(1, 6):
            reading(session, "FLUSH", i, recv_s_ago=4, fix_s_ago=900 - i, lat=14.60)
        # wrong phone clock: fix claims to be an hour in the future -> use receipt time
        reading(session, "SKEW", 0, recv_s_ago=30, fix_s_ago=-3600)
        reading(session, "DONE", 0, recv_s_ago=1, fix_s_ago=1)               # completed: never live
        session.commit()
        yield session


def test_freshness_classes_use_observation_time_and_server_clock(fresh_db):
    out = compute_live_route("MR-001", fresh_db, now=NOW)
    by = {j["trip_id"]: j for j in out["jeepneys"]}
    assert by["LIVE"]["freshness"] == "live" and by["LIVE"]["age_s"] == 6.0
    assert by["STALE"]["freshness"] == "stale"
    assert by["GONE"]["freshness"] == "offline" and by["GONE"]["age_s"] == 7200.0
    assert "DONE" not in by                                  # completed trips never appear
    assert (out["live_count"], out["stale_count"], out["offline_count"]) == (3, 1, 1)
    assert out["active_count"] == 5                          # unchanged meaning
    assert by["LIVE"]["last_updated"].endswith("Z") and out["polled_at"].endswith("Z")
    assert out["freshness_rule"] == {"live_max_age_s": LIVE_MAX_AGE_S, "stale_max_age_s": STALE_MAX_AGE_S}


def test_reconnect_upload_does_not_replace_the_newest_fix(fresh_db):
    by = {j["trip_id"]: j for j in compute_live_route("MR-001", fresh_db, now=NOW)["jeepneys"]}
    assert by["FLUSH"]["last_lat"] == 14.705                 # not the old queued 14.60
    assert by["FLUSH"]["freshness"] == "live" and by["FLUSH"]["age_s"] == 10.0


def test_future_phone_clock_falls_back_to_receipt_time(fresh_db):
    by = {j["trip_id"]: j for j in compute_live_route("MR-001", fresh_db, now=NOW)["jeepneys"]}
    assert by["SKEW"]["age_s"] == 30.0 and by["SKEW"]["freshness"] == "live"


def test_observed_at_rules():
    class R:  # minimal stand-in
        def __init__(self, fix, recv): self.gps_timestamp, self.timestamp = fix, recv
    t = datetime(2026, 12, 1, 4, 0)
    assert observed_at(R(None, t)) == t
    assert observed_at(R(t - timedelta(minutes=5), t)) == t - timedelta(minutes=5)
    assert observed_at(R(t + timedelta(seconds=30), t)) == t + timedelta(seconds=30)   # small skew ok
    assert observed_at(R(t + timedelta(hours=1), t)) == t                              # future: receipt


def test_many_active_jeepneys_each_appear_once_with_constant_queries(fresh_db):
    from sqlalchemy import event
    for k in range(12):
        add_trip(fresh_db, f"M{k}", jeep=f"K{k}")
        for i in range(3):
            reading(fresh_db, f"M{k}", i, recv_s_ago=10 - i, fix_s_ago=10 - i)
    fresh_db.commit()
    seen = []
    engine = fresh_db.get_bind()
    lst = lambda *a, **k: seen.append(1)
    event.listen(engine, "before_cursor_execute", lst)
    try:
        out = compute_live_route("MR-001", fresh_db, now=NOW)
    finally:
        event.remove(engine, "before_cursor_execute", lst)
    ids = [j["trip_id"] for j in out["jeepneys"]]
    assert len(ids) == len(set(ids)) == 17 and len(seen) == 2
