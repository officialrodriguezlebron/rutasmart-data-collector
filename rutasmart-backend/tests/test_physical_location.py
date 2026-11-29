"""Shared physical identity across opposite directions (cases A-F).

A canonical stop id is the physical location identity: the registry holds one
row per physical place. A NAMED hotspot carries physical_location_id = that
id. Opposite-direction hotspots that share it are the same place but stay
separate analytical records. Nothing is ever merged across directions, no
centroid is moved, and no identity is inferred from proximity alone.
"""
import inspect
import math
from datetime import datetime, timedelta

import pytest
from sqlalchemy import insert

from app.analytics import canonical_stop_match as csm
from app.analytics.canonical_stop_match import (
    BAND_NAMED, BAND_NEAR, BAND_UNNAMED, CanonicalStop, candidates, name_hotspot,
    name_hotspots,
)
from app.analytics.corridor import EARTH_RADIUS_M, haversine_m
from app.models.gps_log import GPSLog, GPSQualityEnum
from app.models.trip import TripStatusEnum
from tests._sqlite import add_trip, sqlite_db

MR, RM = "MALANDAY-RECTO", "RECTO-MALANDAY"
LAT, LON = 14.700000, 120.970000


def north(lat, lon, metres):
    return lat + math.degrees(metres / EARTH_RADIUS_M), lon


def stop(sid, lat=LAT, lon=LON, direction="BOTH", excluded=""):
    return CanonicalStop(sid, "Stop %s" % sid, direction, lat, lon,
                         "GOOGLE_PLACES_VERIFIED", "VERIFIED", excluded_reason=excluded)


# ── Case A: same physical place, opposite directions ─────────────────────────

def test_case_a_opposite_directions_share_one_physical_identity():
    stops = candidates([stop("X")])
    mr = name_hotspot(*north(LAT, LON, 35), MR, stops)
    rm = name_hotspot(*north(LAT, LON, -42), RM, stops)
    assert (mr.band, rm.band) == (BAND_NAMED, BAND_NAMED)
    assert mr.physical_location_id == rm.physical_location_id == "X"
    # two separate labels with their own distances, nothing combined
    assert (mr.distance_m, rm.distance_m) == (35.0, 42.0)
    assert mr is not rm


def _dwell(db, trip_id, lat, lon, occupancy, start, n=30):
    """n near-stationary GOOD logs (sub-metre jitter, 3 s apart)."""
    rows = [dict(log_id="%s_%03d" % (trip_id, i), trip_id=trip_id, device_id="RS-TEST0001",
                 latitude=lat + (i % 3) * 2e-6, longitude=lon + (i % 2) * 2e-6,
                 accuracy=8.0, occupancy_count=occupancy, over_capacity_flag=False,
                 gps_quality_flag=GPSQualityEnum.GOOD,
                 timestamp=start + timedelta(seconds=3 * i), client_seq=i + 1)
            for i in range(n)]
    db.execute(insert(GPSLog), rows)
    db.commit()


@pytest.fixture
def two_direction_db():
    """One MR and one RM trip, each dwelling near STOP-VAL-005 (Mercury Drug,
    a verified BOTH stop), at different spots and with different occupancy."""
    s = next(s for s in csm.CANDIDATES if s.canonical_stop_id == "STOP-VAL-005")
    with sqlite_db() as (db, _):
        add_trip(db, "T-MR", status=TripStatusEnum.COMPLETED, direction=MR)
        add_trip(db, "T-RM", status=TripStatusEnum.COMPLETED, direction=RM)
        mr_pt, rm_pt = north(s.latitude, s.longitude, 35), north(s.latitude, s.longitude, -42)
        _dwell(db, "T-MR", *mr_pt, occupancy=10, start=datetime(2026, 11, 5, 1, 0))
        _dwell(db, "T-RM", *rm_pt, occupancy=20, start=datetime(2026, 11, 5, 3, 0))
        yield db, s, mr_pt, rm_pt


def _run(db, trip_ids):
    from app.routes.analytics_routes import run_merged_analytics
    return inspect.unwrap(run_merged_analytics)(
        request=None, trip_ids=trip_ids, eps_m=50.0, min_samples=5, db=db)


def test_case_a_end_to_end_shared_identity_separate_analytics(two_direction_db):
    db, s, mr_pt, rm_pt = two_direction_db
    mr = _run(db, "T-MR")["dbscan"]["clusters"]
    rm = _run(db, "T-RM")["dbscan"]["clusters"]
    assert len(mr) == len(rm) == 1
    a, b = mr[0], rm[0]
    # one shared physical identity
    assert a["canonical_stop_match"]["band"] == b["canonical_stop_match"]["band"] == BAND_NAMED
    assert a["canonical_stop_match"]["physical_location_id"] == \
           b["canonical_stop_match"]["physical_location_id"] == "STOP-VAL-005"
    # two separate analytical records: own centroid, own observations, own demand
    assert (a["centroid_lat"], a["centroid_lon"]) != (b["centroid_lat"], b["centroid_lon"])
    assert a["point_count"] == b["point_count"] == 30          # not 60: nothing merged
    assert (a["avg_occupancy"], a["max_occupancy"]) == (10.0, 10)
    assert (b["avg_occupancy"], b["max_occupancy"]) == (20.0, 20)
    assert a["load_factor_pct"] != b["load_factor_pct"]


