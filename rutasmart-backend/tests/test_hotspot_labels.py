"""Every hotspot gets a non-empty, honest label, on every endpoint the maps use.

Root causes this pins (docs/HOTSPOT_COORDINATE_AUDIT.md, section 12):
  * /{trip_id}/dbscan, /dbscan-kalman and /wdbscan returned clusters with no
    canonical_stop_match, so re-running DBSCAN or comparing algorithms on a
    single trip showed every hotspot as unnamed;
  * /{trip_id}/run-all and the merged endpoints dropped cluster_type and
    avg_velocity_ms, so every cluster arrived as a TRUE_STOP at 0 m/s;
  * a hotspot with no verified stop within 150 m was labelled
    "Unnamed demand hotspot"; it now gets the route road it is on, or a
    stable centroid label, and is still never presented as a verified stop.
"""
import csv
import hashlib
import inspect
import math
from pathlib import Path

import pytest

from app.analytics import canonical_stop_match as csm
from app.analytics import route_roads as rr
from app.analytics.canonical_stop_match import (
    BAND_NAMED, BAND_NEAR, BAND_UNNAMED, SOURCE_GENERIC, SOURCE_NEAR, SOURCE_ROAD,
    SOURCE_STOP, CanonicalStop, candidates, generic_label, name_hotspot, name_hotspots,
)
from app.analytics.corridor import EARTH_RADIUS_M as R

MR, RM = "MALANDAY-RECTO", "RECTO-MALANDAY"
BACKEND = Path(__file__).resolve().parent.parent
REPO = BACKEND.parent

# Real fixture centroids (endpoint order) and what they must be called.
ON_MACARTHUR = (14.679977, 120.979307)        # MR, 264 m from the nearest verified stop
ON_RIZAL_EXT = (14.650507, 120.983748)        # RM, 192 m from the nearest verified stop
AT_ROAD_CHANGE = (14.619603, 120.982003)      # MR, T. Mapua Street -> F. Yuseco Street
OFF_ROUTE = (14.631634, 120.982443)           # RM, 149 m from the polyline


def stop(sid, lat, lon, direction="BOTH", name=None):
    return CanonicalStop(sid, name or "Stop %s" % sid, direction, lat, lon,
                         "MANUALLY_VERIFIED", "VERIFIED")


def north(lat, lon, metres):
    return lat + math.degrees(metres / R), lon


# ── registry geolocation ─────────────────────────────────────────────────────

def test_source_and_backend_registry_are_byte_identical():
    src = (REPO / "tools/geocoder/canonical_stops.csv").read_bytes()
    app = (BACKEND / "app/data/canonical_stops.csv").read_bytes()
    assert hashlib.sha256(src).hexdigest() == hashlib.sha256(app).hexdigest()


def test_every_verified_record_has_a_valid_corridor_coordinate_in_lat_lon_order():
    rows = list(csv.DictReader(open(csm.REGISTRY_FILE, encoding="utf-8-sig", newline="")))
    ids = [r["canonical_stop_id"] for r in rows]
    assert len(ids) == len(set(ids))                       # no duplicate ids
    for r in rows:
        if r["verification_status"] != "VERIFIED":
            continue
        lat, lon = float(r["latitude"]), float(r["longitude"])
        # Malanday-Recto lies around 14.6-14.72 N, 120.95-120.99 E: a swapped
        # pair (lat 120.9) or a coordinate elsewhere in Luzon fails here.
        assert 14.59 <= lat <= 14.73 and 120.95 <= lon <= 121.0, r["canonical_stop_id"]
        assert r["direction"] in ("BOTH", MR, RM)


# Recorded in both directions in the field (MR#70-75, RM#4-7), but only the
# Recto -> Malanday polyline runs along Oroquieta Street; Malanday -> Recto runs
# ~100 m away on Felix Huertas. Kept BOTH by the audit (section 4): on the
# Malanday -> Recto side they can only ever produce "Near", never the name.
FAR_SIDE_BOTH = {"STOP-MNL-012", "STOP-MNL-014", "STOP-MNL-015", "STOP-MNL-016"}


