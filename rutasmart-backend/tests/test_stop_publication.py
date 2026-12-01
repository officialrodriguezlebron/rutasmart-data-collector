"""Stop-zone publication: eligibility, candidate checks, spatial comparison,
preview-versus-published consistency (fingerprint), and a tested rollback
(snapshot and restore), including the committed production snapshots."""
import copy
import inspect
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.analytics import route_geometry as g, stop_publication as pub
from app.models.published_stop_zone import PublishedStopZone
from app.models.trip import Trip, TripStatusEnum
from app.routes import stop_zone_routes as r
from tests._real_fixture import load_real_trips
from tests._sqlite import sqlite_db

DIRS = ("MALANDAY-RECTO", "RECTO-MALANDAY")
preview = inspect.unwrap(r.preview_stop_zones)
publish = inspect.unwrap(r.publish_stop_zones)
restore = inspect.unwrap(r.restore_stop_zones)
snapshot = r.snapshot_stop_zones
public = r.get_public_stop_zones
SNAPSHOTS = Path(__file__).resolve().parents[2] / "docs" / "stop_publication"


@pytest.fixture()
def db():
    with sqlite_db() as (session, _):
        load_real_trips(session)
        yield session


def _publish(db, d):
    fp = preview(request=None, route_id="MR-001", direction=d, db=db)["fingerprint"]
    return publish(request=None, route_id="MR-001", direction=d, expected_fingerprint=fp, db=db)


def _rows(db, d):
    return [(z.rank, z.lat, z.lon, z.point_count, z.published_at)
            for z in db.query(PublishedStopZone).filter_by(direction=d).order_by(PublishedStopZone.rank)]


# ── eligibility and what the preview reports ────────────────────────────────

def test_preview_documents_eligibility_and_uses_every_eligible_trip(db):
    for d in DIRS:
        p = preview(request=None, route_id="MR-001", direction=d, db=db)
        n = db.query(Trip).filter_by(direction=d, status=TripStatusEnum.COMPLETED).count()
        assert p["eligibility"]["trips_eligible"] == p["trips_analyzed"] == n
        assert p["eligibility"]["sample"] is False and p["eligibility"]["coverage"] == "all eligible trips"
        assert p["settings"]["eps_m"] == 30.0 and p["settings"]["min_samples"] == 20
        assert p["geometry_version"] == g.VERSION and len(p["fingerprint"]) == 64
        for c in p["clusters"]:
            assert c["cluster_type"] == "TRUE_STOP"
            assert 1 <= c["trip_count"] <= n and c["visit_count"] >= c["trip_count"]
            # the coordinate publish would store lies on the approved line
            assert pub.match_to_corridor(c["lat"], c["lon"], d)[2] < 0.05


def test_active_trips_are_not_eligible(db):
    d = DIRS[0]
    before = preview(request=None, route_id="MR-001", direction=d, db=db)
    t = db.query(Trip).filter_by(direction=d).first()
    t.status = TripStatusEnum.ACTIVE
    db.commit()
    after = preview(request=None, route_id="MR-001", direction=d, db=db)
    assert after["eligibility"]["trips_eligible"] == before["eligibility"]["trips_eligible"] - 1
    assert after["fingerprint"] != before["fingerprint"]


# ── candidate checks ────────────────────────────────────────────────────────

def _cluster(lat, lon, trips=5, points=300, visits=None):
    return SimpleNamespace(centroid_lat=lat, centroid_lon=lon, point_count=points,
                           trip_ids=["t%d" % i for i in range(trips)], visit_count=visits or trips,
                           cluster_type="TRUE_STOP", cluster_id=0)


