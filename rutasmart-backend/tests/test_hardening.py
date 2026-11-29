"""API hardening R1-R6: CORS exposed headers, request IDs and the request
log, X-Cache, and the new or re-keyed rate limits.

Requests go through the real app (tests/_asgi.py): middleware, CORS,
routing, auth dependencies, slowapi and the 429 handler, against SQLite.
Nothing touches PostgreSQL, Railway or the network.
"""
import logging
import re
import threading

import pytest

from app import analytics_cache as ac
from app import main
from app.database import get_db
from app.routes import ml_random_forest
from app.rate_limit import HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE, limiter
from app.security import create_token
from tests._asgi import multipart, request
from tests._real_fixture import load_real_trips
from tests._sqlite import sqlite_db

ORIGIN = "https://rutasmart-data-collector.vercel.app"
EXPOSED = {"retry-after", "x-request-id", "x-cache"}


def token(user="ADM-1", role="ADMIN"):
    return "Bearer " + create_token(user, role, user)


def auth(user="ADM-1", role="ADMIN", **extra):
    return {"authorization": token(user, role), "origin": ORIGIN, **extra}


@pytest.fixture
def db(monkeypatch):
    """Empty SQLite behind the real app; limits and caches reset."""
    monkeypatch.setattr(main, "API_KEY", "")
    limiter.reset()
    ac.analytics_cache.clear()
    with sqlite_db() as (session, _):
        main.app.dependency_overrides[get_db] = lambda: session
        try:
            yield session
        finally:
            main.app.dependency_overrides.pop(get_db, None)
            limiter.reset()
            ac.analytics_cache.clear()


@pytest.fixture
def real_db(db):
    db.trip_ids = load_real_trips(db, max_points_per_trip=400)
    return db


def call(method, url, **kw):
    return request(main.app, method, url, **kw)


def exposed(resp):
    return {h.strip().lower() for h in resp.headers.get("access-control-expose-headers", "").split(",")}


# ── R1: CORS ─────────────────────────────────────────────────────────────────

def test_cors_exposes_retry_after_request_id_and_cache(db):
    r = call("GET", "/", headers={"origin": ORIGIN})
    assert r.status == 200
    assert r.headers["access-control-allow-origin"] == ORIGIN
    assert EXPOSED <= exposed(r)


def test_cors_is_still_closed_to_unknown_origins(db):
    r = call("GET", "/", headers={"origin": "https://evil.example"})
    assert "access-control-allow-origin" not in r.headers


def test_429_is_readable_cross_origin(db):
    for _ in range(10):
        call("POST", "/trip/end-trip/NOPE", headers=auth("CON-1", "CONDUCTOR"))
    r = call("POST", "/trip/end-trip/NOPE", headers=auth("CON-1", "CONDUCTOR"))
    assert r.status == 429
    assert "retry-after" in exposed(r)
    assert 1 <= int(r.headers["retry-after"]) <= 60


# ── R6: request IDs and the request log ──────────────────────────────────────

def test_every_response_gets_a_request_id(db):
    a, b = call("GET", "/"), call("GET", "/")
    assert re.fullmatch(r"[0-9a-f]{32}", a.headers["x-request-id"])
    assert a.headers["x-request-id"] != b.headers["x-request-id"]


def test_a_well_formed_incoming_request_id_is_kept(db):
    r = call("GET", "/", headers={"x-request-id": "client-abc.123_XYZ"})
    assert r.headers["x-request-id"] == "client-abc.123_XYZ"


@pytest.mark.parametrize("bad", ["short", "has space in it", "x" * 65,
                                 "inject\nrequest_id=fake", "semi;colon;value"])
def test_a_malformed_incoming_request_id_is_replaced(db, bad):
    r = call("GET", "/", headers={"x-request-id": bad})
    assert re.fullmatch(r"[0-9a-f]{32}", r.headers["x-request-id"])


def test_rejected_api_key_response_carries_a_request_id(db, monkeypatch, caplog):
    monkeypatch.setattr(main, "API_KEY", "the-real-key")
    with caplog.at_level(logging.WARNING, logger="rutasmart"):
        r = call("GET", "/admin/trips", headers={"x-api-key": "wrong-key-value"})
    assert r.status == 401
    rid = r.headers["x-request-id"]
    line = next(m for m in caplog.messages if "invalid API key" in m)
    assert rid in line and "path=/admin/trips" in line
    assert "wrong-key-value" not in line and "the-real-key" not in line


