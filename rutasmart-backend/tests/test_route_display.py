"""Route-constrained DISPLAY geometry and trip-aware demand (app/analytics/route_display.py).

Analytical geometry (GPS logs, DBSCAN centroids) is never changed; display
geometry is returned beside it. Pinned here: continuity (no jumps, no
reversing, spikes skipped, gaps broken, off-route never snapped), direction,
sampling-frequency independence of the demand segments, hotspot display
positions, and the QA bounds on how far the display moves readings.
"""
import copy
import inspect
import math
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.analytics import route_display as rd
from app.analytics.corridor import EARTH_RADIUS_M as R, haversine_m

MR, RM = "MALANDAY-RECTO", "RECTO-MALANDAY"
T0 = datetime(2026, 10, 1, 6, 0, 0)


def pt(lat, lon, i, occ=10, q="GOOD", step=3):
    return SimpleNamespace(latitude=lat, longitude=lon, timestamp=T0 + timedelta(seconds=step * i),
                           occupancy_count=occ, gps_quality_flag=q)


def along(direction, start_m, end_m, every_m=8.0, lateral_m=0.0, occ=10, step=3):
    """Readings along the route every `every_m`, offset sideways by `lateral_m`."""
    r = rd.ROUTES[direction]
    out, ch, i = [], start_m, 0
    while ch <= end_m:
        lat, lon = r.point_at(ch)
        out.append(pt(lat + math.degrees(lateral_m / R), lon, i, occ, step=step))
        ch += every_m; i += 1
    return out


def on_route_m(direction, lat, lon):
    return rd.ROUTES[direction].locate(lat, lon)[0]


# ── display path ─────────────────────────────────────────────────────────────

def test_raw_readings_are_never_modified():
    pts = along(MR, 1000, 1500, lateral_m=12)
    before = copy.deepcopy([vars(p) for p in pts])
    ms = rd.match_track(pts, MR)
    assert [vars(p) for p in pts] == before
    assert all((m.raw_lat, m.raw_lon) == (p.latitude, p.longitude) for m, p in zip(ms, pts))
    assert all(m.display_lat != m.raw_lat for m in ms)              # display is a separate value


def test_display_lies_on_the_direction_route_and_follows_its_shape():
    ms = rd.match_track(along(MR, 2000, 3500, lateral_m=10), MR)
    pieces = rd.display_pieces(ms, MR)
    assert len(pieces) == 1
    assert all(on_route_m(MR, a, b) < 0.5 for a, b in pieces[0])    # every vertex on the route
    inner = [c for c in rd.ROUTES[MR].cum if 2000 < c < 3500]
    assert len(pieces[0]) >= len(inner) + 2                         # route vertices kept: no chords


def test_each_direction_uses_its_own_route():
    ms = rd.match_track(along(RM, 4000, 4600), RM)
    assert all(m.chainage is not None for m in ms)
    assert all(on_route_m(RM, m.display_lat, m.display_lon) < 0.5 for m in ms)


def test_display_never_runs_backwards_and_holds_small_jitter():
    pts = along(MR, 5000, 5300, every_m=10)
    pts[10] = pt(*rd.ROUTES[MR].point_at(5100 - 25), 10)            # 25 m behind: jitter
    pts[10].timestamp = T0 + timedelta(seconds=30)
    ms = rd.match_track(pts, MR)
    chs = [m.chainage for m in ms if m.chainage is not None]
    assert chs == sorted(chs)


def test_a_spike_ahead_is_skipped_without_dragging_the_path():
    pts = along(MR, 6000, 6300, every_m=10)                          # 3 s per 10 m
    spike = rd.ROUTES[MR].point_at(6100 + 400)                      # 400 m ahead in 3 s
    pts[10] = pt(*spike, 10)
    ms = rd.match_track(pts, MR)
    assert ms[10].chainage is None                                   # not drawn
    assert ms[11].chainage is not None and ms[11].chainage < 6200    # next reading not held behind it
    pieces = rd.display_pieces(ms, MR)
    assert len(pieces) == 1                                          # isolated spike: no break
    r = rd.ROUTES[MR]
    assert r.locate(*pieces[0][0])[1] == pytest.approx(6000, abs=1)   # the whole trip is still drawn
    assert r.locate(*pieces[0][-1])[1] == pytest.approx(6300, abs=1)


