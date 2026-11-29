"""R9 equivalence: the bulk-loading ML random forest endpoint gives exactly
what the old one-query-per-trip endpoint gave, on the real coordinates.

Reference: tests/_legacy_ml_rf.py, the pre-R9 function copied verbatim
from git. Input: tests/_real_fixture.py (all 35,326 real corridor
coordinates, split into their 11 recording sessions), run through the real
trained model in models/rf_model.pkl. Compared:

  * the exact point sequence handed to DBSCAN (every field, in order);
  * the full response, field for field, with exact equality (no tolerance);
  * the number of SQL statements.
"""
import inspect

import pytest
from sqlalchemy import event

from app import database
from app.analytics import algorithms
from app.routes import ml_random_forest as new
from app.routes.ml_random_forest import RFRequest
from tests import _legacy_ml_rf as old
from tests._real_fixture import load_real_trips
from tests._sqlite import sqlite_db

pytestmark = pytest.mark.skipif(not new._MODEL_PATH.exists(), reason="no trained model file")

new_endpoint = inspect.unwrap(new.run_ml_random_forest)       # below the limiter

BODIES = [
    {},                                        # every COMPLETED trip
    {"direction": "MALANDAY-RECTO"},
    {"direction": "RECTO-MALANDAY"},
    {"direction": "NOT-A-DIRECTION"},          # falls through to every trip, as before
]


class _KeepOpen:
    """The legacy code opens its own SessionLocal() and closes it; hand it the
    test session and ignore the close so both versions read the same data."""
    def __init__(self, session):
        self._s = session

    def __getattr__(self, name):
        return getattr(self._s, name)

    def close(self):
        pass


@pytest.fixture(scope="module")
def real_db():
    with sqlite_db() as (session, _):
        session.trip_ids = load_real_trips(session)
        assert len(session.trip_ids) >= 4
        yield session


@pytest.fixture
def legacy(real_db, monkeypatch):
    monkeypatch.setattr(database, "SessionLocal", lambda: _KeepOpen(real_db))
    return lambda body: old.run_ml_random_forest(RFRequest(**body))


def run_new(db, body):
    return new_endpoint(request=None, body=RFRequest(**body), db=db)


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


def dbscan_inputs(monkeypatch, fn):
    """The exact points each version hands to DBSCAN, every field, in order."""
    captured = []
    real = algorithms.run_dbscan

    def spy(points, *a, **k):
        captured.append([tuple(vars(p).items()) if hasattr(p, "__dict__") else
                         tuple(getattr(p, f) for f in p.__dataclass_fields__)
                         for p in points])
        return real(points, *a, **k)

    monkeypatch.setattr(algorithms, "run_dbscan", spy)
    result = fn()
    monkeypatch.setattr(algorithms, "run_dbscan", real)
    return result, captured


@pytest.mark.parametrize("body", BODIES, ids=lambda b: b.get("direction", "all"))
def test_same_points_same_order_same_result(real_db, legacy, monkeypatch, body):
    before, pts_old = dbscan_inputs(monkeypatch, lambda: legacy(body))
    after, pts_new = dbscan_inputs(monkeypatch, lambda: run_new(real_db, body))
    assert pts_new == pts_old                          # identical DBSCAN input
    assert len(pts_old[0]) > 1000
    assert after.model_dump() == before.model_dump()   # exact, every field
    assert before.rf_clusters_out > 0, "fixture must keep clusters for this to mean anything"


@pytest.mark.parametrize("pick", [0, -1])
def test_single_trip_matches(real_db, legacy, pick):
    body = {"trip_id": real_db.trip_ids[pick]}
    assert run_new(real_db, body).model_dump() == legacy(body).model_dump()


def test_errors_match(real_db, legacy):
    body = {"trip_id": "NO-SUCH-TRIP"}
    with pytest.raises(Exception) as e_old:
        legacy(body)
    with pytest.raises(Exception) as e_new:
        run_new(real_db, body)
    assert (e_new.value.status_code, e_new.value.detail) == \
           (e_old.value.status_code, e_old.value.detail) == \
           (404, "No COMPLETED trips found for the given filter.")


def test_query_count_drops_to_two(real_db, legacy):
    _, n_old = count_statements(real_db, lambda: legacy({}))
    _, n_new = count_statements(real_db, lambda: run_new(real_db, {}))
    assert n_old == 1 + len(real_db.trip_ids)          # trips + one per trip
    assert n_new == 2                                  # trips + one bulk log query
