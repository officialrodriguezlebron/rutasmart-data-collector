"""Hotspot naming from the verified canonical stop registry.

Covers the distance bands, eligibility (only VERIFIED, accepted source, not
excluded by the coordinate audit), direction, ties, contested names,
same-place duplicates, invalid coordinates and lat/lon order, the shipped
registry itself, and analytical integrity: naming a hotspot never changes its
id, centroid, demand metrics, the clustering, or the stored GPS observations.
"""
import inspect
import json
import math
from pathlib import Path

import pytest

from app.analytics import canonical_stop_match as csm
from app.analytics.canonical_stop_match import (
    BAND_NAMED, BAND_NEAR, BAND_UNNAMED, UNNAMED_LABEL, CanonicalStop,
    candidates, haversine_m, name_hotspot, name_hotspots, valid_coordinate,
)

from app.analytics.corridor import EARTH_RADIUS_M as R

MR, RM = "MALANDAY-RECTO", "RECTO-MALANDAY"
LAT, LON = 14.700000, 120.970000


def stop(sid, lat=LAT, lon=LON, name=None, direction="BOTH",
         status="VERIFIED", source="GOOGLE_PLACES_VERIFIED", excluded=""):
    return CanonicalStop(sid, name or "Stop %s" % sid, direction, lat, lon,
                         source, status, excluded_reason=excluded)


def north(lat, lon, metres):
    """The point `metres` due north: Haversine distance equals `metres`."""
    return lat + math.degrees(metres / R), lon


def label(lat, lon, stops, direction=MR):
    return name_hotspot(lat, lon, direction, candidates(stops))


# ── distance bands ───────────────────────────────────────────────────────────

def test_exact_coordinate_is_named():
    m = label(LAT, LON, [stop("A", name="Mercury Drug Store (Malanday)")])
    assert m.band == BAND_NAMED
    assert m.display_name == "Mercury Drug Store (Malanday)"
    assert m.canonical_stop_id == "A" and m.distance_m == 0.0


@pytest.mark.parametrize("metres,band,text", [
    (75.0, BAND_NAMED, "Stop A"),            # 0-75 m inclusive
    (75.5, BAND_NEAR, "Near Stop A"),        # just beyond 75 m
    (150.0, BAND_NEAR, "Near Stop A"),       # 150 m inclusive
    (150.5, BAND_UNNAMED, UNNAMED_LABEL),    # just beyond 150 m
    (75.1, BAND_NEAR, "Near Stop A"),        # first reported step past 75 m
    (150.1, BAND_UNNAMED, UNNAMED_LABEL),    # first reported step past 150 m
])
def test_band_boundaries(metres, band, text):
    lat, lon = north(LAT, LON, metres)
    assert abs(haversine_m(lat, lon, LAT, LON) - metres) < 1e-6
    m = label(lat, lon, [stop("A")])
    assert (m.band, m.display_name) == (band, text)
    assert m.distance_m == round(metres, 1)


def test_unnamed_still_reports_the_nearest_distance_but_no_name():
    m = label(*north(LAT, LON, 400), [stop("A")])
    assert m.band == BAND_UNNAMED and m.display_name == "Unnamed demand hotspot"
    assert m.canonical_stop_id is None and m.canonical_name is None
    assert m.nearest_canonical_stop_id == "A" and m.distance_m == 400.0


def test_no_eligible_stop():
    m = label(LAT, LON, [])
    assert m.band == BAND_UNNAMED and m.distance_m is None
    assert "no verified canonical stop" in m.reason


# ── eligibility ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("status", ["REJECTED", "REVIEW", "UNRESOLVED", "", "verified?"])
def test_non_verified_statuses_never_name_even_at_zero_metres(status):
    m = label(LAT, LON, [stop("A", status=status)])
    assert m.band == BAND_UNNAMED and m.canonical_stop_id is None


def test_verified_with_unaccepted_source_is_excluded():
    assert label(LAT, LON, [stop("A", source="UNRESOLVED")]).band == BAND_UNNAMED


def test_audit_exclusion_removes_a_verified_stop():
    m = label(LAT, LON, [stop("A", excluded="coordinate not confirmed"), stop("B", *north(LAT, LON, 40))])
    assert m.canonical_stop_id == "B"


def test_review_stop_closer_than_verified_stop_is_skipped():
    """The nearest record is not used just because it is nearest."""
    stops = [stop("REV", status="REVIEW"), stop("VER", *north(LAT, LON, 60))]
    m = label(LAT, LON, stops)
    assert (m.band, m.canonical_stop_id) == (BAND_NAMED, "VER")