def test_off_route_readings_are_never_snapped_and_a_run_breaks_the_path():
    pts = along(MR, 7000, 7400, every_m=10)
    for i in range(15, 22):                                          # 7 readings 120 m off the route
        lat, lon = rd.ROUTES[MR].point_at(7000 + 10 * i)
        pts[i] = pt(lat + math.degrees(120 / R), lon, i)
    ms = rd.match_track(pts, MR)
    assert all(ms[i].chainage is None and ms[i].display_lat is None for i in range(15, 22))
    pieces = rd.display_pieces(ms, MR)
    assert len(pieces) == 2
    r = rd.ROUTES[MR]
    assert r.locate(*pieces[0][-1])[1] < 7150 < r.locate(*pieces[1][0])[1]    # the off-route stretch is a gap


def test_a_gps_gap_is_not_bridged_with_an_invented_line():
    a = along(MR, 8000, 8200)
    b = along(MR, 9000, 9200)
    for p in b:
        p.timestamp += timedelta(minutes=10)                         # gap in time and space
    ms = rd.match_track(a + b, MR)
    pieces = rd.display_pieces(ms, MR)
    assert len(pieces) == 2
    assert on_route_m(MR, *pieces[0][-1]) < 0.5 and on_route_m(MR, *pieces[1][0]) < 0.5


def test_far_part_of_the_route_is_not_a_candidate_for_the_next_reading():
    """A reading next to a DIFFERENT part of the route (e.g. where the route
    passes near itself) is not accepted as progress from the previous one."""
    pts = along(MR, 3000, 3100, every_m=10)
    far = rd.ROUTES[MR].point_at(12000)
    pts.append(pt(*far, len(pts)))
    ms = rd.match_track(pts, MR)
    assert ms[-1].chainage is None


# ── trip-aware demand segments ───────────────────────────────────────────────

def _segments(trips):
    tracks = {tid: (p, rd.match_track(p, MR)) for tid, p in trips.items()}
    return {s["start_m"]: s for s in rd.demand_segments(tracks, MR)}


def test_demand_does_not_depend_on_sampling_frequency():
    sparse = along(MR, 1000, 1500, every_m=25, occ=20)
    dense = along(MR, 1000, 1500, every_m=2.5, occ=20, step=1)       # 10x the readings
    a, b = _segments({"t": sparse}), _segments({"t": dense})
    assert set(a) == set(b)
    assert all(a[k]["mean_occupancy"] == b[k]["mean_occupancy"] == 20 for k in a)
    assert sum(x["readings"] for x in b.values()) > 5 * sum(x["readings"] for x in a.values())  # readings differ, demand does not


def test_one_trip_cannot_dominate_by_logging_more_readings():
    quiet = along(MR, 2000, 2400, every_m=25, occ=30)                  # few readings, full jeep
    chatty = along(MR, 2000, 2400, every_m=1, occ=2, step=1)          # 25x the readings, nearly empty
    segs = _segments({"quiet": quiet, "chatty": chatty})
    for s in segs.values():
        assert s["trips"] == 2
        assert s["mean_occupancy"] == pytest.approx(16.0)             # (30 + 2) / 2, one vote per trip


def test_demand_segments_are_deterministic_and_on_the_route():
    trips = {"a": along(MR, 0, 900, occ=12), "b": along(MR, 300, 1200, occ=24)}
    assert rd.demand_segments({k: (p, rd.match_track(p, MR)) for k, p in trips.items()}, MR) == \
           rd.demand_segments({k: (p, rd.match_track(p, MR)) for k, p in trips.items()}, MR)
    for s in _segments(trips).values():
        assert on_route_m(MR, s["lat"], s["lon"]) < 0.5
    segs = _segments(trips)
    assert segs[500.0]["trips"] == 2 and segs[0.0]["trips"] == 1


