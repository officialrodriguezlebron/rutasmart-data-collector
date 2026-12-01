"""P1 equivalence: the bulk-loading endpoints return exactly what the old
per-query implementations returned, on the real corridor coordinates.

Reference: tests/_legacy_stop_zones.py, the pre-P1 functions copied
verbatim. Input: tests/_real_fixture.py (35,326 real coordinates split into
their recording sessions). Both run against the same in-memory SQLite
database; nothing touches PostgreSQL or the network.
"""
import functools
import inspect

import pytest
from sqlalchemy import event

from app.models.published_stop_zone import PublishedStopZone
from app.routes import stop_zone_routes as new
from tests import _legacy_stop_zones as old
from tests._real_fixture import load_real_trips
from tests._sqlite import sqlite_db

DIRS = ["MALANDAY-RECTO", "RECTO-MALANDAY"]

new_preview = inspect.unwrap(new.preview_stop_zones)          # no cache, no limiter
new_recs = inspect.unwrap(new.get_stop_zone_recommendations)
new_actions = inspect.unwrap(new.get_action_items)
# publish now carries a slowapi limit (R2); call the endpoint below it. It
# publishes only the reviewed preview, so pass that preview's fingerprint.
_publish = functools.partial(inspect.unwrap(new.publish_stop_zones), request=None)


def new_publish(route_id, direction, db):
    fp = new_preview(request=None, route_id=route_id, direction=direction, db=db)["fingerprint"]
    return _publish(route_id=route_id, direction=direction, expected_fingerprint=fp, db=db)


# Keys the preview added on top of the legacy result (support, checks, the
# comparison with what is live, eligibility, fingerprint). The legacy keys
# and their values must be unchanged.
_ADDED_ZONE_KEYS = {"name", "canonical_stop_match", "rank", "lat", "lon", "cluster_type",
                    "offset_from_route_m", "trip_count", "trip_share", "visit_count",
                    "readings_per_visit", "blocking", "warnings"}


@pytest.fixture(scope="module")
def real_db():
    with sqlite_db() as (session, _):
        ids = load_real_trips(session)
        assert len(ids) >= 4
        yield session


def zone_rows(db):
    cols = [c.key for c in PublishedStopZone.__table__.columns
            if c.key not in ("id", "published_at")]
    return [tuple(getattr(z, c) for c in cols)
            for z in db.query(PublishedStopZone)
                       .order_by(PublishedStopZone.direction, PublishedStopZone.rank).all()]


def count_statements(db, fn):
    seen = []
    engine = db.get_bind()
    listener = lambda *a, **k: seen.append(1)
    event.listen(engine, "before_cursor_execute", listener)
    try:
        result = fn()
    finally:
        event.remove(engine, "before_cursor_execute", listener)
    return result, len(seen)


@pytest.mark.parametrize("direction", DIRS)
def test_preview_matches_per_trip_implementation(real_db, direction):
    before = old.preview_stop_zones(route_id="MR-001", direction=direction, db=real_db)
    after = new_preview(request=None, route_id="MR-001", direction=direction, db=real_db)
    # Identical analytics; the only addition is each zone's name from the
    # canonical matcher, at the position the zone would be published at.
    strip = lambda z: {k: v for k, v in z.items() if k not in _ADDED_ZONE_KEYS}
    assert [strip(z) for z in after["clusters"]] == before["clusters"]
    assert {k: after[k] for k in before if k != "clusters"} ==         {k: v for k, v in before.items() if k != "clusters"}
    assert [z["rank"] for z in after["clusters"]] == list(range(1, len(before["clusters"]) + 1))
    from app.analytics.canonical_stop_match import CANDIDATES, name_hotspots
    want = name_hotspots([(z["centroid_lat"], z["centroid_lon"]) for z in after["clusters"]], direction, CANDIDATES)
    assert [z["name"] for z in after["clusters"]] == [m.display_name for m in want]
    assert before["clusters"], "fixture must produce clusters for the test to mean anything"