# ── Case B: same route, genuinely different places ──────────────────────────

def test_case_b_different_places_get_different_identities():
    stops = candidates([stop("X"), stop("Y", *north(LAT, LON, 400))])
    mr = name_hotspot(*north(LAT, LON, 20), MR, stops)
    rm = name_hotspot(*north(LAT, LON, 410), RM, stops)
    assert (mr.physical_location_id, rm.physical_location_id) == ("X", "Y")


def test_case_b_proximity_alone_never_creates_an_identity():
    """Two opposite-direction hotspots 30 m apart with no verified stop nearby
    are NOT given a shared identity: none is inferred from proximity."""
    stops = candidates([stop("FAR", *north(LAT, LON, 2000))])
    mr = name_hotspot(LAT, LON, MR, stops)
    rm = name_hotspot(*north(LAT, LON, 30), RM, stops)
    assert mr.physical_location_id is None and rm.physical_location_id is None


def test_case_b_hotspots_180m_apart_are_not_the_same_place():
    """Each within 150 m of X but 180 m from each other: at most 'Near X',
    so neither claims to BE X and no identity is shared."""
    stops = candidates([stop("X")])
    mr = name_hotspot(*north(LAT, LON, 90), MR, stops)
    rm = name_hotspot(*north(LAT, LON, -90), RM, stops)
    assert (mr.band, rm.band) == (BAND_NEAR, BAND_NEAR)
    assert mr.physical_location_id is None and rm.physical_location_id is None


# ── Case C: more than 150 m from any verified stop ───────────────────────────

def test_case_c_beyond_150m_is_an_unnamed_demand_hotspot():
    m = name_hotspot(*north(LAT, LON, 151), MR, candidates([stop("X")]))
    assert m.band == BAND_UNNAMED and m.label_source in ("ROAD", "GENERIC")
    assert m.display_name.strip() and m.display_name != "Unnamed demand hotspot"
    assert m.physical_location_id is None and m.canonical_stop_id is None
    assert "No nearby field stop identified" not in m.display_name


# ── Case D: inaccurate canonical coordinate ──────────────────────────────────

def test_case_d_inaccurate_coordinate_is_not_forced_to_match():
    """A hotspot sitting exactly on an excluded (discrepant) coordinate is not
    named after it and gets no identity from it."""
    bad = stop("BAD", excluded="does not sit at the named junction")
    m = name_hotspot(LAT, LON, MR, candidates([bad]))
    assert m.band == BAND_UNNAMED and m.physical_location_id is None


def test_case_d_real_discrepancy_is_documented_not_corrected():
    s = next(s for s in csm.REGISTRY if s.canonical_stop_id == "STOP-MNL-020")
    assert not s.eligible and "292 m" in s.excluded_reason      # reported with evidence
    assert (s.latitude, s.longitude) == (14.607230, 120.985889)  # coordinate untouched
    m = name_hotspot(s.latitude, s.longitude, MR, csm.CANDIDATES)
    assert m.canonical_stop_id != "STOP-MNL-020"


# ── Case E: centroid legitimately offset from the stop ───────────────────────

def test_case_e_offset_centroid_is_kept_and_stop_is_only_the_reference(two_direction_db):
    db, s, mr_pt, _ = two_direction_db
    c = _run(db, "T-MR")["dbscan"]["clusters"][0]
    # The centroid is the mean of the trip's own points, ~35 m from the stop,
    # not the stop coordinate.
    assert haversine_m(c["centroid_lat"], c["centroid_lon"], *mr_pt) < 1.0
    assert haversine_m(c["centroid_lat"], c["centroid_lon"], s.latitude, s.longitude) > 30.0
    m = c["canonical_stop_match"]
    assert m["band"] == BAND_NAMED and m["physical_location_id"] == "STOP-VAL-005"
    assert "latitude" not in m and "longitude" not in m          # no stop coordinate leaks in


# ── Case F: near the same place, different centroids ─────────────────────────

def test_case_f_different_centroids_same_place_stay_separate():
    stops = candidates([stop("X")])
    mr_c, rm_c = north(LAT, LON, 20), north(LAT, LON, -50)       # 70 m apart
    mr = name_hotspot(*mr_c, MR, stops)
    rm = name_hotspot(*rm_c, RM, stops)
    assert mr.physical_location_id == rm.physical_location_id == "X"
    assert (mr.distance_m, rm.distance_m) == (20.0, 50.0)


# ── identity is only ever asserted for NAMED ─────────────────────────────────

def test_directional_stop_gives_no_identity_to_the_opposite_direction():
    stops = candidates([stop("MRONLY", direction=MR)])
    assert name_hotspot(LAT, LON, MR, stops).physical_location_id == "MRONLY"
    assert name_hotspot(LAT, LON, RM, stops).physical_location_id is None


def test_contested_and_tied_hotspots_carry_no_identity():
    stops = candidates([stop("X")])
    near, far = name_hotspots([north(LAT, LON, 20), north(LAT, LON, 60)], MR, stops)
    assert near.physical_location_id == "X"
    assert far.contested and far.physical_location_id is None
    tied = name_hotspot(LAT, LON, MR, candidates([stop("A", *north(LAT, LON, 30)),
                                                   stop("B", *north(LAT, LON, -33))]))
    assert tied.band == BAND_NEAR and tied.physical_location_id is None
