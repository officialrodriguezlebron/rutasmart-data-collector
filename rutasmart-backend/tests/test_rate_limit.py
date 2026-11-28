"""GPS rate limiting: identity keys, 429, Retry-After, window reset.

The real slowapi-decorated endpoints are called with hand-built Starlette
requests, so the shared limiter, its key function and its storage run exactly
as in production. No HTTP client dependency, no network.
"""
import json

import limits.storage.memory as limits_memory
import pytest
from slowapi.errors import RateLimitExceeded
from starlette.requests import Request

from app import rate_limit
from app.rate_limit import (GPS_BATCH_RATE_LIMIT_PER_MINUTE, gps_identity, limiter,
                            rate_limit_exceeded_handler)
from app.routes.gps_routes import create_gps_log_batch
from app.schemas.gps_schema import GPSBatchCreate
from app.security import create_token
from tests._sqlite import add_trip, sqlite_db

TRIP = "2026-11-28_TESTJEEP_MALANDAY-RECTO_rl"


def request(ip="203.0.113.7", user=None, device=None, path="/log/batch"):
    headers = []
    if user:
        headers.append((b"authorization",
                        ("Bearer " + create_token(user, "CONDUCTOR", user)).encode()))
    if device:
        headers.append((b"x-device-id", device.encode()))
    return Request({"type": "http", "method": "POST", "path": path, "headers": headers,
                    "client": (ip, 5555), "query_string": b""})


def body(seq):
    return GPSBatchCreate(logs=[{
        "trip_id": TRIP, "device_id": "RS-TEST0001", "latitude": 14.7187,
        "longitude": 120.9570, "accuracy": 8.0, "occupancy_count": 3,
        "gps_timestamp": 1793811439000 + seq, "client_seq": seq}])


@pytest.fixture
def db():
    limiter.reset()
    with sqlite_db() as (session, _):
        add_trip(session, TRIP)
        yield session
    limiter.reset()


def upload(db, req, seq=1):
    """`req` is a zero-argument factory: every HTTP request is a new Request
    object, and slowapi marks a Request as checked after its first pass."""
    return create_gps_log_batch(request=req(), batch=body(seq), db=db)


def exhaust(db, req):
    for i in range(GPS_BATCH_RATE_LIMIT_PER_MINUTE):
        upload(db, req, i + 1)


# ── identity ─────────────────────────────────────────────────────────────────

def test_identity_prefers_user_then_device_then_ip():
    assert gps_identity(request(user="USR-1", device="RS-DEV0001")) == "user:USR-1|device:RS-DEV0001"
    assert gps_identity(request(user="USR-1")) == "user:USR-1"
    assert gps_identity(request(device="RS-DEV0001")) == "device:RS-DEV0001"
    assert gps_identity(request(ip="198.51.100.2")) == "ip:198.51.100.2"


def test_forged_token_does_not_become_an_identity():
    req = Request({"type": "http", "method": "POST", "path": "/log/batch",
                   "headers": [(b"authorization", b"Bearer forged.token")],
                   "client": ("198.51.100.9", 1), "query_string": b""})
    assert gps_identity(req) == "ip:198.51.100.9"


def test_malformed_device_header_is_ignored():
    assert gps_identity(request(ip="198.51.100.3", device="x")) == "ip:198.51.100.3"


# ── under / over limit ───────────────────────────────────────────────────────

def test_under_limit_succeeds(db):
    req = lambda: request(user="USR-1", device="RS-DEV0001")
    for i in range(GPS_BATCH_RATE_LIMIT_PER_MINUTE):
        assert upload(db, req, i + 1).received == 1


def test_over_limit_raises_429_with_retry_after(db):
    req = lambda: request(user="USR-1")
    exhaust(db, req)
    refused = req()                   # the handler receives the refused request
    with pytest.raises(RateLimitExceeded) as e:
        upload(db, lambda: refused, 999)
    resp = rate_limit_exceeded_handler(refused, e.value)
    assert resp.status_code == 429
    retry = int(resp.headers["Retry-After"])
    assert 1 <= retry <= 60
    assert json.loads(resp.body)["retry_after_seconds"] == retry