def test_publish_writes_identical_zones(real_db):
    def publish(fn):
        out = {}
        for d in DIRS:
            r = fn(route_id="MR-001", direction=d, db=real_db)
            # publish now also returns its fingerprint, the eligibility rule
            # and the replaced publication (rollback); the rest is unchanged.
            out[d] = {k: v for k, v in r.items()
                      if k not in ("published_at", "fingerprint", "eligibility", "replaced_snapshot")}
        return out, zone_rows(real_db)

    before = publish(old.publish_stop_zones)
    after = publish(new_publish)
    assert after == before
    assert len(before[1]) > 0


def test_recommendations_match(real_db):
    new_publish(route_id="MR-001", direction=DIRS[0], db=real_db)
    new_publish(route_id="MR-001", direction=DIRS[1], db=real_db)
    for d in DIRS:
        before = old.get_stop_zone_recommendations(route_id="MR-001", direction=d, db=real_db)
        after = new_recs(request=None, route_id="MR-001", direction=d, db=real_db)
        # Every analytical field is unchanged. Only the display NAME moved
        # from the 70-stop evaluation ground truth to the canonical matcher
        # every map uses (docs/HOTSPOT_COORDINATE_AUDIT.md section 13);
        # nearest_gt_name still reports the evaluation stop.
        label = lambda z: {k: v for k, v in z.items() if k not in ("name", "canonical_stop_match")}
        assert [label(z) for z in after["zones"]] == [label(z) for z in before["zones"]]
        assert {k: v for k, v in after.items() if k != "zones"} == \
               {k: v for k, v in before.items() if k != "zones"}
        for z in after["zones"]:
            assert z["name"] == z["canonical_stop_match"]["display_name"] and z["name"].strip()
        assert before["zones"]


def test_action_items_match_and_stop_scaling(real_db):
    new_publish(route_id="MR-001", direction=DIRS[0], db=real_db)
    new_publish(route_id="MR-001", direction=DIRS[1], db=real_db)
    before, n_old = count_statements(real_db, lambda: old.get_action_items(db=real_db))
    after, n_new = count_statements(real_db, lambda: new_actions(request=None, db=real_db))
    strip = lambda r: {k: v for k, v in r.items() if k != "generated_at"}
    assert strip(after) == strip(before)
    assert n_new <= 5, n_new                      # trips, zones x2, load factor, points
    assert n_new < n_old


def test_preview_issues_a_fixed_number_of_queries(real_db):
    _, n = count_statements(real_db, lambda: new_preview(
        request=None, route_id="MR-001", direction=DIRS[0], db=real_db))
    # completed trips + one bulk log query + the live zones it is compared with
    assert n == 3


# ── Stop zone names come from the same matcher as every hotspot map ──────────

@pytest.mark.parametrize("d", DIRS)
def test_stop_zone_names_equal_hotspot_names_for_the_same_place(real_db, d):
    from app.analytics.canonical_stop_match import CANDIDATES, name_hotspots
    new_publish(route_id="MR-001", direction=d, db=real_db)
    recs = new_recs(request=None, route_id="MR-001", direction=d, db=real_db)["zones"]
    pub = new.get_public_stop_zones(route_id="MR-001", direction=d, db=real_db)["stop_zones"]
    pts = [(z["centroid_lat"], z["centroid_lon"]) for z in recs]
    want = [m.to_dict() for m in name_hotspots(pts, d, CANDIDATES)]
    assert [z["canonical_stop_match"] for z in recs] == want
    assert [z["name"] for z in pub] == [z["name"] for z in recs]          # public == admin
    for z in recs + pub:
        assert z["name"].strip() and z["name"] != "Unnamed demand hotspot"
        assert not z["name"].lower().startswith(("near near", "new area near"))
        m = z["canonical_stop_match"]
        if m["physical_location_id"]:                # identity only on its own direction
            s = next(s for s in CANDIDATES if s.canonical_stop_id == m["physical_location_id"])
            assert s.serves(d)