def test_every_eligible_stop_lies_on_a_route_it_serves():
    kinds = {r["canonical_stop_id"]: r["kind"]
             for r in csv.DictReader(open(csm.REGISTRY_FILE, encoding="utf-8-sig", newline=""))}
    for s in csm.CANDIDATES:
        dirs = (MR, RM) if s.direction == "BOTH" else (s.direction,)
        offs = {d: rr.project_chainage(s.latitude, s.longitude, rr.POLYLINES[d])[0] for d in dirs}
        # intersections sit on the road; large landmarks (markets, schools,
        # malls) are pinned on the building, set back from the kerb
        limit = 30 if kinds[s.canonical_stop_id] == "intersection" else 100
        assert min(offs.values()) <= limit, (s.canonical_stop_id, offs)
        if max(offs.values()) > 100:
            assert s.canonical_stop_id in FAR_SIDE_BOTH, (s.canonical_stop_id, offs)


@pytest.mark.parametrize("sid", sorted(FAR_SIDE_BOTH))
def test_far_side_both_stop_never_names_a_hotspot_on_the_far_route(sid):
    s = next(s for s in csm.CANDIDATES if s.canonical_stop_id == sid)
    # a Malanday -> Recto hotspot on its own polyline, at the nearest point to the stop
    import math as _m
    poly = rr.POLYLINES[MR]
    best = min(poly, key=lambda p: (p[0] - s.latitude) ** 2 + ((p[1] - s.longitude) * _m.cos(_m.radians(p[0]))) ** 2)
    m = name_hotspot(best[0], best[1], MR, csm.CANDIDATES)
    assert not (m.band == BAND_NAMED and m.canonical_stop_id == sid)


# ── label sources ────────────────────────────────────────────────────────────

def test_named_and_near_carry_their_source():
    stops = candidates([stop("A", *ON_MACARTHUR)])
    named = name_hotspot(*ON_MACARTHUR, MR, stops)
    near = name_hotspot(*north(*ON_MACARTHUR, 120), MR, stops)
    assert (named.band, named.label_source, named.physical_location_id) == (BAND_NAMED, SOURCE_STOP, "A")
    assert (near.band, near.label_source, near.display_name) == (BAND_NEAR, SOURCE_NEAR, "Near Stop A")
    assert near.physical_location_id is None


def test_contested_hotspot_is_near_without_identity():
    stops = candidates([stop("A", *ON_MACARTHUR)])
    out = name_hotspots([ON_MACARTHUR, north(*ON_MACARTHUR, 20)], MR, stops)
    assert out[0].band == BAND_NAMED and out[0].physical_location_id == "A"
    assert (out[1].band, out[1].label_source, out[1].contested) == (BAND_NEAR, SOURCE_NEAR, True)
    assert out[1].physical_location_id is None


def test_unmatched_hotspot_on_the_route_is_named_after_its_road():
    m = name_hotspot(*ON_MACARTHUR, MR, csm.CANDIDATES)
    assert m.band == BAND_UNNAMED                      # NOT a verified stop
    assert (m.label_source, m.road_name, m.display_name) == (SOURCE_ROAD, "MacArthur Highway",
                                                             "Along MacArthur Highway")
    assert m.canonical_stop_id is None and m.physical_location_id is None
    r = name_hotspot(*ON_RIZAL_EXT, RM, csm.CANDIDATES)
    assert (r.band, r.display_name) == (BAND_UNNAMED, "Along Rizal Avenue Extension")