def test_clients_behind_one_ip_are_limited_independently(db):
    shared_ip = "192.0.2.50"
    a = lambda: request(ip=shared_ip, user="USR-A", device="RS-DEVA001")
    b = lambda: request(ip=shared_ip, user="USR-B", device="RS-DEVB001")
    exhaust(db, a)
    with pytest.raises(RateLimitExceeded):
        upload(db, a, 500)
    assert upload(db, b, 501).received == 1        # B is unaffected by A


def test_same_user_two_devices_get_separate_buckets(db):
    a = lambda: request(user="USR-1", device="RS-PHONE01")
    b = lambda: request(user="USR-1", device="RS-PHONE02")
    exhaust(db, a)
    assert upload(db, b, 700).received == 1


def test_limit_resets_after_window(db, monkeypatch):
    req = lambda: request(user="USR-1")
    exhaust(db, req)
    with pytest.raises(RateLimitExceeded):
        upload(db, req, 800)

    real = limits_memory.time.time

    class Later:
        @staticmethod
        def time():
            return real() + 61

    monkeypatch.setattr(limits_memory, "time", Later)
    assert upload(db, req, 801).received == 1


def test_retry_after_counts_down_with_the_window(db, monkeypatch):
    req = lambda: request(user="USR-1")
    exhaust(db, req)
    refused = req()
    with pytest.raises(RateLimitExceeded) as e:
        upload(db, lambda: refused, 900)
    first = int(rate_limit_exceeded_handler(refused, e.value).headers["Retry-After"])
    now = rate_limit.time.time()

    class Plus30:
        @staticmethod
        def time():
            return now + 30

    monkeypatch.setattr(rate_limit, "time", Plus30)
    later = int(rate_limit_exceeded_handler(refused, e.value).headers["Retry-After"])
    assert 1 <= later <= 31
    assert later <= first - 29


def test_limits_can_be_disabled(db, monkeypatch):
    monkeypatch.setattr(rate_limit, "GPS_RATE_LIMIT_ENABLED", False)
    req = lambda: request(user="USR-1")
    for i in range(GPS_BATCH_RATE_LIMIT_PER_MINUTE * 2):
        assert upload(db, req, i + 1).received == 1


def test_handler_falls_back_to_window_length_without_stats():
    class FakeItem:
        def get_expiry(self):
            return 60

    class FakeLimit:
        limit = FakeItem()

    exc = RateLimitExceeded.__new__(RateLimitExceeded)
    exc.limit = FakeLimit()
    exc.detail = "12 per 1 minute"
    resp = rate_limit_exceeded_handler(request(), exc)
    assert resp.headers["Retry-After"] == "60"


# ── per-user ceiling: rotating X-Device-Id does not reset the limit ──────────

def test_rotating_device_header_hits_the_per_user_ceiling(db):
    from app.rate_limit import GPS_BATCH_USER_RATE_LIMIT_PER_MINUTE
    n = 0
    for i in range(GPS_BATCH_USER_RATE_LIMIT_PER_MINUTE):
        dev = "RS-ROT%04d" % i                 # a fresh device id on every request
        upload(db, lambda: request(user="USR-ROT", device=dev), i + 1)
        n += 1
    refused = request(user="USR-ROT", device="RS-ROT9999")
    with pytest.raises(RateLimitExceeded) as e:
        upload(db, lambda: refused, 9999)
    assert n == GPS_BATCH_USER_RATE_LIMIT_PER_MINUTE
    resp = rate_limit_exceeded_handler(refused, e.value)
    assert resp.status_code == 429 and 1 <= int(resp.headers["Retry-After"]) <= 60
    # another user on the same IP is not affected
    assert upload(db, lambda: request(user="USR-OTHER", device="RS-ROT9999"), 10000).received == 1


def test_user_ceiling_identity_ignores_device_header():
    from app.rate_limit import gps_user_identity
    assert gps_user_identity(request(user="USR-1", device="RS-AAA001")) == \
           gps_user_identity(request(user="USR-1", device="RS-BBB002")) == "alluser:USR-1"
    assert gps_user_identity(request(device="RS-AAA001")) == "device:RS-AAA001"
    assert gps_user_identity(request(ip="198.51.100.4")) == "ip:198.51.100.4"
