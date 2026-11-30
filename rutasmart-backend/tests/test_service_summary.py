"""Service summary: Manila service days, eligibility, reading-weighted means,
no-data windows and cluster support counts."""
import inspect
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.analytics import service_summary as ss
from app.analytics.algorithms import GPSPoint, cluster_support, VISIT_GAP_S
from app.models.gps_log import GPSLog
from app.models.trip import TripStatusEnum
from tests._sqlite import sqlite_db, add_trip


def trip(tid, start, direction="MALANDAY-RECTO", status="COMPLETED", jeep="J1", cap=20, end=None):
    return SimpleNamespace(trip_id=tid, start_time=start, end_time=end, direction=direction,
                           status=status, jeep_code=jeep, official_capacity=cap)


def readings(start, n, occ, step=5, quality="GOOD"):
    return [ss.Reading(start + timedelta(seconds=i * step), occ, quality) for i in range(n)]


# ── Service day boundaries (Asia/Manila, stored naive UTC) ───────────────────
def test_service_day_uses_manila_date():
    assert ss.service_day(datetime(2026, 11, 4, 15, 59)) == "2026-11-04"   # 23:59 PHT
    assert ss.service_day(datetime(2026, 11, 4, 16, 0)) == "2026-11-05"    # 00:00 PHT next day


def test_day_bounds_cover_whole_manila_days():
    start, end = ss.day_bounds_utc("2026-11-05", "2026-11-05")
    assert start == datetime(2026, 11, 4, 16, 0)
    assert end == datetime(2026, 11, 5, 16, 0)


# ── Eligibility ──────────────────────────────────────────────────────────────
def test_excluded_trips_are_counted_by_reason_not_dropped():
    t0 = datetime(2026, 11, 5, 0, 0)   # 08:00 PHT
    trips = [trip("A", t0), trip("B", t0, status="ACTIVE"), trip("C", t0, status="CANCELLED"),
             trip("D", t0)]
    rs = {"A": readings(t0, 30, 10), "B": readings(t0, 30, 10), "C": readings(t0, 30, 10),
          "D": readings(t0, 5, 10)}
    out = ss.summarize(trips, rs)
    assert out["eligible_trip_ids"] == ["A"]
    assert out["eligibility"]["excluded"] == {
        "Still recording": 1, "Cancelled": 1, f"Fewer than {ss.MIN_READINGS} readings": 1}
    assert out["totals"]["trips"] == 1 and out["totals"]["readings"] == 30
    assert {r["trip_id"]: r["eligible"] for r in out["trips"]} == {"A": True, "B": False, "C": False, "D": False}


# ── Aggregation: reading-weighted, never an average of trip averages ─────────
def test_load_factor_is_reading_weighted():
    t0 = datetime(2026, 11, 5, 0, 0)
    trips = [trip("A", t0, jeep="J1"), trip("B", t0, jeep="J2")]
    rs = {"A": readings(t0, 90, 20), "B": readings(t0, 30, 0)}   # 100% x90, 0% x30
    out = ss.summarize(trips, rs)
    assert out["totals"]["mean_load_factor_pct"] == 75.0   # (90*100 + 30*0)/120, not (100+0)/2
    assert out["totals"]["vehicles"] == 2
    assert out["totals"]["above_capacity_pct"] == 0.0


# ── No observations is None, not 0 ───────────────────────────────────────────
def test_empty_windows_report_none_not_zero():
    t0 = datetime(2026, 11, 5, 0, 0)   # 08:00 PHT -> Morning Peak only
    out = ss.summarize([trip("A", t0)], {"A": readings(t0, 30, 10)}, direction="MALANDAY-RECTO")
    rows = {r["window"]: r for r in out["windows"]}
    assert rows["Morning Peak"]["readings"] == 30
    assert rows["Morning Peak"]["mean_load_factor_pct"] == 50.0
    for w in ("Midday", "Afternoon Peak", "Off-Peak"):
        assert rows[w]["readings"] == 0
        assert rows[w]["mean_load_factor_pct"] is None
        assert rows[w]["above_capacity_pct"] is None
    assert {r["direction"] for r in out["windows"]} == {"MALANDAY-RECTO"}


def test_no_trips_gives_empty_totals_without_zero_load():
    out = ss.summarize([], {})
    assert out["totals"]["readings"] == 0
    assert out["totals"]["mean_load_factor_pct"] is None
    assert out["days"] == []


