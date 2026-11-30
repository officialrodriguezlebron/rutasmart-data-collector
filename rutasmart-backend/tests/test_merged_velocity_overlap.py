"""KNOWN ISSUE (not fixed; needs its own method review): run_dbscan computes
the velocity gate over ALL merged points sorted by timestamp, so when trips
overlap in time a "speed" is taken between readings of DIFFERENT trips.
Vehicles parked at different stops then look like they are moving, and a
real stop can vanish. This affects /analytics/merged/run-all, merged/compare
and stop-zone publishing (all merged runs); the inspector's /stop-areas runs
DBSCAN per trip and is not affected.

Proposed correction (for review, not applied): compute velocities per trip
(group clean points by trip_id, sort each trip by timestamp, run
compute_velocities within each trip), keyed by log_id as now. Single-trip
results are unchanged by construction; merged results change, so published
zones and thesis figures would need to be re-run and compared.

The xfail below is strict: once the correction lands it will XPASS and fail,
prompting removal of the marker.
"""
from datetime import datetime, timedelta

import pytest

from app.analytics.algorithms import GPSPoint, run_dbscan


def parked(tid, lat, lon, t0, n=30):
    return [GPSPoint(f"{tid}{i}", lat, lon, 5, "GOOD", 10, t0 + timedelta(seconds=3 * i), tid)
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


@pytest.mark.xfail(strict=True, reason="known issue: velocity gate mixes trips that overlap in time")
def test_trips_overlapping_in_time_both_keep_their_stops():
    data = parked("A", *STOP_1, T0) + parked("B", *STOP_2, T0)
    out = run_dbscan(data, 26, 50, 5)
    assert len(out["clusters"]) == 2 and out["moving_excluded"] == 0