@pytest.mark.parametrize("point,direction", [(AT_ROAD_CHANGE, MR), (OFF_ROUTE, RM)])
def test_no_road_is_guessed_at_a_road_change_or_off_the_route(point, direction):
    assert rr.road_at(*point, direction) is None
    m = name_hotspot(*point, direction, csm.CANDIDATES)
    assert m.band == BAND_UNNAMED and m.road_name is None and m.label_source != SOURCE_ROAD
    if point == OFF_ROUTE:            # off the line: no stops either side, last-resort label
        assert m.label_source == SOURCE_GENERIC
        assert m.display_name == generic_label(*point) == "Stop area at %.4f, %.4f" % point
    else:                             # on the line at a road change: named by the stops either side
        assert m.label_source == csm.SOURCE_BETWEEN
        assert m.display_name.startswith(("Between ", "Past ", "Before "))
    assert "Unnamed" not in m.display_name


def test_between_names_the_verified_stops_either_side_in_travel_order():
    # The stop area from the 2026-12-01 screenshot, on the Malanday -> Recto line.
    m = name_hotspot(14.6257, 120.9786, MR, csm.CANDIDATES)
    assert m.label_source == csm.SOURCE_BETWEEN and m.band == BAND_UNNAMED
    assert m.canonical_stop_id is None and m.physical_location_id is None
    assert m.display_name == "Between %s and %s" % (m.between_from, m.between_to)
    line = csm.route_line(MR)
    here = csm._project(14.6257, 120.9786, line)[0]
    on_line = {}
    for s in csm.CANDIDATES:
        if s.eligible and s.serves(MR):
            ch, off = csm._project(s.latitude, s.longitude, line)
            if off <= csm.BETWEEN_MAX_OFF_M:
                on_line[s.canonical_name] = ch
    a, b = on_line[m.between_from], on_line[m.between_to]
    assert a <= here < b
    assert not [n for n, c in on_line.items() if a < c < b]    # the nearest stop on each side


def test_generic_label_is_stable_and_never_blank():
    a = name_hotspot(*OFF_ROUTE, RM, csm.CANDIDATES)
    b = name_hotspots([(0.0, 0.0), OFF_ROUTE], RM, csm.CANDIDATES)[1]
    assert a.display_name == b.display_name            # independent of run order
    bad = name_hotspot(float("nan"), 120.98, MR, csm.CANDIDATES)
    assert bad.display_name.strip() and bad.label_source == SOURCE_GENERIC


def test_road_lookup_respects_direction_and_mixed_selection():
    # A MacArthur centroid is on both polylines; a mixed selection agrees.
    assert rr.road_at(*ON_MACARTHUR, None) == "MacArthur Highway"
    # Felix Huertas is Malanday -> Recto only: no road for a mixed selection.
    felix = (14.615529, 120.984641)
    assert rr.road_at(*felix, MR) == "Felix Huertas Street"
    assert rr.road_at(*felix, RM) is None and rr.road_at(*felix, None) is None


def test_route_road_stretches_are_ordered_and_disjoint():
    data = rr.load_stretches()
    assert set(data) == {MR, RM}
    for d, rows in data.items():
        assert rows and all(s < e for s, e, _ in rows)
        assert all(a[1] <= b[0] for a, b in zip(rows, rows[1:])), d
        assert all(n.strip() for _, _, n in rows)


# ── every endpoint the maps use ──────────────────────────────────────────────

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


def _call(fn, **kw):
    from app.routes import analytics_routes as r
    out = inspect.unwrap(getattr(r, fn))(request=None, db=kw.pop("db"), **kw)
    return out if isinstance(out, dict) else out.model_dump()


def _assert_all_labelled(clusters, direction):
    assert clusters, "fixture produced no clusters"
    for c in clusters:
        m = c["canonical_stop_match"]
        assert m is not None, c["cluster_id"]
        assert m["display_name"].strip() and m["display_name"] != "Unnamed demand hotspot"
        assert m["label_source"] in (SOURCE_STOP, SOURCE_NEAR, SOURCE_ROAD, csm.SOURCE_BETWEEN, SOURCE_GENERIC)
        assert "Unnamed" not in m["display_name"]
        if m["label_source"] in (SOURCE_ROAD, csm.SOURCE_BETWEEN, SOURCE_GENERIC):
            assert m["band"] == BAND_UNNAMED and m["canonical_stop_id"] is None
        if m["physical_location_id"]:
            assert m["band"] == BAND_NAMED
            s = next(s for s in csm.CANDIDATES if s.canonical_stop_id == m["physical_location_id"])
            assert s.serves(direction)                 # never the opposite side