def test_both_directions_get_separate_and_combined_windows():
    t0 = datetime(2026, 11, 5, 0, 0)
    trips = [trip("A", t0), trip("B", t0, direction="RECTO-MALANDAY")]
    out = ss.summarize(trips, {"A": readings(t0, 30, 10), "B": readings(t0, 30, 20)})
    morning = {r["direction"]: r for r in out["windows"] if r["window"] == "Morning Peak"}
    assert morning["MALANDAY-RECTO"]["trips"] == 1
    assert morning["RECTO-MALANDAY"]["trips"] == 1
    assert morning["ALL"]["trips"] == 2 and morning["ALL"]["mean_load_factor_pct"] == 75.0


def test_days_split_by_manila_service_day():
    d1 = datetime(2026, 11, 4, 15, 0)   # 23:00 PHT on 11-04
    d2 = datetime(2026, 11, 4, 17, 0)   # 01:00 PHT on 11-05
    out = ss.summarize([trip("A", d1), trip("B", d2)], {"A": readings(d1, 30, 10), "B": readings(d2, 30, 10)})
    assert [d["date"] for d in out["days"]] == ["2026-11-04", "2026-11-05"]
    assert all(d["trips"] == 1 for d in out["days"])


def test_trip_quality_status_uses_three_way_split():
    t0 = datetime(2026, 11, 5, 0, 0)
    rs = readings(t0, 10, 10, quality="GOOD") + readings(t0, 10, 10, quality="ACCEPTABLE") \
        + readings(t0, 10, 10, quality="POOR")
    out = ss.summarize([trip("A", t0)], {"A": rs})
    row = out["trips"][0]
    assert row["gps"] == {"good": 10, "acceptable": 10, "poor": 10}
    assert row["reliable_gps_pct"] == pytest.approx(66.67)
    assert row["quality_status"] == "Weak GPS"


# ── Cluster support: distinct trips and visits, not GPS points ───────────────
def gp(tid, ts):
    return GPSPoint(log_id=f"{tid}{ts}", latitude=14.6, longitude=120.98, accuracy=5,
                    gps_quality_flag="GOOD", occupancy_count=5, timestamp=ts, trip_id=tid)


def test_cluster_support_counts_trips_and_visits():
    t0 = datetime(2026, 11, 5, 0, 0)
    pts = [gp("A", t0 + timedelta(seconds=3 * i)) for i in range(50)]        # one long dwell
    pts += [gp("A", t0 + timedelta(seconds=VISIT_GAP_S + 400))]                 # came back
    pts += [gp("B", t0 + timedelta(seconds=10))]
    s = cluster_support(pts)
    assert s["trip_ids"] == ["A", "B"]
    assert s["visit_count"] == 3
    assert s["trips_by_period"] == {"Morning Peak": 2}


# ── Endpoint ─────────────────────────────────────────────────────────────────
def _log(db, tid, i, ts, occ=10):
    db.add(GPSLog(log_id=f"{tid}-{i}", trip_id=tid, device_id="d", latitude=14.6, longitude=120.98,
                  accuracy=5.0, occupancy_count=occ, over_capacity_flag=False,
                  gps_quality_flag="GOOD", timestamp=ts))


def test_endpoint_filters_by_manila_day_and_direction():
    from app.routes.analytics_routes import get_service_summary
    fn = inspect.unwrap(get_service_summary)
    with sqlite_db() as (db, _):
        add_trip(db, "T1", status=TripStatusEnum.COMPLETED)                       # 2026-11-05 09:00 PHT
        add_trip(db, "T2", status=TripStatusEnum.COMPLETED, direction="RECTO-MALANDAY")
        t0 = datetime(2026, 11, 5, 1, 0)
        for tid in ("T1", "T2"):
            for i in range(25):
                _log(db, tid, i, t0 + timedelta(seconds=5 * i))
        db.commit()

        out = fn(request=None, date_from="2026-11-05", date_to="2026-11-05", direction="MALANDAY-RECTO", db=db)
        assert out["eligible_trip_ids"] == ["T1"]
        assert out["scope"]["service_days"] == ["2026-11-05"]
        assert out["available_days"] == [{"date": "2026-11-05", "trips": 2}]

        none = fn(request=None, date_from="2026-11-06", date_to="2026-11-06", direction="ALL", db=db)
        assert none["eligible_trip_ids"] == [] and none["totals"]["mean_load_factor_pct"] is None

        with pytest.raises(HTTPException):
            fn(request=None, date_from="2026-11-06", date_to="2026-11-05", direction="ALL", db=db)
