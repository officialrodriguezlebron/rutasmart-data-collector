"""Kalman smoothing (merged/compare Kalman variant, /{trip_id}/dbscan-kalman).

Regression for the off-corridor result: the process-noise matrix was rank 1
(one shared G for north and east), so the filter could only accelerate
equally north and east; on this north-south route smoothed positions drifted
hundreds of metres to kilometres sideways. Plus actual elapsed time, track
restarts on long gaps and impossible jumps, and per-trip state."""
import math
from datetime import datetime, timedelta

import pytest

from app.analytics import algorithms as alg
from app.analytics.algorithms import GPSPoint, kalman_smooth, run_dbscan
from app.analytics.corridor import haversine_m

T0 = datetime(2026, 11, 5, 1, 0)
M_PER_DEG = 111_320.0


def pt(i, lat, lon, ts, q="GOOD", acc=8.0, tid="A"):
    return GPSPoint(f"{tid}{i}", lat, lon, acc, q, 10, ts, tid)


def north_track(n=200, speed=8.0, step=3.0, lat0=14.60, lon0=120.98, tid="A", t0=T0):
    """Due north at constant speed, then parked for n//2 readings."""
    out, lat = [], lat0
    for i in range(n):
        if i < n // 2:
            lat = lat0 + (speed * step * i) / M_PER_DEG
        out.append(pt(i, lat, lon0, t0 + timedelta(seconds=step * i), tid=tid))
    return out


# ── the cause: no sideways drift on a north-south track ──────────────────────
def test_north_south_motion_does_not_push_positions_east_or_west():
    raw = north_track()
    sm = kalman_smooth(raw)
    lon_m = M_PER_DEG * math.cos(math.radians(14.65))
    assert max(abs(s.longitude - r.longitude) * lon_m for s, r in zip(sm, raw)) < 0.5
    # and it follows the track: at most a short lag behind a sudden stop
    assert max(haversine_m(s.latitude, s.longitude, r.latitude, r.longitude) for s, r in zip(sm, raw)) < 60


# ── real-coordinate fixture: smoothed points stay on the corridor ────────────
@pytest.fixture(scope="module")
def fixture_trips():
    from tests._sqlite import sqlite_db
    from tests._real_fixture import load_real_trips
    from app.routes.analytics_routes import _fetch_points_bulk
    from app.models.trip import Trip
    with sqlite_db() as (db, _):
        ids = load_real_trips(db)
        dirs = {t.trip_id: t.direction for t in db.query(Trip).all()}
        return ids, dirs, _fetch_points_bulk(ids, db)