def test_stop_without_coordinate_is_not_eligible():
    assert not stop("A", lat=None, lon=None).eligible
    assert not stop("A", lat=float("nan")).eligible


# ── direction ────────────────────────────────────────────────────────────────

def test_directional_stop_serves_only_its_own_direction():
    s = [stop("A", direction=MR)]
    assert label(LAT, LON, s, MR).band == BAND_NAMED
    assert label(LAT, LON, s, RM).band == BAND_UNNAMED


def test_both_direction_stop_serves_either_and_a_mixed_selection():
    s = [stop("A", direction="BOTH")]
    for d in (MR, RM, None):
        assert label(LAT, LON, s, d).band == BAND_NAMED


def test_mixed_selection_never_uses_a_directional_stop():
    assert label(LAT, LON, [stop("A", direction=MR)], None).band == BAND_UNNAMED


def test_resolve_direction():
    assert csm.resolve_direction([MR, MR, None]) == MR
    assert csm.resolve_direction([MR, RM]) is None
    assert csm.resolve_direction([]) is None


# ── ties, contests, duplicates ───────────────────────────────────────────────

def test_two_distinct_stops_equally_close_is_only_near():
    stops = [stop("A", *north(LAT, LON, 30)), stop("B", *north(LAT, LON, -34), name="Other")]
    m = label(LAT, LON, stops)
    assert m.band == BAND_NEAR and m.display_name == "Near Stop A"
    assert m.alternative_stop_name == "Other"


def test_clear_winner_is_named():
    stops = [stop("A", *north(LAT, LON, 20)), stop("B", *north(LAT, LON, -90))]
    assert label(LAT, LON, stops).band == BAND_NAMED


def test_same_physical_stop_recorded_twice_is_one_candidate():
    """Two records 5 m apart are one place: no self-tie, one name."""
    a = stop("A", direction=MR, name="Recto LRT")
    b = stop("B", *north(LAT, LON, 5), direction=RM, name="Recto LRT")
    cands = candidates([a, b])
    assert len(cands) == 1
    assert cands[0].canonical_stop_id == "A" and cands[0].duplicate_ids == ("B",)
    assert cands[0].direction == "BOTH"            # served both sides
    m = name_hotspot(*north(LAT, LON, 20), RM, cands)
    assert (m.band, m.display_name) == (BAND_NAMED, "Recto LRT")


def test_only_the_nearest_hotspot_keeps_the_plain_name():
    stops = candidates([stop("A")])
    near, far = north(LAT, LON, 20), north(LAT, LON, 60)
    for order in ([far, near], [near, far]):
        out = {round(m.distance_m): m for m in name_hotspots(order, MR, stops)}
        assert out[20].band == BAND_NAMED and not out[20].contested
        assert out[60].band == BAND_NEAR and out[60].contested
        assert out[60].display_name == "Near Stop A"


# ── coordinates ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("lat,lon", [
    (None, LON), (LAT, None), (float("nan"), LON), (LAT, float("inf")),
    ("abc", LON), (95.0, LON), (LAT, 190.0),
])
def test_invalid_hotspot_coordinate_is_unnamed(lat, lon):
    m = name_hotspot(lat, lon, MR, candidates([stop("A")]))
    assert m.band == BAND_UNNAMED and "not a valid coordinate" in m.reason


def test_swapped_latitude_longitude_is_rejected_not_matched():
    """(lon, lat) for Manila puts latitude at 120.97: invalid, never named."""
    assert not valid_coordinate(LON, LAT)
    assert name_hotspot(LON, LAT, MR, candidates([stop("A")])).band == BAND_UNNAMED


def test_haversine_argument_order_is_lat_lon():
    # 0.01 deg of latitude is ~1112 m anywhere; 0.01 deg of longitude at
    # 14.7 N is ~1076 m. Swapped arguments would give the other figure.
    assert round(haversine_m(14.70, 120.97, 14.71, 120.97)) == 1112
    assert round(haversine_m(14.70, 120.97, 14.70, 120.98)) == 1076


def test_uses_the_corridor_modules_haversine():
    """One distance function for the project, not a second copy."""
    from app.analytics.corridor import haversine_m as corridor_haversine
    assert csm.haversine_m is corridor_haversine


def test_naming_is_deterministic():
    stops = candidates([stop("B", *north(LAT, LON, 30)), stop("A", *north(LAT, LON, -30))])
    runs = {json.dumps(name_hotspot(LAT, LON, MR, stops).to_dict(), sort_keys=True)
            for _ in range(5)}
    assert len(runs) == 1


# ── the shipped registry ─────────────────────────────────────────────────────