@pytest.mark.parametrize("direction", [MR, RM])
@pytest.mark.parametrize("fn", ["get_dbscan_clusters", "get_dbscan_kalman", "get_wdbscan"])
def test_single_trip_dbscan_endpoints_label_every_cluster(real, fn, direction):
    db, by_dir = real
    res = _call(fn, trip_id=by_dir[direction][0], eps_m=50.0, min_samples=5, db=db)
    _assert_all_labelled(res["clusters"], direction)


@pytest.mark.parametrize("direction", [MR, RM])
def test_single_trip_run_all_labels_every_cluster_and_keeps_its_type(real, direction):
    """Single Trip map (TripMap) data: names AND the real cluster type."""
    db, by_dir = real
    tid = by_dir[direction][0]
    full = _call("run_all_analytics", trip_id=tid, eps_m=50.0, min_samples=5, db=db)
    plain = _call("get_dbscan_clusters", trip_id=tid, eps_m=50.0, min_samples=5, db=db)
    _assert_all_labelled(full["dbscan"]["clusters"], direction)
    key = lambda c: (c["cluster_id"], c["centroid_lat"], c["centroid_lon"], c["point_count"],
                     c["demand_tier"], c["load_factor_pct"], c["cluster_type"], c["avg_velocity_ms"])
    assert [key(c) for c in full["dbscan"]["clusters"]] == [key(c) for c in plain["clusters"]]
    assert [c["canonical_stop_match"] for c in full["dbscan"]["clusters"]] == \
           [c["canonical_stop_match"] for c in plain["clusters"]]   # one naming path


@pytest.mark.parametrize("direction", [MR, RM])
def test_merged_run_all_labels_every_cluster_and_keeps_its_type(real, direction):
    """Demand Hotspots and the By Day / whole-day map data."""
    db, by_dir = real
    from collections import Counter
    from app.analytics.algorithms import run_dbscan
    from app.models.trip import Trip
    from app.routes.analytics_routes import _fetch_points_bulk
    res = _call("run_merged_analytics", trip_ids=",".join(by_dir[direction]), eps_m=50.0,
                min_samples=5, db=db)
    _assert_all_labelled(res["dbscan"]["clusters"], direction)
    pts = [p for t in by_dir[direction] for p in _fetch_points_bulk([t], db)[t]]
    cap = Counter(t.official_capacity or 26 for t in db.query(Trip).filter(
        Trip.trip_id.in_(by_dir[direction]))).most_common(1)[0][0]
    raw = run_dbscan(pts, cap, 50.0, 5)["clusters"]
    assert [(c["cluster_id"], c["cluster_type"], c["avg_velocity_ms"]) for c in res["dbscan"]["clusters"]] == \
           [(c.cluster_id, c.cluster_type, float(c.avg_velocity_ms)) for c in raw]


@pytest.mark.parametrize("direction", [MR, RM, None])
def test_canonical_stops_endpoint_serves_exactly_the_matcher_candidates(direction):
    from app.routes.analytics_routes import get_canonical_stops
    out = inspect.unwrap(get_canonical_stops)(request=None, direction=direction)
    want = [s for s in csm.CANDIDATES if s.serves(direction)]
    assert [o.canonical_stop_id for o in out] == [s.canonical_stop_id for s in want]
    assert all((o.latitude, o.longitude) == (s.latitude, s.longitude) for o, s in zip(out, want))
    excluded = set(csm.load_exclusions())
    assert not excluded & {o.canonical_stop_id for o in out}
    if direction:
        assert all(o.direction in ("BOTH", direction) for o in out)
    else:
        assert all(o.direction == "BOTH" for o in out)
    ids = [o.canonical_stop_id for o in out]
    assert len(ids) == len(set(ids))                   # one marker per physical stop
