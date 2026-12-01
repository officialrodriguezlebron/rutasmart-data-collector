"""P1-2/P1-3 analytics cache, P1-6 configurable limits.

The real endpoints are called through their cache wrapper (the layer just
below slowapi), against SQLite built from the real corridor coordinates.
"""
import inspect
import threading
import time
from datetime import datetime, timedelta

import pytest
from fastapi import HTTPException
from slowapi.errors import RateLimitExceeded
from starlette.requests import Request

from app import analytics_cache as ac
from app import rate_limit
from app.models.gps_log import GPSLog, GPSQualityEnum
from app.models.trip import Trip, TripStatusEnum
from app.rate_limit import HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE, api_identity, limiter
from app.routes import analytics_routes, stop_zone_routes
from app.security import create_token
from app.ttl_cache import SharedTTLCache
from tests._real_fixture import load_real_trips
from tests._sqlite import sqlite_db


def cache_layer(fn):
    """The cache wrapper itself. functools.wraps copies its marker onto the
    slowapi wrapper above it, so take the innermost function carrying it."""
    while hasattr(getattr(fn, "__wrapped__", None), "_analytics_cache_name"):
        fn = fn.__wrapped__
    assert hasattr(fn, "_analytics_cache_name")
    return fn


run_all = cache_layer(analytics_routes.run_all_analytics)
run_all_raw = inspect.unwrap(analytics_routes.run_all_analytics)
merged = cache_layer(analytics_routes.run_merged_analytics)
recs = cache_layer(stop_zone_routes.get_stop_zone_recommendations)


@pytest.fixture
def db():
    ac.analytics_cache.clear()
    with sqlite_db() as (session, _):
        session.trip_ids = load_real_trips(session, max_points_per_trip=400)
        yield session
    ac.analytics_cache.clear()


@pytest.fixture
def dbscan_calls(monkeypatch):
    calls = []
    real = analytics_routes.run_dbscan

    def counting(*a, **k):
        calls.append(1)
        return real(*a, **k)

    monkeypatch.setattr(analytics_routes, "run_dbscan", counting)
    return calls


def call_run_all(db, tid, eps=50.0, mins=5):
    return run_all(trip_id=tid, request=None, eps_m=eps, min_samples=mins, db=db)


# ── hit, miss, and the data version ──────────────────────────────────────────

def test_second_identical_request_is_served_from_cache(db, dbscan_calls):
    tid = db.trip_ids[0]
    a = call_run_all(db, tid)
    b = call_run_all(db, tid)
    assert a is b
    assert len(dbscan_calls) == 1


def test_cached_result_equals_a_fresh_computation(db):
    tid = db.trip_ids[1]
    cached = call_run_all(db, tid)
    fresh = run_all_raw(trip_id=tid, request=None, eps_m=50.0, min_samples=5, db=db)
    assert cached.model_dump() == fresh.model_dump()


def test_different_parameters_are_different_entries(db, dbscan_calls):
    tid = db.trip_ids[0]
    call_run_all(db, tid, eps=50.0)
    call_run_all(db, tid, eps=30.0)
    call_run_all(db, tid, eps=50.0, mins=10)
    assert len(dbscan_calls) == 3


def test_a_new_gps_log_changes_the_key(db, dbscan_calls):
    tid = db.trip_ids[0]
    first = call_run_all(db, tid)
    db.add(GPSLog(log_id="NEW-1", trip_id=tid, device_id="RS-TEST0001",
                  latitude=14.62, longitude=120.99, accuracy=5.0, occupancy_count=25,
                  over_capacity_flag=False, gps_quality_flag=GPSQualityEnum.GOOD,
                  timestamp=datetime(2026, 10, 1, 5, 0, 0)))
    db.commit()
    second = call_run_all(db, tid)
    assert len(dbscan_calls) == 2
    assert second.gps_quality.total_logs == first.gps_quality.total_logs + 1


def test_trip_changes_change_the_key(db):
    tid = db.trip_ids[0]
    v1 = ac.trips_version(db, [tid])
    trip = db.query(Trip).filter(Trip.trip_id == tid).one()
    trip.end_time = trip.end_time + timedelta(seconds=1)
    db.commit()
    v2 = ac.trips_version(db, [tid])
    trip.official_capacity = 30
    db.commit()
    v3 = ac.trips_version(db, [tid])
    assert len({v1, v2, v3}) == 3
    assert ac.trips_version(db, [tid]) == v3          # stable when nothing changes


def test_ending_a_trip_makes_its_analytics_available_uncached(db):
    tid = db.trip_ids[2]
    trip = db.query(Trip).filter(Trip.trip_id == tid).one()
    trip.status = TripStatusEnum.ACTIVE
    db.commit()
    with pytest.raises(HTTPException) as e:
        call_run_all(db, tid)
    assert e.value.status_code == 409                 # errors are not cached
    trip.status = TripStatusEnum.COMPLETED
    db.commit()
    assert call_run_all(db, tid).trip_id == tid


def test_errors_are_not_cached(db, dbscan_calls):
    for _ in range(2):
        with pytest.raises(HTTPException) as e:
            call_run_all(db, "NO-SUCH-TRIP")
        assert e.value.status_code == 404
    assert len(ac.analytics_cache) == 0


def test_merged_order_is_part_of_the_key(db, dbscan_calls):
    ids = db.trip_ids[:3]
    a = merged(trip_ids=",".join(ids), request=None, eps_m=50.0, min_samples=5, db=db)
    b = merged(trip_ids=",".join(ids), request=None, eps_m=50.0, min_samples=5, db=db)
    c = merged(trip_ids=",".join(reversed(ids)), request=None, eps_m=50.0, min_samples=5, db=db)
    assert a is b and c is not a
    assert len(dbscan_calls) == 2


