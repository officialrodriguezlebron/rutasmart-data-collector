"""Speed for the stop/moving gate is computed within each trip only.

Merged runs (/analytics/merged/run-all, merged/compare, stop-zone
publishing, ML tuning) pool several trips. Speed used to be differenced
between neighbours of the POOLED, time-sorted readings, so when trips
overlapped in time it was measured between two vehicles: parked vehicles at
different stops looked like they were moving and a real stop vanished.
velocities_by_reading() now sequences each trip on its own.
"""
from datetime import datetime, timedelta, timezone

import pytest

from app.analytics import algorithms as alg
from app.analytics.algorithms import (
    GPSPoint, compute_velocities, kalman_smooth, run_dbscan, run_wdbscan, speed_of,
    velocities_by_reading,
)


def parked(tid, lat, lon, t0, n=30, step=3, prefix=None):
    return [GPSPoint(f"{prefix or tid}{i}", lat, lon, 5, "GOOD", 10, t0 + timedelta(seconds=step * i), tid)
            for i in range(n)]


T0 = datetime(2026, 11, 5, 1, 0)
STOP_1 = (14.6600, 120.9840)
STOP_2 = (14.6420, 120.9835)      # about 2 km away


def test_each_trip_alone_finds_its_stop():
    for lat, lon in (STOP_1, STOP_2):
        out = run_dbscan(parked("A", lat, lon, T0), 26, 50, 5)
        assert [c.cluster_type for c in out["clusters"]] == ["TRUE_STOP"]


def test_trips_far_apart_in_time_both_keep_their_stops():
    data = parked("A", *STOP_1, T0) + parked("B", *STOP_2, T0 + timedelta(days=1))
    assert len(run_dbscan(data, 26, 50, 5)["clusters"]) == 2


def test_trips_overlapping_in_time_both_keep_their_stops():
    data = parked("A", *STOP_1, T0) + parked("B", *STOP_2, T0)
    out = run_dbscan(data, 26, 50, 5)
    assert len(out["clusters"]) == 2 and out["moving_excluded"] == 0
    assert all(c.cluster_type == "TRUE_STOP" and c.avg_velocity_ms == 0.0 for c in out["clusters"])


def test_overlap_fixed_for_publishing_parameters_and_wdbscan():
    data = parked("A", *STOP_1, T0, n=40) + parked("B", *STOP_2, T0, n=40)
    assert len(run_dbscan(data, 26, eps_m=30.0, min_samples=20)["clusters"]) == 2      # publish settings
    assert len(run_wdbscan(data, 26, 50, 5)["clusters"]) == 2                          # merged/compare


# ── single trip: unchanged ───────────────────────────────────────────────────
def test_single_trip_speeds_equal_the_previous_computation():
    pts = parked("A", *STOP_1, T0, n=5) + [
        GPSPoint("m1", 14.6605, 120.9840, 5, "GOOD", 10, T0 + timedelta(seconds=20), "A"),
        GPSPoint("m2", 14.6620, 120.9840, 5, "GOOD", 10, T0 + timedelta(seconds=23), "A"),
        GPSPoint("dup", 14.6630, 120.9840, 5, "GOOD", 10, T0 + timedelta(seconds=23), "A")]
    shuffled = pts[::-1]
    old = {p.log_id: v for p, v in zip(sorted(shuffled, key=lambda p: p.timestamp),
                                       compute_velocities(sorted(shuffled, key=lambda p: p.timestamp)))}
    new = velocities_by_reading(shuffled)
    assert {p.log_id: speed_of(new, p) for p in pts} == old


def _pooled_speeds(points):
    """The previous computation: one time-sorted list of ALL readings."""
    seq = sorted(points, key=lambda p: p.timestamp)
    return {(alg._trip_key(p), p.log_id): v for p, v in zip(seq, compute_velocities(seq))}


