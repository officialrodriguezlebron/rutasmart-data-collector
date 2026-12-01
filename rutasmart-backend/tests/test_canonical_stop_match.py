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
    BAND_NAMED, BAND_NEAR, BAND_UNNAMED, CanonicalStop,
    SOURCE_GENERIC, SOURCE_NEAR, SOURCE_ROAD, SOURCE_STOP,
    candidates, generic_label, haversine_m, name_hotspot, name_hotspots, valid_coordinate,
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
    (150.5, BAND_UNNAMED, None),             # just beyond 150 m: fallback label
    (75.1, BAND_NEAR, "Near Stop A"),        # first reported step past 75 m
    (150.1, BAND_UNNAMED, None),             # first reported step past 150 m
])
def test_band_boundaries(metres, band, text):
    lat, lon = north(LAT, LON, metres)
    assert abs(haversine_m(lat, lon, LAT, LON) - metres) < 1e-6
    m = label(lat, lon, [stop("A")])
    # off the route (no road), so an UNNAMED hotspot gets the stable centroid label
    assert (m.band, m.display_name) == (band, text or generic_label(lat, lon))
    assert m.distance_m == round(metres, 1)


def test_unnamed_still_reports_the_nearest_distance_but_no_name():
    m = label(*north(LAT, LON, 400), [stop("A")])
    assert m.band == BAND_UNNAMED and m.label_source == SOURCE_GENERIC
    assert m.display_name == generic_label(*north(LAT, LON, 400)) != "Unnamed demand hotspot"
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
    """28 originally VERIFIED + 20 approved promotions (REVIEW -> VERIFIED)
    + 2 approved coordinate corrections (REJECTED -> VERIFIED)."""
    statuses = [s.verification_status for s in csm.REGISTRY]
    assert len(statuses) == 90
    # + Google verification: MAL-004 UNRESOLVED -> VERIFIED, CAL-008
    # REVIEW -> VERIFIED, CAL-005 REVIEW -> REJECTED (alias of CAL-006).
    # + evidence-derived intersections: QC-003, CAL-019, MNL-019 UNRESOLVED -> VERIFIED.
    assert {k: statuses.count(k) for k in set(statuses)} == {
        "VERIFIED": 55, "REVIEW": 18, "REJECTED": 10, "UNRESOLVED": 7}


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


# The eligible set, pinned exactly (docs/HOTSPOT_COORDINATE_AUDIT.md).
# 1. The 25 VERIFIED coordinates the first independent audit confirmed.
CONFIRMED_25 = {
    "STOP-VAL-003", "STOP-VAL-005", "STOP-VAL-006", "STOP-VAL-007", "STOP-VAL-009",
    "STOP-VAL-015", "STOP-VAL-017", "STOP-VAL-020", "STOP-VAL-021", "STOP-VAL-022",
    "STOP-VAL-025", "STOP-VAL-030", "STOP-VAL-031", "STOP-MAL-003", "STOP-MAL-006",
    "STOP-CAL-001", "STOP-CAL-004", "STOP-CAL-021", "STOP-MNL-001", "STOP-MNL-002",
    "STOP-MNL-006", "STOP-MNL-013", "STOP-MNL-015", "STOP-MNL-017", "STOP-MNL-022",
}
# 2. The 20 approved promotions: Google pin and OpenStreetMap agree, on the
#    route, in field order (full inventory audit).
PROMOTED_20 = {
    "STOP-VAL-018", "STOP-VAL-027", "STOP-CAL-011", "STOP-CAL-025", "STOP-MNL-004",
    "STOP-MNL-005", "STOP-MNL-007", "STOP-MNL-012", "STOP-MNL-014", "STOP-MNL-016",
    "STOP-VAL-016", "STOP-VAL-019", "STOP-VAL-023", "STOP-VAL-026", "STOP-VAL-028",
    "STOP-MAL-001", "STOP-MAL-005", "STOP-CAL-003", "STOP-CAL-006", "STOP-MNL-021",
}
# 3. The 2 approved high-confidence coordinate corrections.
CORRECTED = {"STOP-CAL-023": (14.636014, 120.982279),   # LRT R. Papa station
             "STOP-CAL-012": (14.647365, 120.983715)}   # Rizal Ave Ext x 7th Avenue
# 4. Google verification (cached Google Places evidence + OpenStreetMap).
GOOGLE_VERIFIED = {"STOP-MAL-004": (14.665623, 120.984195),   # MacArthur x Victoneta
                   "STOP-CAL-008": (14.654820, 120.984126)}   # SM City Grand Central
# 5. Road-only field entries resolved to the OpenStreetMap crossing with the
#    route road (on the route, inside the field-order window). Direction kept.
EVIDENCE_DERIVED = {
    "STOP-QC-003": ((14.624251, 120.982942), "Rizal Avenue / Cavite Street Intersection", "Cavite, Quezon City", (RM,)),
    "STOP-CAL-019": ((14.641766, 120.983473), "Rizal Avenue Extension / 3rd Avenue Intersection",
                     "3th Avenue West, Caloocan City", (MR, RM)),
    "STOP-MNL-019": ((14.607613, 120.984414), "Fugoso Street / Sulu Street Intersection", "Sulu, City of Manila", (MR,)),
}
ELIGIBLE = CONFIRMED_25 | PROMOTED_20 | set(CORRECTED) | set(GOOGLE_VERIFIED) | set(EVIDENCE_DERIVED)

