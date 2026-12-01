"""Published zone names never say "Demand hotspot"; per-trip CSV is formula-safe
and imports back to the original values."""
import asyncio
import csv
import inspect
import io
from datetime import datetime, timedelta

import pytest

from app.analytics.canonical_stop_match import GENERIC_PREFIX, generic_label, INVALID_LABEL
from app.csv_safety import escape_cell, unescape_cell, needs_escape
from app.models.gps_log import GPSLog
from app.models.published_stop_zone import PublishedStopZone
from app.models.trip import Trip, TripStatusEnum
from tests._sqlite import sqlite_db

FAR = (14.7400, 121.0400)   # nowhere near a verified stop or the route


# ── Published stop names ─────────────────────────────────────────────────────
def test_generated_generic_names_describe_a_stop_area_not_demand():
    assert generic_label(14.62, 120.98) == "Stop area at 14.6200, 120.9800"
    assert GENERIC_PREFIX == "Stop area"
    for text in (generic_label(*FAR), INVALID_LABEL):
        assert "demand" not in text.lower() and "hotspot" not in text.lower() and "unnamed" not in text.lower()


def test_existing_published_rows_are_named_at_read_time_without_a_stored_name():
    from app.routes.stop_zone_routes import get_published_stops_admin, get_public_stop_zones
    assert "name" not in PublishedStopZone.__table__.columns      # nothing stored to migrate
    with sqlite_db() as (db, _):
        db.add(PublishedStopZone(route_id="MR-001", direction="MALANDAY-RECTO", cluster_id=1,
                                 lat=FAR[0], lon=FAR[1], point_count=40, demand_tier="Normal",
                                 avg_occupancy=10.0, peak_period="Midday", load_factor_pct=38.5,
                                 color="#30d158", rank=1, published_at=datetime(2026, 11, 1),
                                 trips_analyzed=5, logs_analyzed=900))
        db.commit()
        admin = inspect.unwrap(get_published_stops_admin)(route_id="MR-001", direction="MALANDAY-RECTO", db=db)
        public = inspect.unwrap(get_public_stop_zones)(route_id="MR-001", direction="MALANDAY-RECTO", db=db)
        stored = db.query(PublishedStopZone).one()
        assert (stored.lat, stored.lon, stored.point_count) == (FAR[0], FAR[1], 40)   # record untouched
    names = [z["name"] for z in admin["stop_zones"]] + [z["name"] for z in public["stop_zones"]]
    assert names and all(n.startswith(GENERIC_PREFIX) or "Along" in n or "Near" in n for n in names), names
    assert not any("Demand hotspot" in n for n in names)


# ── CSV formula protection ───────────────────────────────────────────────────
MALICIOUS = ["=HYPERLINK(\"http://x\",\"y\")", "+SUM(1,2)", "-2+3", "@cmd", "\t=1+1", "\r=1+1",
             "  =1+1", " \t@x", "'=already", "''+x"]
ORDINARY = ["RS-7F3A21", "2026-11-05_JEEP4_MALANDAY-RECTO_ab12", "GOOD", "device 12", "",
            "a=b", "x-1", "O'Neil", "'quoted", "2026-11-05T01:00:00Z"]


@pytest.mark.parametrize("v", MALICIOUS)
def test_malicious_text_is_neutralised_and_round_trips(v):
    out = escape_cell(v)
    assert out.startswith("'")                      # spreadsheet shows it as text
    assert not out.lstrip(" \t\r").startswith(("=", "+", "-", "@"))
    assert unescape_cell(out) == v                  # import restores the original


@pytest.mark.parametrize("v", ORDINARY)
def test_ordinary_text_is_unchanged(v):
    assert not needs_escape(v)
    assert escape_cell(v) == v and unescape_cell(v) == v


def test_numbers_are_never_prefixed():
    assert escape_cell(-12.5) == -12.5 and escape_cell(0) == 0 and escape_cell(None) is None


def _export(db, trip_id):
    from app.routes.trip_routes import export_trip_csv
    resp = inspect.unwrap(export_trip_csv)(trip_id=trip_id, db=db)

    async def body():
        return b"".join([c if isinstance(c, bytes) else c.encode() async for c in resp.body_iterator])
    return asyncio.run(body()).decode()


def test_export_protects_client_text_but_not_stored_values_and_imports_back():
    from app import main
    evil_device, evil_trip = "=cmd|' /C calc'!A0", "+TRIP-1"
    with sqlite_db() as (db, _):
        t0 = datetime(2026, 11, 5, 1, 0)
        db.add(Trip(trip_id=evil_trip, route_id="MR-001", direction="MALANDAY-RECTO", recorder_id=evil_device,
                    jeep_code="J1", official_capacity=26, starting_occupancy=0,
                    status=TripStatusEnum.COMPLETED, start_time=t0, created_at=t0))
        for i in range(3):
            db.add(GPSLog(log_id=f"@L{i}", trip_id=evil_trip, device_id=evil_device, latitude=14.62,
                          longitude=120.98, accuracy=8.0, occupancy_count=i,
                          over_capacity_flag=False, gps_quality_flag="GOOD",
                          timestamp=t0 + timedelta(seconds=3 * i)))
        db.commit()
        text = _export(db, evil_trip)
        assert db.query(GPSLog).filter(GPSLog.device_id == evil_device).count() == 3   # stored as is

        rows = list(csv.DictReader(io.StringIO(text)))
        assert rows[0]["device_id"] == "'" + evil_device
        assert rows[0]["trip_id"] == "'" + evil_trip
        assert rows[0]["log_id"] == "'@L0"
        assert rows[2]["accuracy"] == "8.0" and rows[0]["latitude"] == "14.62"   # numbers as written
        assert rows[0]["gps_quality_flag"] == "GOOD"

        # Import the protected file back: client text returns to its original value.
        db.query(GPSLog).delete(); db.query(Trip).delete(); db.commit()

        class Upload:
            filename = "t.csv"
            async def read(self):
                return text.encode()
        out = asyncio.run(inspect.unwrap(main.import_trip_csv)(request=None, file=Upload(), db=db))
        trip = db.get(Trip, out["imported"])
        assert trip is not None and trip.trip_id == evil_trip and trip.recorder_id == evil_device
        logs = db.query(GPSLog).filter(GPSLog.trip_id == evil_trip).order_by(GPSLog.timestamp).all()
        assert {l.device_id for l in logs} == {evil_device}
        assert [l.occupancy_count for l in logs] == [0, 1, 2]