def test_fixture_smoothing_does_not_leave_the_corridor(fixture_trips):
    from app.analytics import route_display as rd
    ids, dirs, pts = fixture_trips
    for t in ids:
        route = rd.ROUTES[dirs[t]]
        raw, sm = pts[t], kalman_smooth(pts[t])
        raw_off = sum(route.locate(p.latitude, p.longitude)[0] > 100 for p in raw)
        sm_off = sum(route.locate(p.latitude, p.longitude)[0] > 100 for p in sm)
        disp = sorted(haversine_m(a.latitude, a.longitude, b.latitude, b.longitude) for a, b in zip(raw, sm))
        assert sm_off <= raw_off, (t, raw_off, sm_off)           # was ~60% of readings
        assert disp[len(disp) // 2] < 10 and disp[-1] < 250, (t, disp[len(disp) // 2], disp[-1])


def test_merged_kalman_clusters_lie_on_the_corridor(fixture_trips):
    from app.analytics import route_display as rd
    ids, dirs, pts = fixture_trips
    for d in ("MALANDAY-RECTO", "RECTO-MALANDAY"):
        merged = [p for t in ids if dirs[t] == d for p in pts[t]]
        out = run_dbscan(merged, 26, 50, 5, apply_kalman=True)
        offs = [rd.ROUTES[d].locate(c.centroid_lat, c.centroid_lon)[0] for c in out["clusters"]]
        assert offs and max(offs) < 100, (d, max(offs))          # was clusters at lon 121.02-121.03


# ── time handling ───────────────────────────────────────────────────────────
def test_uses_actual_elapsed_time_for_irregular_intervals():
    gaps = [1, 3, 10, 2, 5, 1, 7, 3] * 12
    speed, t, lat = 9.0, T0, 14.60
    raw = []
    for i, g in enumerate([0] + gaps):
        t += timedelta(seconds=g); lat += speed * g / M_PER_DEG
        raw.append(pt(i, lat, 120.98, t, acc=15.0))
    sm = kalman_smooth(raw)
    err = [haversine_m(a.latitude, a.longitude, b.latitude, b.longitude) for a, b in zip(raw, sm)]
    assert max(err[20:]) < 5          # converged: tracks a steady vehicle whatever the spacing


def test_long_gap_restarts_the_track_at_the_new_reading():
    a = north_track(40)
    later = [pt(100 + i, 14.70, 120.97, a[-1].timestamp + timedelta(seconds=KG + 3 * i))
             for i, KG in enumerate([alg.KALMAN_MAX_GAP_S + 1] * 10)]
    sm = kalman_smooth(a + later)
    first = sm[len(a)]
    assert (first.latitude, first.longitude) == (later[0].latitude, later[0].longitude)
    assert max(haversine_m(s.latitude, s.longitude, r.latitude, r.longitude) for s, r in zip(sm[len(a):], later)) < 1


def test_impossible_jump_restarts_instead_of_overshooting():
    """The fixture trace restarts 13 km away at the other terminal within 3 s."""
    here = [pt(i, 14.60350, 120.98406, T0 + timedelta(seconds=3 * i)) for i in range(30)]
    there = [pt(30 + i, 14.71902, 120.95751, T0 + timedelta(seconds=90 + 3 * i)) for i in range(30)]
    sm = kalman_smooth(here + there)
    assert max(haversine_m(s.latitude, s.longitude, r.latitude, r.longitude)
               for s, r in zip(sm, here + there)) < 1          # was up to ~7 km


def test_poor_outlier_jump_is_kept_raw_and_does_not_move_the_track():
    base = [pt(i, 14.60350, 120.98406, T0 + timedelta(seconds=3 * i)) for i in range(20)]
    outlier = pt(99, 14.75, 121.03, T0 + timedelta(seconds=60), q="POOR", acc=200.0)
    after = [pt(20 + i, 14.60350, 120.98406, T0 + timedelta(seconds=63 + 3 * i)) for i in range(10)]
    sm = kalman_smooth(base + [outlier] + after)
    assert (sm[20].latitude, sm[20].longitude) == (outlier.latitude, outlier.longitude)
    assert max(haversine_m(s.latitude, s.longitude, 14.60350, 120.98406) for s in sm[21:]) < 1


def test_missing_and_duplicate_timestamps():
    raw = north_track(40)
    raw[10] = pt(10, 14.9, 121.2, None)                         # no time, wildly off
    raw[20] = pt(20, raw[19].latitude, raw[19].longitude, raw[19].timestamp)   # duplicate time
    sm = kalman_smooth(raw)
    assert (sm[10].latitude, sm[10].longitude) == (14.9, 121.2)  # passed through, not smoothed
    ok = [i for i in range(40) if i != 10]
    assert max(haversine_m(sm[i].latitude, sm[i].longitude, raw[i].latitude, raw[i].longitude) for i in ok) < 30


# ── trips stay separate ─────────────────────────────────────────────────────
def test_overlapping_trips_are_smoothed_independently():
    a = north_track(60, tid="A")
    b = north_track(60, tid="B", lat0=14.68, lon0=120.96)        # same times, 9 km away
    merged = kalman_smooth(a + b)
    assert [(p.latitude, p.longitude) for p in merged] == \
        [(p.latitude, p.longitude) for p in kalman_smooth(a) + kalman_smooth(b)]
