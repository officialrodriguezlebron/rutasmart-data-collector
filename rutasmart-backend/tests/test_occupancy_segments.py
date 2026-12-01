"""Historical recorded occupancy per route segment (app/analytics/occupancy_segments.py).

Seats per trip and the >= 100% threshold, direction-specific projection and
swapped coordinates, parked-vehicle oversampling, irregular timestamps and
GPS quality, multiple trips vs repeated points, empty and low-support
segments, Manila day / window boundaries, no 150-trip truncation, cache
invalidation, and no simulated or live data.
"""
import inspect
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.analytics import occupancy_segments as occ
from app.models.gps_log import GPSLog
from app.models.trip import Trip, TripStatusEnum
from tests._sqlite import sqlite_db

MR, RM = "MALANDAY-RECTO", "RECTO-MALANDAY"
SEG = occ.SEGMENT_M
T0 = datetime(2026, 11, 5, 9, 0)          # 17:00 Manila (Afternoon Peak), service day 2026-11-05


def pt(direction, ch, ts, occupancy, quality="GOOD", swap=False, gps_ts=None):
    lat, lon = occ.point_at(direction, ch)
    if swap:
        lat, lon = lon, lat
    return SimpleNamespace(latitude=lat, longitude=lon, gps_quality_flag=quality, occupancy_count=occupancy,
                           timestamp=ts, gps_timestamp=gps_ts)


def run(direction, chs, occupancy, start=T0, step=3, **kw):
    """Readings at chainages `chs`, `step` s apart."""
    return [pt(direction, ch, start + timedelta(seconds=step * i), occupancy, **kw) for i, ch in enumerate(chs)]


def trip(tid, jeep="J1", start=T0):
    return SimpleNamespace(trip_id=tid, jeep_code=jeep, start_time=start)


def seg_of(out, i):
    return out["segments"][i]


# ── seats and threshold ─────────────────────────────────────────────────────
def test_each_trip_uses_its_own_seats_and_100_percent_means_at_or_above():
    chs = [SEG * 2 + 10 + k for k in range(0, 60, 5)]            # inside segment 2
    at_20 = occ.trip_load(run(MR, chs, 20), 20, MR)               # 20 aboard / 20 seats: AT capacity
    under_26 = occ.trip_load(run(MR, chs, 20), 26, MR)            # 20 / 26: under
    over_20 = occ.trip_load(run(MR, chs, 24), 20, MR)             # 24 / 20: above
    out = occ.aggregate([(trip("A"), at_20), (trip("B"), under_26), (trip("C"), over_20)], MR)
    s = seg_of(out, 2)
    assert s["trips_supported"] == 3
    assert s["at_capacity_pct"] == pytest.approx(200 / 3, abs=0.1)    # A and C at or above, B not
    assert s["above_capacity_pct"] == pytest.approx(100 / 3, abs=0.1)  # only C above
    assert s["trips_mostly_at_capacity"] == 2
    assert s["typical_load_pct"] == pytest.approx(100.0)              # median of 100, 76.9, 120
    assert occ.trip_load(run(MR, chs, 5), 0, MR).rows == ()           # no seats recorded: no load factor


# ── geometry ────────────────────────────────────────────────────────────────
def test_projection_is_per_direction_and_swapped_coordinates_are_rejected():
    ch, off = occ.project(MR, *zip(occ.point_at(MR, 3000.0)))
    assert ch[0] == pytest.approx(3000.0, abs=0.5) and off[0] < 0.5
    # Each direction is projected onto its own line: the return line's chainage runs the other way.
    lat, lon = occ.point_at(RM, 1000.0)
    assert occ.project(RM, [lat], [lon])[0][0] == pytest.approx(1000.0, abs=0.5)
    assert occ.project(MR, [lat], [lon])[0][0] > 10000            # near the Recto end of the outbound line
    swapped = occ.trip_load(run(MR, [SEG * 3 + k for k in range(0, 60, 5)], 30, swap=True), 20, MR)
    assert swapped.rows == () and swapped.outside == 12 and swapped.used == 0
    on_line = occ.trip_load([pt(MR, 4000, T0 + timedelta(seconds=3 * i), 30) for i in range(5)], 20, MR)
    # shift every reading 200 m east: off the line, not used
    shifted = [SimpleNamespace(**{**vars(p), "longitude": p.longitude + 0.0019}) for p in
               run(MR, [4000 + k for k in range(0, 50, 5)], 30)]
    off_route = occ.trip_load(shifted, 20, MR)
    assert off_route.rows == () and off_route.off_route == 10
    assert on_line.used == 5