def test_shipped_registry_counts():
    statuses = [s.verification_status for s in csm.REGISTRY]
    assert len(statuses) == 90
    assert {k: statuses.count(k) for k in set(statuses)} == {
        "VERIFIED": 28, "REVIEW": 40, "REJECTED": 11, "UNRESOLVED": 11}


def test_only_verified_unexcluded_records_are_candidates():
    excluded = csm.load_exclusions()
    eligible = {s.canonical_stop_id for s in csm.REGISTRY if s.eligible}
    verified = {s.canonical_stop_id for s in csm.REGISTRY if s.verification_status == "VERIFIED"}
    assert eligible == verified - set(excluded)
    assert all(s.verification_status == "VERIFIED" for s in csm.CANDIDATES)
    assert {s.canonical_stop_id for s in csm.CANDIDATES} <= eligible
    # every exclusion names a real VERIFIED record and says why
    assert set(excluded) <= verified
    assert all(reason.strip() for reason in excluded.values())


# The 25 VERIFIED coordinates the independent audit confirmed
# (docs/HOTSPOT_COORDINATE_AUDIT.md). Only these may name a hotspot.
CONFIRMED_25 = {
    "STOP-VAL-003", "STOP-VAL-005", "STOP-VAL-006", "STOP-VAL-007", "STOP-VAL-009",
    "STOP-VAL-015", "STOP-VAL-017", "STOP-VAL-020", "STOP-VAL-021", "STOP-VAL-022",
    "STOP-VAL-025", "STOP-VAL-030", "STOP-VAL-031", "STOP-MAL-003", "STOP-MAL-006",
    "STOP-CAL-001", "STOP-CAL-004", "STOP-CAL-021", "STOP-MNL-001", "STOP-MNL-002",
    "STOP-MNL-006", "STOP-MNL-013", "STOP-MNL-015", "STOP-MNL-017", "STOP-MNL-022",
}
AUDIT_EXCLUDED = {"STOP-MNL-020", "STOP-VAL-029", "STOP-MAL-002"}


def test_eligible_set_is_exactly_the_25_independently_confirmed_stops():
    assert {s.canonical_stop_id for s in csm.REGISTRY if s.eligible} == CONFIRMED_25
    assert {s.canonical_stop_id for s in csm.CANDIDATES} == CONFIRMED_25


def test_exactly_three_audit_exclusions_each_documented():
    excluded = csm.load_exclusions()
    assert set(excluded) == AUDIT_EXCLUDED
    for sid, reason in excluded.items():
        assert len(reason) > 40, sid


@pytest.mark.parametrize("sid", sorted(AUDIT_EXCLUDED))
def test_excluded_stop_keeps_its_registry_record_but_never_names(sid):
    s = next(s for s in csm.REGISTRY if s.canonical_stop_id == sid)
    # The registry record is untouched: still VERIFIED, coordinate intact.
    assert s.verification_status == "VERIFIED"
    assert valid_coordinate(s.latitude, s.longitude)
    assert s.excluded_reason and not s.eligible
    # A hotspot exactly on its coordinate, in every direction, is not named after it.
    for d in (MR, RM, None):
        m = name_hotspot(s.latitude, s.longitude, d, csm.CANDIDATES)
        assert m.canonical_stop_id != sid
        assert s.canonical_name not in m.display_name


def test_registry_copy_rows_for_excluded_stops_are_unchanged():
    """Exclusion is a separate file: the CSV rows keep status and coordinates."""
    import csv
    rows = {r["canonical_stop_id"]: r for r in csv.DictReader(
        open(csm.REGISTRY_FILE, encoding="utf-8-sig", newline=""))}
    assert (rows["STOP-VAL-029"]["latitude"], rows["STOP-VAL-029"]["longitude"]) == ("14.681535", "120.978816")
    assert (rows["STOP-MAL-002"]["latitude"], rows["STOP-MAL-002"]["longitude"]) == ("14.669652", "120.982412")
    assert (rows["STOP-MNL-020"]["latitude"], rows["STOP-MNL-020"]["longitude"]) == ("14.607230", "120.985889")
    assert all(rows[s]["verification_status"] == "VERIFIED" for s in AUDIT_EXCLUDED)


def test_review_rejected_unresolved_records_carry_no_usable_coordinate():
    for s in csm.REGISTRY:
        if s.verification_status != "VERIFIED":
            assert not s.eligible


def test_module_makes_no_network_or_database_call():
    src = Path(csm.__file__).read_text(encoding="utf-8")
    for forbidden in ("urllib", "requests", "httpx", "socket", "googleapis",
                      "sqlalchemy", "Session"):
        assert forbidden not in src, forbidden