def test_poor_readings_do_not_count_as_demand():
    pts = along(MR, 1000, 1200, occ=10)
    for p in pts:
        p.gps_quality_flag = "POOR"
    assert _segments({"t": pts}) == {}


# ── hotspot and stop display positions ───────────────────────────────────────

def test_display_position_needs_a_direction_and_a_nearby_route():
    lat, lon = rd.ROUTES[MR].point_at(4000)
    near = (lat + math.degrees(20 / R), lon)
    far = (lat + math.degrees(200 / R), lon)
    d = rd.display_position(*near, MR, rd.HOTSPOT_SNAP_M)
    assert 10 <= d[2] <= 20.5 and on_route_m(MR, d[0], d[1]) < 0.5   # perpendicular distance, <= the 20 m shift
    assert rd.display_position(*far, MR, rd.HOTSPOT_SNAP_M)[:2] == (None, None)
    assert rd.display_position(*near, None, rd.HOTSPOT_SNAP_M) is None   # mixed direction


@pytest.fixture(scope="module")
def real():
    from app.models.trip import Trip
    from tests._real_fixture import load_real_trips
    from tests._sqlite import sqlite_db
    with sqlite_db() as (db, _):
        ids = load_real_trips(db, max_points_per_trip=1500)
        by_dir = {d: [t.trip_id for t in db.query(Trip).filter(Trip.trip_id.in_(ids), Trip.direction == d)]
                  for d in (MR, RM)}
        yield db, by_dir


@pytest.mark.parametrize("direction", [MR, RM])
def test_hotspot_centroids_unchanged_display_on_route_names_unchanged(real, direction):
    from collections import Counter
    from app.analytics import canonical_stop_match as csm
    from app.analytics.algorithms import run_dbscan
    from app.models.trip import Trip
    from app.routes.analytics_routes import _fetch_points_bulk, run_merged_analytics
    db, by_dir = real
    res = inspect.unwrap(run_merged_analytics)(request=None, trip_ids=",".join(by_dir[direction]),
                                               eps_m=50.0, min_samples=5, db=db)
    pts = [p for t in by_dir[direction] for p in _fetch_points_bulk([t], db)[t]]
    cap = Counter(t.official_capacity or 26 for t in db.query(Trip).filter(
        Trip.trip_id.in_(by_dir[direction]))).most_common(1)[0][0]
    raw = run_dbscan(pts, cap, 50.0, 5)["clusters"]
    out = res["dbscan"]["clusters"]
    assert [(c["cluster_id"], c["centroid_lat"], c["centroid_lon"], c["point_count"]) for c in out] == \
           [(c.cluster_id, c.centroid_lat, c.centroid_lon, c.point_count) for c in raw]
    names = csm.name_hotspots([(c.centroid_lat, c.centroid_lon) for c in raw], direction, csm.CANDIDATES)
    assert [c["canonical_stop_match"]["display_name"] for c in out] == [m.display_name for m in names]
    for c in out:
        if c["display_latitude"] is not None:
            assert c["route_offset_m"] <= rd.HOTSPOT_SNAP_M
            assert on_route_m(direction, c["display_latitude"], c["display_longitude"]) < 0.5
            moved = haversine_m(c["centroid_lat"], c["centroid_lon"], c["display_latitude"], c["display_longitude"])
            assert moved == pytest.approx(c["route_offset_m"], abs=0.5)
        else:
            assert c["route_offset_m"] > rd.HOTSPOT_SNAP_M            # flagged, drawn at its centroid


def test_mixed_direction_hotspots_get_no_display_position(real):
    from app.routes.analytics_routes import run_merged_analytics
    db, by_dir = real
    res = inspect.unwrap(run_merged_analytics)(request=None, trip_ids=",".join(by_dir[MR] + by_dir[RM]),
                                               eps_m=50.0, min_samples=5, db=db)
    assert all(c["display_latitude"] is None for c in res["dbscan"]["clusters"])