def test_request_line_is_structured_and_leaks_nothing(db, caplog):
    secret_token = token("ADM-9")
    with caplog.at_level(logging.INFO, logger="rutasmart"):
        r = call("POST", "/trip/start-trip?secret=querysecret",
                 headers={"authorization": secret_token, "x-api-key": "apikeysecret"},
                 json={"route_id": "MR-001", "direction": "MALANDAY-RECTO",
                       "recorder_id": "RS-1", "jeep_code": "J1",
                       "official_capacity": 26, "starting_occupancy": 99})
    assert r.status == 400                           # occupancy > capacity: no write
    line = next(m for m in caplog.messages if m.startswith("request_id="))
    assert re.fullmatch(
        r"request_id=[0-9a-f]{32} method=POST route=/trip/start-trip status=400 "
        r"duration_ms=\d+\.\d cache=-", line), line
    for leaked in (secret_token.split()[1], "apikeysecret", "querysecret", "RS-1", "J1"):
        assert leaked not in line


def test_route_template_is_logged_not_the_raw_path(db, caplog):
    with caplog.at_level(logging.INFO, logger="rutasmart"):
        call("POST", "/trip/end-trip/2026-11-05_J1_MR_abcd", headers=auth("CON-1", "CONDUCTOR"))
    line = next(m for m in caplog.messages if m.startswith("request_id="))
    assert "route=/trip/end-trip/{trip_id} status=404" in line
    assert "abcd" not in line


def test_unmatched_path_logs_the_path(db, caplog):
    with caplog.at_level(logging.INFO, logger="rutasmart"):
        r = call("GET", "/no/such/route")
    assert r.status == 404
    assert any("route=/no/such/route status=404" in m for m in caplog.messages)


def test_an_unmatched_path_cannot_forge_a_log_line(db, caplog):
    with caplog.at_level(logging.INFO, logger="rutasmart"):
        # newline (Starlette's URL parsing already drops it), a space that
        # would start a fake field, and an ESC that nothing upstream removes
        call("GET", "/x\nrequest_id=forged status=200\x1b[2J")
    lines = [m for m in caplog.messages if m.startswith("request_id=")]
    assert len(lines) == 1 and "\n" not in lines[0] and "\x1b" not in lines[0]
    assert "route=/xrequest_id=forged?status=200?[2J status=404" in lines[0]


def _boom():
    raise RuntimeError("internal detail: db password=hunter2 at /srv/app.py:42")


@pytest.mark.parametrize("incoming", [None, "client-trace-0001"])
def test_unhandled_500_carries_the_logged_request_id(db, caplog, incoming):
    main.app.dependency_overrides[get_db] = _boom
    headers = auth() if incoming is None else auth(**{"x-request-id": incoming})
    with caplog.at_level(logging.INFO, logger="rutasmart"):
        r = call("GET", "/admin/trips", headers=headers, server_exceptions=True)
    assert r.status == 500
    # the normal production 500: no stack trace, no exception text
    assert r.json() == {"detail": "An internal server error occurred. Check server logs."}
    assert b"hunter2" not in r.body and b"Traceback" not in r.body
    rid = r.headers["x-request-id"]
    if incoming:
        assert rid == incoming
    else:
        assert re.fullmatch(r"[0-9a-f]{32}", rid)
    # exactly the ID in both log lines, and no second ID was made
    handler_line = next(m for m in caplog.messages if m.startswith("Unhandled exception"))
    request_line = next(m for m in caplog.messages if m.startswith("request_id="))
    assert handler_line.endswith("request_id=" + rid)
    assert request_line.startswith("request_id=%s " % rid)
    assert "status=500" in request_line and "hunter2" not in request_line
    assert len(r.raw_headers) == len(r.headers)        # one X-Request-ID, not two


def test_handled_errors_keep_their_own_responses(db):
    r = call("POST", "/trip/end-trip/NOPE", headers=auth("CON-1", "CONDUCTOR"))
    assert r.status == 404 and r.json() == {"detail": "Trip not found"}
    assert [k for k, _ in r.raw_headers].count("x-request-id") == 1


# ── R6: X-Cache ──────────────────────────────────────────────────────────────

def test_analytics_responses_say_miss_then_hit(real_db, caplog):
    url = "/analytics/%s/run-all" % real_db.trip_ids[0]
    with caplog.at_level(logging.INFO, logger="rutasmart"):
        first = call("GET", url, headers=auth())
        second = call("GET", url, headers=auth())
    assert (first.status, second.status) == (200, 200)
    assert first.headers["x-cache"] == "MISS"
    assert second.headers["x-cache"] == "HIT"
    assert first.json() == second.json()
    lines = [m for m in caplog.messages if "route=/analytics/{trip_id}/run-all" in m]
    assert lines[0].endswith("cache=MISS") and lines[1].endswith("cache=HIT")


def test_errors_carry_no_cache_header(db):
    r = call("GET", "/analytics/NO-SUCH-TRIP/run-all", headers=auth())
    assert r.status == 404
    assert "x-cache" not in r.headers