# ── analytical integrity (real coordinates, real endpoint) ───────────────────

def _gps_snapshot(db):
    from app.models.gps_log import GPSLog
    return [(r.log_id, r.latitude, r.longitude, r.timestamp, r.occupancy_count,
             r.accuracy, str(r.gps_quality_flag))
            for r in db.query(GPSLog).order_by(GPSLog.id)]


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


def _run(db, tids):
    from app.routes.analytics_routes import run_merged_analytics
    return inspect.unwrap(run_merged_analytics)(
        request=None, trip_ids=",".join(tids), eps_m=50.0, min_samples=5, db=db)


@pytest.mark.parametrize("direction", [MR, RM])
def test_naming_changes_no_cluster_field_and_no_clustering(real, monkeypatch, direction):
    """Same run with naming switched off: everything but the label is identical."""
    db, by_dir = real
    from app.routes import analytics_routes
    named = _run(db, by_dir[direction])
    monkeypatch.setattr(analytics_routes, "_name_clusters",
                        lambda clusters, d: [csm._unnamed("naming disabled") for _ in clusters])
    plain = _run(db, by_dir[direction])

    strip = lambda res: [{k: v for k, v in c.items() if k != "canonical_stop_match"}
                         for c in res["dbscan"]["clusters"]]
    assert strip(named) == strip(plain)                         # ids, centroids, metrics
    assert {k: v for k, v in named.items() if k != "dbscan"} == \
           {k: v for k, v in plain.items() if k != "dbscan"}   # load factor, demand, time
    assert {k: v for k, v in named["dbscan"].items() if k != "clusters"} == \
           {k: v for k, v in plain["dbscan"].items() if k != "clusters"}
    assert named["dbscan"]["clusters"], "fixture produced no hotspots"


@pytest.mark.parametrize("direction", [MR, RM])
def test_centroid_is_never_moved_to_the_stop(real, direction):
    db, by_dir = real
    from app.analytics.algorithms import run_dbscan
    from app.routes.analytics_routes import _fetch_points_bulk
    res = _run(db, by_dir[direction])
    pts = [p for t in by_dir[direction] for p in _fetch_points_bulk([t], db)[t]]
    from collections import Counter
    from app.models.trip import Trip
    cap = Counter(t.official_capacity or 26 for t in db.query(Trip).filter(
        Trip.trip_id.in_(by_dir[direction]))).most_common(1)[0][0]
    raw = run_dbscan(pts, cap, 50.0, 5)["clusters"]
    out = res["dbscan"]["clusters"]
    assert [(c["cluster_id"], c["centroid_lat"], c["centroid_lon"]) for c in out] == \
           [(c.cluster_id, c.centroid_lat, c.centroid_lon) for c in raw]
    stops = {s.canonical_stop_id: s for s in csm.REGISTRY}
    for c in out:
        m = c["canonical_stop_match"]
        assert m is not None
        if m["band"] in (BAND_NAMED, BAND_NEAR):
            s = stops[m["canonical_stop_id"]]
            assert s.eligible
            d = round(haversine_m(c["centroid_lat"], c["centroid_lon"], s.latitude, s.longitude), 1)
            assert m["distance_m"] == d <= 150.0
            assert (m["band"] == BAND_NAMED) <= (d <= 75.0)
        else:
            assert m["display_name"] == "Unnamed demand hotspot"


def test_naming_does_not_alter_stored_gps_observations(real):
    db, by_dir = real
    before = _gps_snapshot(db)
    for d in (MR, RM):
        _run(db, by_dir[d])
    assert _gps_snapshot(db) == before


def test_attaching_a_label_leaves_every_original_cluster_field_unchanged():
    from app.analytics.schemas import CanonicalStopMatchOut, StopClusterOut
    base = dict(cluster_id=3, centroid_lat=14.70, centroid_lon=120.97, point_count=42,
                avg_occupancy=18.5, max_occupancy=33, demand_tier="High",
                peak_period="Morning Peak", load_factor_pct=71.2, noise_ratio_pct=2.5)
    before = StopClusterOut(**base).model_dump()
    assert before["canonical_stop_match"] is None
    after = StopClusterOut(**base)
    after.canonical_stop_match = CanonicalStopMatchOut(band="NAMED", display_name="X",
                                                       canonical_stop_id="S", distance_m=12.0)
    dumped = after.model_dump()
    assert {k: v for k, v in dumped.items() if k != "canonical_stop_match"} == \
           {k: v for k, v in before.items() if k != "canonical_stop_match"}
    assert "field_stop_match" not in dumped        # the obsolete label is gone