@pytest.mark.parametrize("direction", [MR, RM])
def test_canonical_stops_carry_route_display_positions(direction):
    from app.routes.analytics_routes import get_canonical_stops
    out = inspect.unwrap(get_canonical_stops)(request=None, direction=direction)
    assert out
    for s in out:
        if s.display_latitude is not None:
            assert s.route_offset_m <= rd.STOP_SNAP_M
            assert on_route_m(direction, s.display_latitude, s.display_longitude) < 0.5
        assert s.latitude and s.longitude                            # verified coordinate kept


# ── the endpoint on the real fixture ─────────────────────────────────────────

@pytest.mark.parametrize("direction", [MR, RM])
def test_route_display_endpoint_quality_bounds(real, direction):
    from app.routes.analytics_routes import get_route_display
    db, by_dir = real
    r = inspect.unwrap(get_route_display)(request=None, trip_ids=",".join(by_dir[direction]), db=db)
    assert r["direction"] == direction and r["segments"]
    for t in r["trips"]:
        p = t["projection"]
        # display = OSM road centre-line; the recorded traces sit 3-10 m from it
        assert p["median_m"] <= 8 and p["p95_m"] <= 35 and p["beyond_50m_pct"] <= 3, p   # held-back readings: <= 40 m behind + lateral
        assert p["off_route"] / p["points"] <= 0.06, p
        for piece in t["pieces"]:
            assert all(on_route_m(direction, a, b) < 0.5 for a, b in piece)
    import numpy as np
    vals = [s["mean_occupancy"] for s in r["segments"]]
    reads = [s["readings"] for s in r["segments"]]
    assert abs(np.corrcoef(vals, reads)[0, 1]) < 0.3                  # not a reading-count proxy


def test_route_display_rejects_mixed_directions(real):
    from app.routes.analytics_routes import get_route_display
    db, by_dir = real
    with pytest.raises(HTTPException) as e:
        inspect.unwrap(get_route_display)(request=None, trip_ids=",".join(by_dir[MR][:1] + by_dir[RM][:1]), db=db)
    assert e.value.status_code == 422


@pytest.mark.parametrize("direction", [MR, RM])
def test_display_path_covers_the_whole_trip(real, direction):
    """Pieces together span (nearly) the trip's full placed range: skipped
    spikes must not silently drop the readings that follow them."""
    from app.routes.analytics_routes import _fetch_points_bulk
    db, by_dir = real
    r = rd.ROUTES[direction]
    for tid in by_dir[direction]:
        ms = rd.match_track(_fetch_points_bulk([tid], db)[tid], direction)
        placed = [m.chainage for m in ms if m.chainage is not None]
        pieces = rd.display_pieces(ms, direction)
        drawn = sum(r.locate(*p[-1])[1] - r.locate(*p[0])[1] for p in pieces)
        assert drawn >= 0.9 * (max(placed) - min(placed)), (tid, drawn, max(placed) - min(placed))


def test_display_route_stays_close_to_the_analytical_route_and_follows_the_road():
    """The display geometry is the analytical polyline moved onto the road
    centre-line: never more than 20 m from it, and denser at curves."""
    from app.analytics.route_roads import POLYLINES, project_chainage
    for d in (MR, RM):
        disp = rd.ROUTES[d]
        assert rd.DISPLAY_GEOMETRY_FILE.exists()
        worst = max(project_chainage(a, b, POLYLINES[d])[0] for a, b in disp.pts)
        assert worst <= 20.5, (d, worst)
        assert abs(disp.length - rd.Route(POLYLINES[d]).length) / disp.length < 0.03


# ── one trusted route line for every map ─────────────────────────────────────

def test_route_geometry_endpoint_serves_exactly_the_display_route():
    """GET /analytics/route-geometry is what the Trip Map and Demand Hotspots
    maps draw as the route line: the very vertices trip paths are cut from."""
    from app.routes.analytics_routes import get_route_geometry
    out = inspect.unwrap(get_route_geometry)(request=None)
    assert set(out["directions"]) == {MR, RM}
    for d, line in out["directions"].items():
        assert [tuple(p) for p in line] == list(rd.ROUTES[d].pts)
    assert out["directions"][MR] != out["directions"][RM]            # directions never merged