def test_checks_block_off_route_and_single_trip_candidates_and_warn_on_layovers():
    line = g.line("MALANDAY-RECTO")
    mid = line[len(line) // 2]
    ok, off, single, layover, terminal = pub.assess([
        _cluster(*mid),
        _cluster(mid[0], mid[1] + 0.002),                  # ~215 m east of the line
        _cluster(*line[30], trips=1),
        _cluster(*line[60], points=5000, visits=5),        # 1000 readings per visit
        _cluster(*line[-1]),
    ], "MALANDAY-RECTO", trips_used=10)
    assert ok["blocking"] == [] and ok["warnings"] == []
    assert off["blocking"] and "approved route line" in off["blocking"][0]
    assert single["blocking"] and "1 trip" in single["blocking"][0]
    assert layover["blocking"] == [] and any("long dwell" in w for w in layover["warnings"])
    assert any("route end" in w for w in terminal["warnings"])


# ── spatial comparison ──────────────────────────────────────────────────────

def test_comparison_matches_one_to_one_and_reports_movement():
    live = [{"rank": 1, "lat": 14.6500, "lon": 120.9830, "name": "A"},
            {"rank": 2, "lat": 14.6600, "lon": 120.9840, "name": "B"},
            {"rank": 3, "lat": 14.7000, "lon": 120.9620, "name": "C"}]
    new = [{"rank": 1, "lat": 14.65001, "lon": 120.9830, "name": "A"},     # 1 m
           {"rank": 2, "lat": 14.66030, "lon": 120.9840, "name": "B'"},    # 33 m
           {"rank": 3, "lat": 14.6200, "lon": 120.9800, "name": "D"},
           {"rank": 4, "lat": 14.65003, "lon": 120.9830, "name": "A2"}]   # near A, but A is taken
    c = pub.compare(live, new)
    assert [e["proposed"]["name"] for e in c["retained"]] == ["A"]
    assert [(e["proposed"]["name"], round(e["moved_m"])) for e in c["moved"]] == [("B'", 33)]
    assert sorted(z["name"] for z in c["new"]) == ["A2", "D"]
    assert [z["name"] for z in c["removed"]] == ["C"]


# ── preview versus published ────────────────────────────────────────────────

def test_publish_requires_the_reviewed_preview(db):
    d = DIRS[0]
    with pytest.raises(HTTPException) as e:
        publish(request=None, route_id="MR-001", direction=d, expected_fingerprint=None, db=db)
    assert e.value.status_code == 428
    with pytest.raises(HTTPException) as e:
        publish(request=None, route_id="MR-001", direction=d, expected_fingerprint="0" * 64, db=db)
    assert e.value.status_code == 409
    assert _rows(db, d) == []                                    # nothing written


def test_new_data_after_the_preview_refuses_the_publish(db):
    d = DIRS[0]
    fp = preview(request=None, route_id="MR-001", direction=d, db=db)["fingerprint"]
    t = db.query(Trip).filter_by(direction=d).first()
    t.status = TripStatusEnum.ACTIVE
    db.commit()
    with pytest.raises(HTTPException) as e:
        publish(request=None, route_id="MR-001", direction=d, expected_fingerprint=fp, db=db)
    assert e.value.status_code == 409 and "changed since the preview" in e.value.detail


def test_published_records_equal_the_approved_preview_and_the_other_direction_is_untouched(db):
    other = _publish(db, DIRS[1])
    other_rows = _rows(db, DIRS[1])
    p = preview(request=None, route_id="MR-001", direction=DIRS[0], db=db)
    out = publish(request=None, route_id="MR-001", direction=DIRS[0], expected_fingerprint=p["fingerprint"], db=db)
    assert out["fingerprint"] == p["fingerprint"] and out["replaced_snapshot"] is None
    stored = db.query(PublishedStopZone).filter_by(direction=DIRS[0]).order_by(PublishedStopZone.rank).all()
    keys = ("rank", "cluster_id", "lat", "lon", "point_count", "demand_tier", "avg_occupancy",
            "peak_period", "load_factor_pct", "color")
    assert [tuple(getattr(z, k) for k in keys) for z in stored] == [tuple(c[k] for k in keys) for c in p["clusters"]]
    assert _rows(db, DIRS[1]) == other_rows and other["published"]
    # the passenger endpoint serves exactly these, with the real settings and an honest basis
    pubd = public(route_id="MR-001", direction=DIRS[0], db=db)
    assert [(z["lat"], z["lon"], z["rank"]) for z in pubd["stop_zones"]] == [(c["lat"], c["lon"], c["rank"]) for c in p["clusters"]]
    assert [z["name"] for z in pubd["stop_zones"]] == [c["name"] for c in p["clusters"]]
    assert pubd["parameters"] == {"eps_m": 30.0, "min_samples": 20}
    assert "not counted boardings" in pubd["basis"].lower()


def test_blocking_candidates_stop_the_publish(db):
    d = DIRS[0]
    keep = db.query(Trip).filter_by(direction=d).first().trip_id
    for t in db.query(Trip).filter(Trip.direction == d, Trip.trip_id != keep):
        t.status = TripStatusEnum.ACTIVE                           # one completed trip left
    db.commit()
    p = preview(request=None, route_id="MR-001", direction=d, db=db)
    assert p["publishable"] is False and p["blocking_count"] == len(p["clusters"]) > 0
    with pytest.raises(HTTPException) as e:
        publish(request=None, route_id="MR-001", direction=d, expected_fingerprint=p["fingerprint"], db=db)
    assert e.value.status_code == 409 and "fail the checks" in e.value.detail
    assert _rows(db, d) == []


# ── rollback ────────────────────────────────────────────────────────────────

def test_snapshot_and_restore_round_trip(db):
    d = DIRS[0]
    _publish(db, d)
    original = _rows(db, d)
    snap = snapshot(route_id="MR-001", direction=d, db=db)
    assert snap["zone_count"] == len(original) and len(snap["checksum"]) == 64
    json.loads(json.dumps(snap))                                  # a plain JSON file

    # new data, a new publication replaces it ...
    t = db.query(Trip).filter_by(direction=d).first()
    t.status = TripStatusEnum.ACTIVE
    db.commit()
    out = _publish(db, d)
    assert out["replaced_snapshot"]["zones"] == snap["zones"]     # the publish hands back the rollback
    assert _rows(db, d) != original

    # ... and the snapshot puts the old one back exactly, publish time included
    res = restore(request=None, route_id="MR-001", direction=d,
                  body={"confirm_direction": d, "snapshot": snap}, db=db)
    assert res["restored"] and res["stop_zones"] == len(original)
    assert _rows(db, d) == original


def test_restore_refuses_altered_misdirected_or_unconfirmed_snapshots(db):
    d = DIRS[0]
    _publish(db, d)
    snap = snapshot(route_id="MR-001", direction=d, db=db)
    before = _rows(db, d)

    def attempt(s, confirm=d, direction=d):
        with pytest.raises(HTTPException) as e:
            restore(request=None, route_id="MR-001", direction=direction,
                    body={"confirm_direction": confirm, "snapshot": s}, db=db)
        return e.value

    edited = copy.deepcopy(snap)
    edited["zones"][0]["lat"] += 0.001
    assert "checksum" in attempt(edited).detail
    invented = copy.deepcopy(edited)                              # checksum recomputed: still off the line
    invented["checksum"] = pub._checksum("MR-001", d, invented["zones"])
    assert "off the approved route line" in attempt(invented).detail
    assert attempt(snap, confirm="RECTO-MALANDAY").status_code == 409
    assert attempt(snap, direction="RECTO-MALANDAY", confirm="RECTO-MALANDAY").status_code == 422
    assert _rows(db, d) == before


@pytest.mark.parametrize("direction", DIRS)
def test_committed_production_snapshots_are_restorable(db, direction):
    """docs/stop_publication holds the live production publication of
    2026-06-16, taken before any re-publish. It validates and restores."""
    f = SNAPSHOTS / f"MR-001_{direction}_published-2026-06-16.snapshot.json"
    snap = json.loads(f.read_text(encoding="utf-8"))
    zones = pub.validate_snapshot(snap, "MR-001", direction)
    assert len(zones) == {"MALANDAY-RECTO": 18, "RECTO-MALANDAY": 20}[direction]
    restore(request=None, route_id="MR-001", direction=direction,
            body={"confirm_direction": direction, "snapshot": snap}, db=db)
    out = public(route_id="MR-001", direction=direction, db=db)
    assert out["published_at"] == zones[0]["published_at"]
    assert [(z["lat"], z["lon"], z["rank"], z["point_count"]) for z in out["stop_zones"]] == \
        [(z["lat"], z["lon"], z["rank"], z["point_count"]) for z in zones]


def test_a_snapshot_that_went_through_a_browser_still_restores(db):
    """JavaScript writes 12.0 as 12; the downloaded file must still restore."""
    d = DIRS[0]
    _publish(db, d)
    original = _rows(db, d)
    snap = snapshot(route_id="MR-001", direction=d, db=db)

    def js(v):
        if isinstance(v, float) and v.is_integer():
            return int(v)
        if isinstance(v, dict):
            return {k: js(x) for k, x in v.items()}
        if isinstance(v, list):
            return [js(x) for x in v]
        return v
    browser = js(json.loads(json.dumps(snap)))
    browser["zones"][0]["load_factor_pct"] = js(float(round(snap["zones"][0]["load_factor_pct"])))
    snap["zones"][0]["load_factor_pct"] = float(round(snap["zones"][0]["load_factor_pct"]))
    snap["checksum"] = browser["checksum"] = pub._checksum("MR-001", d, snap["zones"])
    assert isinstance(browser["zones"][0]["load_factor_pct"], int)    # as a browser writes it
    restore(request=None, route_id="MR-001", direction=d, body={"confirm_direction": d, "snapshot": browser}, db=db)
    assert [row[:4] for row in _rows(db, d)] == [row[:4] for row in original]