AUDIT_EXCLUDED = {"STOP-MNL-020", "STOP-VAL-029", "STOP-MAL-002"}
# Medium-confidence corrections, still deferred (Google's evidence conflicts).
DEFERRED_CORRECTIONS = {"STOP-QC-002", "STOP-QC-005"}
ALIASES = {"STOP-CAL-005": "STOP-CAL-006"}                    # Araneta Square = Araneta Square Mall
# Shown incorrect by the audit, no approved replacement coordinate.
INCORRECT_NO_REPLACEMENT = {"STOP-VAL-014", "STOP-CAL-010", "STOP-CAL-022", "STOP-VAL-024"}
# REVIEW records that were explicitly NOT promoted (examples named in the approval).
NOT_PROMOTED = {"STOP-VAL-002", "STOP-CAL-009"}          # E. Pantaleon, McDonald's


def test_eligible_set_is_exactly_the_approved_52():
    assert len(ELIGIBLE) == 52
    assert not (CONFIRMED_25 & PROMOTED_20) and not (ELIGIBLE & AUDIT_EXCLUDED)
    assert {s.canonical_stop_id for s in csm.REGISTRY if s.eligible} == ELIGIBLE
    assert {s.canonical_stop_id for s in csm.CANDIDATES} == ELIGIBLE


def _row(sid):
    import csv
    return next(r for r in csv.DictReader(open(csm.REGISTRY_FILE, encoding="utf-8-sig", newline=""))
                if r["canonical_stop_id"] == sid)


@pytest.mark.parametrize("sid", sorted(PROMOTED_20))
def test_promoted_stop_is_verified_by_map_evidence_and_eligible(sid):
    r, s = _row(sid), next(s for s in csm.REGISTRY if s.canonical_stop_id == sid)
    assert s.eligible and r["verification_status"] == "VERIFIED"
    assert r["coordinate_source"] == "MANUALLY_VERIFIED"        # existing registry term
    assert "PROMOTED 2026-11-29" in r["verification_notes"]
    assert "not field verification" in r["verification_notes"]  # no field claim
    # A hotspot on the stop, in a direction it serves, is named after it.
    d = MR if s.direction in ("BOTH", MR) else RM
    m = name_hotspot(s.latitude, s.longitude, d, csm.CANDIDATES)
    assert (m.band, m.canonical_stop_id, m.physical_location_id) == (BAND_NAMED, sid, sid)


@pytest.mark.parametrize("sid", sorted(CORRECTED))
def test_corrected_stop_has_the_approved_coordinate_and_names(sid):
    r, s = _row(sid), next(s for s in csm.REGISTRY if s.canonical_stop_id == sid)
    assert (s.latitude, s.longitude) == CORRECTED[sid]
    assert s.eligible and r["verification_status"] == "VERIFIED"
    assert r["coordinate_source"] == "MANUALLY_VERIFIED"
    assert "COORDINATE CORRECTED 2026-11-29" in r["verification_notes"]
    assert "not field verification" in r["verification_notes"]
    m = name_hotspot(s.latitude, s.longitude, MR, csm.CANDIDATES)
    assert (m.band, m.canonical_stop_id, m.physical_location_id) == (BAND_NAMED, sid, sid)


@pytest.mark.parametrize("sid", sorted(DEFERRED_CORRECTIONS))
def test_deferred_medium_confidence_corrections_are_untouched_and_ineligible(sid):
    r, s = _row(sid), next(s for s in csm.REGISTRY if s.canonical_stop_id == sid)
    assert r["verification_status"] in ("REJECTED", "UNRESOLVED")
    assert not r["latitude"] and not r["longitude"]            # proposal NOT applied
    assert not s.eligible


@pytest.mark.parametrize("sid", sorted(INCORRECT_NO_REPLACEMENT | NOT_PROMOTED))
def test_unapproved_records_stay_ineligible(sid):
    s = next(s for s in csm.REGISTRY if s.canonical_stop_id == sid)
    assert s.verification_status != "VERIFIED" and not s.eligible
    assert sid not in {c.canonical_stop_id for c in csm.CANDIDATES}


def test_proposed_coordinates_never_name_a_hotspot():
    """A hotspot sitting exactly on a still-deferred proposal is not named after it."""
    for sid, (lat, lon) in {"STOP-QC-002": (14.626746, 120.983068),
                            "STOP-QC-005": (14.626909, 120.978543)}.items():
        for d in (MR, RM):
            assert name_hotspot(lat, lon, d, csm.CANDIDATES).canonical_stop_id != sid


