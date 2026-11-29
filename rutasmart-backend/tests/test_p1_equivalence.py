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
# publish now carries a slowapi limit (R2); call the endpoint below it.
new_publish = functools.partial(inspect.unwrap(new.publish_stop_zones), request=None)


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
    assert after == before
    assert before["clusters"], "fixture must produce clusters for the test to mean anything"


def test_publish_writes_identical_zones(real_db):
    def publish(fn):
        out = {}
        for d in DIRS:
            r = fn(route_id="MR-001", direction=d, db=real_db)
            out[d] = {k: v for k, v in r.items() if k != "published_at"}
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
        assert after == before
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
    assert n == 2                                 # completed trips + one bulk log query