def test_single_trip_results_are_identical_to_the_pooled_computation(monkeypatch):
    """For ONE trip, per-trip and pooled speeds are the same sequence, so every
    single-trip result (per-trip endpoints, sensitivity, stop areas) is unchanged."""
    from tests._sqlite import sqlite_db
    from tests._real_fixture import load_real_trips
    from app.routes.analytics_routes import _fetch_points_bulk
    with sqlite_db() as (db, _):
        ids = load_real_trips(db)
        pts = _fetch_points_bulk(ids, db)

    def run(points, **kw):
        r = run_dbscan(points, 26, 50, 5, **kw)
        return ([(c.cluster_id, c.point_count, c.centroid_lat, c.centroid_lon, c.avg_velocity_ms, c.cluster_type)
                 for c in r["clusters"]], r["moving_excluded"], r["dbscan_input"])
    new = {t: (run(pts[t]), run(pts[t], apply_kalman=True)) for t in ids}
    monkeypatch.setattr(alg, "velocities_by_reading", _pooled_speeds)
    old = {t: (run(pts[t]), run(pts[t], apply_kalman=True)) for t in ids}
    assert new == old


# ── identity edge cases ─────────────────────────────────────────────────────
def test_equal_timestamps_across_vehicles_are_never_compared():
    a = parked("A", *STOP_1, T0)
    b = parked("B", *STOP_2, T0)                       # identical timestamps, 2 km apart
    vel = velocities_by_reading(b + a)                 # any input order
    assert max(speed_of(vel, p) for p in a + b) == 0.0


def test_shared_log_ids_in_different_trips_stay_separate():
    a = parked("A", *STOP_1, T0, prefix="L")
    b = parked("B", *STOP_2, T0, prefix="L")           # same log ids as trip A
    vel = velocities_by_reading(a + b)
    assert max(speed_of(vel, p) for p in a + b) == 0.0


def test_missing_timestamp_is_not_sequenced_with_another_vehicle():
    a = parked("A", *STOP_1, T0, n=10)
    a[5] = GPSPoint("A5", 14.70, 121.00, 5, "GOOD", 10, None, "A")     # no time, far away
    b = parked("B", *STOP_2, T0, n=10)
    vel = velocities_by_reading(a + b)
    assert speed_of(vel, a[5]) == 0.0
    assert max(speed_of(vel, p) for p in a + b) == 0.0                 # neighbours not distorted


def test_missing_trip_id_is_its_own_sequence():
    a = parked("A", *STOP_1, T0, n=5)
    loose = [GPSPoint(f"x{i}", STOP_2[0], STOP_2[1], 5, "GOOD", 10, T0 + timedelta(seconds=3 * i), None)
             for i in range(5)]
    vel = velocities_by_reading(a + loose)
    assert max(speed_of(vel, p) for p in a + loose) == 0.0


def test_aware_and_naive_timestamps_are_ordered_as_utc():
    pts = [GPSPoint("a", 14.66, 120.984, 5, "GOOD", 10, datetime(2026, 11, 5, 1, 0, 6), "A"),
           GPSPoint("b", 14.66, 120.984, 5, "GOOD", 10,
                    datetime(2026, 11, 5, 9, 0, 0, tzinfo=timezone(timedelta(hours=8))), "A"),   # 01:00:00 UTC
           GPSPoint("c", 14.6603, 120.984, 5, "GOOD", 10, datetime(2026, 11, 5, 1, 0, 3), "A")]
    vel = velocities_by_reading(pts)
    assert speed_of(vel, pts[1]) == 0.0                                   # first in UTC order
    assert speed_of(vel, pts[2]) == pytest.approx(alg.haversine_distance(14.66, 120.984, 14.6603, 120.984) / 3)


# ── Kalman smoothing does not carry a vehicle's motion into another trip ─────
def test_kalman_smoothing_runs_per_trip_and_keeps_input_order():
    a = parked("A", *STOP_1, T0, n=20)
    b = parked("B", *STOP_2, T0, n=20)
    merged = kalman_smooth(a + b)
    assert [p.log_id for p in merged] == [p.log_id for p in a + b]
    alone_b = kalman_smooth(b)
    assert [(p.latitude, p.longitude) for p in merged[20:]] == [(p.latitude, p.longitude) for p in alone_b]
    assert kalman_smooth(a) == kalman_smooth(a) and len(kalman_smooth(a)) == 20
