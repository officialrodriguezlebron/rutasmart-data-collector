"""TripMap quality filter: server filter == client filter on the "all" response.

TripMap used to re-request /analytics/{id}/logs?quality=good|poor (and re-run
run-all) on every toggle. It now fetches quality=all once and filters in the
browser. This test pins the backend side of that equivalence:

  1. For a seeded trip, good == [l for l in all if quality in (GOOD, ACCEPTABLE)]
     and poor == [l for l in all if quality == POOR], in the same order.
  2. The three real responses are written to a shared fixture that the
     frontend test (rutas-frontend/src/utils/logQuality.test.js) loads, so the
     browser filter is checked against actual endpoint output, not a copy of
     the rule. The fixture is regenerated when the endpoint output changes
     and the test fails if the committed copy is out of date.
"""
import json
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from app.models.gps_log import GPSLog, GPSQualityEnum
from app.models.trip import TripStatusEnum
from app.routes.analytics_routes import get_raw_logs
from tests._sqlite import add_trip, sqlite_db

TRIP = "2026-11-28_TESTJEEP_MALANDAY-RECTO_quality"
FIXTURE = (Path(__file__).resolve().parents[2]
           / "rutas-frontend" / "src" / "utils" / "__fixtures__" / "raw_logs_by_quality.json")
handler = get_raw_logs.__wrapped__
QUALITIES = [GPSQualityEnum.GOOD, GPSQualityEnum.ACCEPTABLE, GPSQualityEnum.POOR]


@pytest.fixture
def db():
    with sqlite_db() as (session, _):
        add_trip(session, TRIP, status=TripStatusEnum.COMPLETED)
        base = datetime(2026, 11, 28, 0, 0, 0)
        for i in range(40):
            q = QUALITIES[(i * 7) % 3] if i % 11 else GPSQualityEnum.POOR
            session.add(GPSLog(
                log_id="Q_%03d" % i, trip_id=TRIP, device_id="RS-TEST0001",
                latitude=round(14.70 + i * 1.3e-4, 7), longitude=round(120.96 + i * 0.7e-4, 7),
                accuracy=float(5 + (i * 13) % 70), occupancy_count=(i * 3) % 34,
                over_capacity_flag=((i * 3) % 34) > 26, gps_quality_flag=q, client_seq=i,
                # inserted out of time order on purpose: the endpoint orders by timestamp
                timestamp=base + timedelta(seconds=3 * ((i * 17) % 40))))
        session.commit()
        yield session


def responses(db):
    return {q: handler(trip_id=TRIP, request=None, quality=q, db=db)
            for q in ("all", "good", "poor")}


def test_server_filter_equals_filtering_all(db):
    r = responses(db)
    assert r["good"] == [l for l in r["all"] if l["quality"] in ("GOOD", "ACCEPTABLE")]
    assert r["poor"] == [l for l in r["all"] if l["quality"] == "POOR"]
    assert len(r["good"]) + len(r["poor"]) == len(r["all"]) == 40


def test_shared_fixture_is_current(db):
    r = responses(db)
    current = json.dumps(r, indent=1, sort_keys=True) + "\n"
    if not FIXTURE.exists():
        FIXTURE.parent.mkdir(parents=True, exist_ok=True)
        FIXTURE.write_text(current, encoding="utf-8")
    assert FIXTURE.read_text(encoding="utf-8") == current, (
        "raw_logs_by_quality.json is out of date; delete it and re-run this test")