def test_bypass_is_logged_but_not_sent(real_db, caplog):
    # over the 50-trip cap: the cache is bypassed and the endpoint's own 400 stands
    ids = ",".join("T%d" % i for i in range(51))
    with caplog.at_level(logging.INFO, logger="rutasmart"):
        r = call("GET", "/analytics/merged/run-all?trip_ids=" + ids, headers=auth())
    assert r.status == 400 and "x-cache" not in r.headers


def test_public_endpoints_expose_no_cache_information(real_db):
    for url in ("/public/route/MR-001", "/public/route/MR-001",
                "/public/route/MR-001/stop-zones?direction=MALANDAY-RECTO"):
        r = call("GET", url, headers={"origin": ORIGIN})
        assert r.status == 200, url
        assert "x-cache" not in r.headers, url
        assert "x-request-id" in r.headers


# ── R2-R5: limits ────────────────────────────────────────────────────────────

def _limit_holds(make_call, limit, other):
    """``limit`` calls pass the limiter, the next is 429 with Retry-After,
    and ``other`` (a different user, same address) is unaffected."""
    for i in range(limit):
        assert make_call(None).status != 429, "call %d refused early" % (i + 1)
    refused = make_call(None)
    assert refused.status == 429
    assert int(refused.headers["retry-after"]) >= 1
    assert refused.json()["retry_after_seconds"] == int(refused.headers["retry-after"])
    assert make_call(other).status != 429


def test_publish_is_limited_per_user(db):
    def go(user):
        return call("POST", "/admin/route/MR-001/publish-stops?direction=MALANDAY-RECTO",
                    headers=auth(user or "ADM-A"))
    assert go(None).status == 404                    # empty DB: nothing published
    limiter.reset()
    _limit_holds(go, HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE, "ADM-B")


def test_ml_random_forest_is_limited_per_user(db):
    def go(user):
        return call("POST", "/api/clusters/ml-random-forest", json={},
                    headers=auth(user or "ADM-A"))
    assert go(None).status in (404, 503)             # no trips, or no model file
    limiter.reset()
    _limit_holds(go, HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE, "ADM-B")


def test_import_is_limited_per_user(db):
    body, ctype = multipart("file", "notes.txt", b"x")
    def go(user):
        return call("POST", "/admin/import", body=body,
                    headers={**auth(user or "ADM-A"), "content-type": ctype})
    assert go(None).status == 400                    # not a .csv: nothing written
    limiter.reset()
    _limit_holds(go, HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE, "ADM-B")


def test_end_trip_is_limited_per_user_not_per_address(db):
    def go(user):
        return call("POST", "/trip/end-trip/NOPE", headers=auth(user or "CON-A", "CONDUCTOR"))
    _limit_holds(go, 10, "CON-B")


def test_start_trip_is_limited_per_user_not_per_address(db):
    payload = {"route_id": "MR-001", "direction": "MALANDAY-RECTO", "recorder_id": "R",
               "jeep_code": "J", "official_capacity": 26, "starting_occupancy": 99}
    def go(user):
        return call("POST", "/trip/start-trip", json=payload,
                    headers=auth(user or "CON-A", "CONDUCTOR"))
    _limit_holds(go, 10, "CON-B")


def test_trip_routes_still_require_a_role(db):
    assert call("POST", "/trip/end-trip/NOPE").status == 401
    assert call("POST", "/trip/end-trip/NOPE",
                headers={"authorization": token("X", "ANALYST")}).status == 403


def test_heavy_limits_are_unchanged_defaults():
    assert HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE == 5


# ── R2, R3: publish and ML run under the shared concurrency cap ─────────────

@pytest.mark.parametrize("method,url,kw", [
    ("POST", "/admin/route/MR-001/publish-stops?direction=MALANDAY-RECTO", {}),
    ("POST", "/api/clusters/ml-random-forest", {"json": {}}),
])
def test_publish_and_ml_wait_for_a_heavy_slot(db, monkeypatch, method, url, kw):
    if "ml-random-forest" in url and not ml_random_forest._MODEL_PATH.exists():
        pytest.skip("no trained model file: the endpoint answers 503 before the cap")
    busy = threading.BoundedSemaphore(1)
    busy.acquire()                                    # every slot taken
    monkeypatch.setattr(ac, "heavy_slots", busy)
    monkeypatch.setattr(ac, "ANALYTICS_QUEUE_TIMEOUT_SECONDS", 0.05)
    r = call(method, url, headers=auth(), **kw)
    assert r.status == 503
    assert r.json()["detail"] == "Analytics are busy; try again shortly."
    assert r.headers["retry-after"] == "10"
    assert "retry-after" in exposed(r)