@pytest.mark.parametrize("sid", sorted(GOOGLE_VERIFIED))
def test_google_verified_stop_has_its_coordinate_and_evidence(sid):
    r, s = _row(sid), next(s for s in csm.REGISTRY if s.canonical_stop_id == sid)
    assert (s.latitude, s.longitude) == GOOGLE_VERIFIED[sid]
    assert s.eligible and r["verification_status"] == "VERIFIED"
    assert r["coordinate_source"] == "MANUALLY_VERIFIED"
    notes = r["verification_notes"]
    assert "GOOGLE-VERIFIED 2026-11-29" in notes and "not field verification" in notes
    assert "ChIJ" in notes                                     # the Google place id is recorded
    for d in (MR, RM):                                          # both serve BOTH directions
        m = name_hotspot(s.latitude, s.longitude, d, csm.CANDIDATES)
        assert (m.band, m.canonical_stop_id, m.physical_location_id) == (BAND_NAMED, sid, sid)


@pytest.mark.parametrize("sid", sorted(EVIDENCE_DERIVED))
def test_evidence_derived_intersection_has_its_coordinate_name_and_direction(sid):
    (lat, lon), name, field_name, serves = EVIDENCE_DERIVED[sid]
    r, s = _row(sid), next(s for s in csm.REGISTRY if s.canonical_stop_id == sid)
    assert (s.latitude, s.longitude) == (lat, lon)
    assert s.eligible and r["verification_status"] == "VERIFIED"
    assert r["canonical_name"] == name and r["field_name"] == field_name   # field name kept
    assert r["kind"] == "intersection"
    assert (r["coordinate_source"], r["coordinate_confidence"]) == ("MANUALLY_VERIFIED", "MEDIUM")
    notes = r["verification_notes"]
    assert "EVIDENCE-DERIVED 2026-11-29" in notes and "not field verification" in notes
    assert notes.startswith("no stop point can be derived")                 # earlier notes kept
    for d in (MR, RM):
        m = name_hotspot(lat, lon, d, csm.CANDIDATES)
        if d in serves:
            assert (m.band, m.canonical_stop_id, m.physical_location_id) == (BAND_NAMED, sid, sid)
        else:                                                   # directional stop: other direction never
            assert m.canonical_stop_id != sid


@pytest.mark.parametrize("sid,coord", [("STOP-CAL-025", (14.631981, 120.980433))])
def test_reviewed_coordinate_is_kept_unchanged(sid, coord):
    """CAL-025 was reviewed against both OSM junction clusters and deliberately not moved."""
    s = next(s for s in csm.REGISTRY if s.canonical_stop_id == sid)
    assert (s.latitude, s.longitude) == coord and s.eligible
    assert "EVIDENCE-DERIVED 2026-11-29: reviewed" in _row(sid)["verification_notes"]


def test_asia_trust_bank_identity_finding_recorded_but_not_promoted():
    r, s = _row("STOP-CAL-013"), next(s for s in csm.REGISTRY if s.canonical_stop_id == "STOP-CAL-013")
    assert r["verification_status"] == "REVIEW" and not s.eligible and not r["latitude"]
    assert r["canonical_name"] == "Asia Trust Bank"                         # not renamed on inference
    assert "Asia United Bank" in r["verification_notes"]
    # a hotspot on the candidate pin is never named after it
    for d in (MR, RM):
        assert name_hotspot(14.647737, 120.983533, d, csm.CANDIDATES).canonical_stop_id != "STOP-CAL-013"


def test_grand_central_is_named_by_its_current_name_and_keeps_the_field_name():
    r = _row("STOP-CAL-008")
    assert r["canonical_name"] == "SM City Grand Central"
    assert r["field_name"].startswith("Ever Gotesco Grand Central")
    assert r["place_id"] == "ChIJFVTb9US1lzMRg1-iYFlUdiw"


@pytest.mark.parametrize("alias,target", sorted(ALIASES.items()))
def test_alias_is_not_a_separate_stop(alias, target):
    r, s = _row(alias), next(s for s in csm.REGISTRY if s.canonical_stop_id == alias)
    assert r["verification_status"] == "REJECTED" and not s.eligible
    assert ("ALIAS" in r["verification_notes"]) and (target in r["verification_notes"])
    t = next(s for s in csm.REGISTRY if s.canonical_stop_id == target)
    assert t.eligible                                           # the identity lives on the target
    m = name_hotspot(t.latitude, t.longitude, MR, csm.CANDIDATES)
    assert m.canonical_stop_id == target


def test_victoneta_no_longer_deferred_and_old_wrong_google_pin_unused():
    s = next(s for s in csm.REGISTRY if s.canonical_stop_id == "STOP-MAL-004")
    # the old selected Google result (place_id column) was ~900 m off the route
    assert _row("STOP-MAL-004")["place_id"] == "ChIJhQTN3Z62lzMRVNBXSkWGuAc"
    assert haversine_m(s.latitude, s.longitude, 14.665623, 120.984195) == 0.0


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
            assert m["label_source"] in (SOURCE_ROAD, "BETWEEN_VERIFIED_STOPS", SOURCE_GENERIC) and m["display_name"].strip()
            assert m["canonical_stop_id"] is None and m["physical_location_id"] is None
        assert m["display_name"].strip() and m["display_name"] != "Unnamed demand hotspot"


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