def test_merged_over_the_cap_bypasses_the_cache_and_keeps_its_error(db):
    ids = ",".join("T%d" % i for i in range(51))
    with pytest.raises(HTTPException) as e:
        merged(trip_ids=ids, request=None, eps_m=50.0, min_samples=5, db=db)
    assert e.value.status_code == 400
    assert len(ac.analytics_cache) == 0


def test_publishing_changes_the_recommendations_key(db):
    d = "MALANDAY-RECTO"
    empty = recs(request=None, route_id="MR-001", direction=d, db=db)
    assert empty["zones"] == []
    fp = inspect.unwrap(stop_zone_routes.preview_stop_zones)(
        request=None, route_id="MR-001", direction=d, db=db)["fingerprint"]
    inspect.unwrap(stop_zone_routes.publish_stop_zones)(
        request=None, route_id="MR-001", direction=d, expected_fingerprint=fp, db=db)
    after = recs(request=None, route_id="MR-001", direction=d, db=db)
    assert after["zones"], "publish must be visible immediately, not after a TTL"


# ── coalescing and the concurrency cap ───────────────────────────────────────

def test_simultaneous_identical_misses_compute_once():
    cache, calls = SharedTTLCache(60, max_keys=8, when_full="evict"), []

    def slow():
        calls.append(1)
        time.sleep(0.05)
        return {"ok": 1}

    threads = [threading.Thread(target=cache.get, args=("k", slow)) for _ in range(10)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len(calls) == 1


def test_no_connection_is_held_while_waiting_for_the_cache(db, monkeypatch):
    seen = []
    real_get = ac.analytics_cache.get

    def spying_get(key, compute):
        seen.append(db.in_transaction())          # what a waiting request holds
        return real_get(key, compute)

    monkeypatch.setattr(ac.analytics_cache, "get", spying_get)
    call_run_all(db, db.trip_ids[0])
    assert seen == [False]


def test_heavy_work_is_capped(monkeypatch):
    monkeypatch.setattr(ac, "heavy_slots", threading.BoundedSemaphore(2))
    running, peak, lock = [0], [0], threading.Lock()

    def work():
        with lock:
            running[0] += 1
            peak[0] = max(peak[0], running[0])
        time.sleep(0.05)
        with lock:
            running[0] -= 1

    threads = [threading.Thread(target=ac.run_heavy, args=(work,)) for _ in range(8)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert peak[0] == 2


def test_waiting_too_long_returns_503_with_retry_after(monkeypatch):
    slots = threading.BoundedSemaphore(1)
    slots.acquire()                                   # every slot busy
    monkeypatch.setattr(ac, "heavy_slots", slots)
    monkeypatch.setattr(ac, "ANALYTICS_QUEUE_TIMEOUT_SECONDS", 0.05)
    with pytest.raises(HTTPException) as e:
        ac.run_heavy(lambda: 1)
    assert e.value.status_code == 503
    assert e.value.headers["Retry-After"] == "10"


def test_evicting_cache_keeps_the_newest_entries():
    clock = [0.0]
    cache = SharedTTLCache(100, clock=lambda: clock[0], max_keys=3, when_full="evict")
    for i in range(5):
        clock[0] += 1
        cache.get("k%d" % i, lambda i=i: i)
    assert set(cache._data) == {"k2", "k3", "k4"}


def test_zero_ttl_turns_the_cache_off(monkeypatch, db, dbscan_calls):
    monkeypatch.setattr(ac, "analytics_cache", SharedTTLCache(0))
    tid = db.trip_ids[0]
    call_run_all(db, tid)
    call_run_all(db, tid)
    assert len(dbscan_calls) == 2


# ── P1-6: configurable limits keyed by user ──────────────────────────────────

def admin_request(user=None, ip="192.0.2.10"):
    headers = []
    if user:
        headers.append((b"authorization",
                        ("Bearer " + create_token(user, "ADMIN", user)).encode()))
    return Request({"type": "http", "method": "GET", "path": "/analytics/merged/run-all",
                    "headers": headers, "client": (ip, 1), "query_string": b""})


def test_default_limits_are_the_previous_hard_coded_values():
    assert rate_limit.ANALYTICS_LIMIT == "20/minute"
    assert rate_limit.ANALYTICS_RUN_ALL_LIMIT == "10/minute"
    assert rate_limit.HEAVY_ANALYTICS_LIMIT == "5/minute"


def test_api_identity_is_the_user_not_the_proxy_address():
    assert api_identity(admin_request("ADM-1")) == "user:ADM-1"
    assert api_identity(admin_request()) == "ip:192.0.2.10"


def test_two_admins_behind_one_address_have_separate_heavy_buckets(db):
    limiter.reset()
    endpoint = analytics_routes.run_merged_analytics       # with slowapi on top

    def hit(user):
        try:
            endpoint(request=admin_request(user), trip_ids="NONE", eps_m=50.0,
                     min_samples=5, db=db)
        except HTTPException:
            pass                                          # 404: no logs, still counted

    for _ in range(HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE):
        hit("ADM-A")
    with pytest.raises(RateLimitExceeded):
        hit("ADM-A")
    hit("ADM-B")                                          # unaffected
    limiter.reset()


def test_api_limits_can_be_switched_off(db, monkeypatch):
    limiter.reset()
    monkeypatch.setattr(rate_limit, "API_RATE_LIMIT_ENABLED", False)
    for _ in range(HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE * 2):
        try:
            analytics_routes.run_merged_analytics(
                request=admin_request("ADM-C"), trip_ids="NONE", eps_m=50.0,
                min_samples=5, db=db)
        except HTTPException:
            pass
    limiter.reset()