@pytest.mark.parametrize("direction", [MR, RM])
def test_trip_paths_and_hotspots_lie_on_the_served_route_line(real, direction):
    """Same geometry on both maps: every drawn trip-path vertex and every
    on-route hotspot marker lies on the route line the maps draw, and each step
    of a path follows the route (step length == route distance covered), so no
    piece takes a straight shortcut across a bend or intersection."""
    from app.routes.analytics_routes import get_route_display, get_route_geometry, run_merged_analytics
    db, by_dir = real
    line = rd.Route([tuple(p) for p in inspect.unwrap(get_route_geometry)(request=None)["directions"][direction]])
    r = inspect.unwrap(get_route_display)(request=None, trip_ids=",".join(by_dir[direction]), db=db)
    steps = 0
    for t in r["trips"]:
        for piece in t["pieces"]:
            chs = []
            for a, b in piece:
                off, ch, _, _ = line.locate(a, b)
                assert off < 0.5
                chs.append(ch)
            for (a, b), (c, d), c0, c1 in zip(piece, piece[1:], chs, chs[1:]):
                assert c1 >= c0 - 0.5                                   # forward only
                assert abs(haversine_m(a, b, c, d) - (c1 - c0)) < 1.0   # along the route, not a chord
                steps += 1
    assert steps > 100
    res = inspect.unwrap(run_merged_analytics)(request=None, trip_ids=",".join(by_dir[direction]),
                                               eps_m=50.0, min_samples=5, db=db)
    for c in res["dbscan"]["clusters"]:
        if c["display_latitude"] is not None:
            assert line.locate(c["display_latitude"], c["display_longitude"])[0] < 0.5


def _recorded_index():
    import csv
    from pathlib import Path
    cell = 2e-4
    idx = {MR: {}, RM: {}}
    src = Path(__file__).resolve().parents[1] / "data" / "labeled_gps_logs.csv"
    with open(src, newline="") as f:
        for row in csv.DictReader(f):
            lat, lon = float(row["latitude"]), float(row["longitude"])
            d = MR if row["direction"] == "0" else RM
            idx[d].setdefault((int(lat / cell), int(lon / cell)), []).append((lat, lon))
    return idx, cell


def test_display_route_follows_the_recorded_traces_no_corner_cutting():
    """Every 5 m of each direction's display route lies close to where that
    direction's jeeps were actually recorded. A chord across a bend or an
    intersection would run far from every reading; none does. This includes
    the F. Yuseco -> Felix Huertas corner (MR ~12.9-13.06 km), where OSM maps
    no drivable way but every MR trace follows the street line."""
    idx, cell = _recorded_index()
    for d in (MR, RM):
        route, worst, near10, n = rd.ROUTES[d], 0.0, 0, 0
        ch = 0.0
        while ch <= route.length:
            lat, lon = route.point_at(ch)
            i, j = int(lat / cell), int(lon / cell)
            dist = min((haversine_m(lat, lon, *q) for di in range(-3, 4) for dj in range(-3, 4)
                        for q in idx[d].get((i + di, j + dj), ())), default=999.0)
            worst = max(worst, dist); near10 += dist <= 10; n += 1
            ch += 5.0
        assert worst <= 20.0, (d, worst)
        assert near10 / n >= 0.97, (d, near10 / n)


def test_display_route_has_no_out_and_back_jogs():
    """A jog (sharp turn and sharp turn back within 30 m) is what snapping a
    sample onto a side street or the other carriageway draws. It happened in
    the gaps between route_roads.json stretches (near LRT R. Papa and at the
    F. Yuseco / A. H. Lacson junction); a genuine corner is a single turn."""
    import importlib.util
    from pathlib import Path
    spec = importlib.util.spec_from_file_location(
        "build_geom", Path(__file__).resolve().parents[1] / "scripts" / "build_route_display_geometry.py")
    build = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(build)
    for d in (MR, RM):
        assert build.jogs(list(rd.ROUTES[d].pts), turn=45.0) == [], d