def test_segments_cover_each_directions_own_line():
    for d in (MR, RM):
        n = occ.segment_count(d)
        assert n == -(-int(occ.line_for(d).length) // int(SEG)) or n * SEG >= occ.line_for(d).length
        path = occ.segment_path(d, n - 1)
        assert path[-1] == [round(v, 6) for v in occ.point_at(d, occ.line_for(d).length)]


# ── exposure and oversampling ───────────────────────────────────────────────
def test_a_parked_jeep_counts_once_not_by_its_ten_minutes():
    seg_chs = lambda n: [SEG * 5 + 20 + (k % 50) for k in range(n)]
    parked = occ.trip_load(run(MR, seg_chs(200), 30), 20, MR)        # 10 min parked at 150%
    passing = [occ.trip_load(run(MR, seg_chs(10), 10), 20, MR) for _ in range(2)]   # 30 s at 50%
    out = occ.aggregate([(trip("P"), parked), (trip("Q", "J2"), passing[0]), (trip("R", "J3"), passing[1])], MR)
    s = seg_of(out, 5)
    pooled = 597 / (597 + 27 + 27) * 100                              # what time pooling would claim
    assert s["at_capacity_pct"] == pytest.approx(100 / 3, abs=0.1) != pytest.approx(pooled, abs=1)
    assert s["trips_mostly_at_capacity"] == 1 and s["vehicles"] == 3


def test_irregular_timestamps_long_gaps_and_poor_quality():
    chs = [SEG * 7 + 10 + 4 * k for k in range(8)]
    pts = run(MR, chs, 25)
    # irregular: 2 s, 7 s, a 5-minute gap, then 3 s steps
    times = [0, 2, 9, 309, 312, 315, 318, 321]
    for p, t in zip(pts, times):
        p.timestamp = T0 + timedelta(seconds=t)
    pts[1].gps_quality_flag = "POOR"
    load = occ.trip_load(pts, 20, MR)
    (row,) = load.rows
    seg, win, obs, at, above, lsec, n = row
    # intervals: 0->2 (2 s, valid), 2->9 (POOR start: excluded), 9->309 (gap: excluded),
    # 309->...->321 (four 3 s intervals); the last reading starts no interval.
    assert (seg, win) == (7, "Afternoon Peak")
    assert obs == pytest.approx(2 + 12) and at == obs and n == 5
    assert load.poor == 1 and load.gap_s == pytest.approx(300)


def test_device_gps_time_is_used_when_recorded():
    pts = run(MR, [SEG * 8 + 10 + 5 * k for k in range(10)], 25)
    for i, p in enumerate(pts):                     # a flush: server times all identical
        p.timestamp = T0 + timedelta(seconds=600)
        p.gps_timestamp = T0 + timedelta(seconds=4 * i)
    (row,) = occ.trip_load(pts, 20, MR).rows
    assert row[2] == pytest.approx(36)              # nine 4 s intervals of device time


# ── support ─────────────────────────────────────────────────────────────────
def test_many_points_from_one_trip_are_not_many_trips():
    chs = [SEG * 9 + 10 + (k % 200) for k in range(2000)]
    one = occ.trip_load(run(MR, chs, 30), 20, MR)
    out = occ.aggregate([(trip("A"), one)], MR)
    s = seg_of(out, 9)
    assert s["trips_supported"] == 1 and s["support"] == "low"
    assert occ.ranked(out["segments"]) == []                          # never ranked as a finding
    three = occ.aggregate([(trip(t), one) for t in "ABC"], MR)
    assert seg_of(three, 9)["support"] == "ok" and occ.ranked(three["segments"]) == [9]


def test_empty_segments_say_no_observations_and_brief_passes_do_not_count():
    brief = occ.trip_load(run(MR, [SEG * 4 + 1, SEG * 4 + 2], 30), 20, MR)        # one 3 s interval
    full = occ.trip_load(run(MR, [SEG * 4 + 5 * k for k in range(12)], 30), 20, MR)
    out = occ.aggregate([(trip("A"), brief), (trip("B"), full)], MR)
    s = seg_of(out, 4)
    assert (s["trips_observed"], s["trips_supported"], s["trips_too_brief"]) == (2, 1, 1)
    empty = seg_of(out, 30)
    assert empty["support"] == "none" and empty["at_capacity_pct"] is None and empty["typical_load_pct"] is None


# ── database scope: Manila days and windows, eligibility, no truncation, cache ─
def add_trip(db, tid, start, direction=MR, cap=20, occ_count=24, status=TripStatusEnum.COMPLETED, jeep="J1",
             chs=None, step=3):
    db.add(Trip(trip_id=tid, route_id="MR-001", direction=direction, recorder_id="RS-T", jeep_code=jeep,
                official_capacity=cap, starting_occupancy=0, status=status, start_time=start, created_at=start))
    for i, ch in enumerate(chs if chs is not None else range(1000, 1000 + 25 * 10, 10)):
        lat, lon = occ.point_at(direction, ch)
        db.add(GPSLog(log_id=f"{tid}-{i}", trip_id=tid, device_id="d", latitude=lat, longitude=lon, accuracy=8.0,
                      occupancy_count=occ_count, over_capacity_flag=occ_count > cap, gps_quality_flag="GOOD",
                      timestamp=start + timedelta(seconds=step * i)))


def endpoint():
    from app.routes.analytics_routes import get_occupancy_segments
    return inspect.unwrap(get_occupancy_segments)


def call(db, **kw):
    args = dict(request=None, date_from="2026-11-05", date_to="2026-11-05", direction=MR, window="ALL",
                all_days=False, db=db)
    args.update(kw)
    return endpoint()(**args)


def test_manila_service_day_and_time_window_boundaries():
    occ.clear_cache()
    with sqlite_db() as (db, _):
        add_trip(db, "MORN", datetime(2026, 11, 4, 22, 59))     # 06:59 Manila on 11-05: Morning Peak
        add_trip(db, "EARLY", datetime(2026, 11, 4, 21, 0))     # 05:00 Manila on 11-05: Off-Peak
        add_trip(db, "PREV", datetime(2026, 11, 4, 15, 59))     # 23:59 Manila on 11-04: another day
        db.commit()
        out = call(db)
        assert out["coverage"]["eligible_trips"] == 2           # PREV belongs to 2026-11-04
        s = next(x for x in out["segments"] if x["trips_supported"])
        assert s["trips_by_window"]["Morning Peak"] == 1 and s["trips_by_window"]["Off-Peak"] == 1
        morning = call(db, window="MORNING")
        assert max(x["trips_supported"] for x in morning["segments"]) == 1
        assert morning["scope"]["window_name"] == "Morning Peak"


def test_only_completed_eligible_trips_no_live_or_simulated_data():
    occ.clear_cache()
    with sqlite_db() as (db, _):
        add_trip(db, "DONE", T0)
        add_trip(db, "LIVE", T0, status=TripStatusEnum.ACTIVE)          # still recording
        add_trip(db, "STUB", T0, chs=range(1000, 1100, 10))             # 10 readings < 20: excluded
        db.commit()
        out = call(db)
        assert out["coverage"]["eligible_trips"] == 1
    src = open(occ.__file__, encoding="utf-8").read()
    assert "demo" not in src.lower() and "simulat" not in src.lower()


def test_every_eligible_trip_is_used_beyond_150_and_a_huge_scope_is_refused(monkeypatch):
    occ.clear_cache()
    with sqlite_db() as (db, _):
        for i in range(160):
            add_trip(db, f"T{i:03d}", T0 + timedelta(minutes=i % 50), jeep=f"J{i % 9}",
                     chs=range(1000, 1000 + 21 * 10, 10))
        db.commit()
        out = call(db)
        assert out["coverage"]["eligible_trips"] == out["coverage"]["trips_included"] == 160
        assert max(x["trips_supported"] for x in out["segments"]) == 160
        assert max(x["vehicles"] for x in out["segments"]) == 9
        monkeypatch.setattr(occ, "MAX_TRIPS", 100)
        with pytest.raises(HTTPException) as e:
            call(db)
        assert e.value.status_code == 413 and e.value.detail["eligible_trips"] == 160


def test_cache_is_invalidated_when_a_trips_readings_change():
    from app.routes.analytics_routes import _occupancy_version
    occ.clear_cache()
    with sqlite_db() as (db, _):
        add_trip(db, "A", T0, occ_count=10)
        add_trip(db, "B", T0, occ_count=10, jeep="J2")
        add_trip(db, "C", T0, occ_count=10, jeep="J3")
        db.commit()
        v1 = _occupancy_version(db, "2026-11-05", "2026-11-05", MR, "ALL")
        before = call(db)
        assert max(x["at_capacity_pct"] or 0 for x in before["segments"]) == 0
        # an imported reading changes the trip's version, so both caches recompute
        for k in range(25):
            lat, lon = occ.point_at(MR, 2000 + 5 * k)
            db.add(GPSLog(log_id=f"A-new-{k}", trip_id="A", device_id="d", latitude=lat, longitude=lon,
                          accuracy=8.0, occupancy_count=40, over_capacity_flag=True, gps_quality_flag="GOOD",
                          timestamp=T0 + timedelta(seconds=100 + 3 * k)))
        db.commit()
        v2 = _occupancy_version(db, "2026-11-05", "2026-11-05", MR, "ALL")
        assert v1 != v2
        after = call(db)
        assert after != before
        s = next(x for x in after["segments"] if x["start_m"] <= 2000 < x["end_m"])
        assert s["trips_supported"] == 1 and s["at_capacity_pct"] == 100.0 and s["support"] == "low"
