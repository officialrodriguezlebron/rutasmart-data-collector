"""POST /log/batch — validation, bulk insert, idempotent retries.

Handler-level tests against in-memory SQLite (tests/_sqlite.py). The slowapi
wrappers are bypassed with inspect.unwrap; rate limiting is covered in
test_rate_limit.py.
"""
import inspect
from datetime import datetime

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import OperationalError

from app.models.gps_log import GPSLog
from app.models.trip import TripStatusEnum
from app.routes import gps_routes
from app.routes.gps_routes import create_gps_log, create_gps_log_batch
from app.schemas.gps_schema import GPSBatchCreate, GPSLogCreate
from tests._sqlite import add_trip, sqlite_db

TRIP = "2026-11-28_TESTJEEP_MALANDAY-RECTO_batch"
OTHER = "2026-11-28_TESTJEEP_MALANDAY-RECTO_single"

batch_handler = inspect.unwrap(create_gps_log_batch)
single_handler = inspect.unwrap(create_gps_log)


def point(seq, trip=TRIP, **over):
    p = {"trip_id": trip, "device_id": "RS-TEST0001",
         "latitude": 14.7187 - seq * 0.0001, "longitude": 120.9570,
         "accuracy": 8.0 + (seq % 5) * 12, "occupancy_count": seq % 40,
         "gps_timestamp": 1793811439000 + seq * 3000, "client_seq": seq}
    p.update(over)
    return p


def send(db, logs):
    return batch_handler(request=None, batch=GPSBatchCreate(logs=logs), db=db)


def rows(db, trip=TRIP):
    return db.query(GPSLog).filter(GPSLog.trip_id == trip).order_by(GPSLog.client_seq).all()


@pytest.fixture
def db():
    with sqlite_db() as (session, Session):
        add_trip(session, TRIP)
        add_trip(session, OTHER)
        session._factory = Session
        yield session


# ── valid batch ──────────────────────────────────────────────────────────────

def test_valid_batch_is_stored_in_one_pass(db):
    r = send(db, [point(s) for s in range(1, 21)])
    assert (r.received, r.accepted, r.rejected, r.duplicate) == (20, 20, 0, 0)
    assert [x.status for x in r.results] == ["accepted"] * 20
    assert len(rows(db)) == 20
    assert all(x.log_id for x in r.results)


def test_batch_rows_match_single_endpoint_rows(db):
    """Equivalence: every derived and preserved field is what POST /log/ stores."""
    payloads = [point(s) for s in range(1, 13)] + [
        point(13, latitude=14.80),                    # out of corridor -> POOR
        point(14, occupancy_count=40),                # over capacity
        point(15, accuracy=55.0),                     # POOR by accuracy
        point(16, client_online_event_at="2026-11-28T01:02:03Z"),
    ]
    send(db, payloads)
    for p in payloads:
        single_handler(request=None, log=GPSLogCreate(**dict(p, trip_id=OTHER)), db=db)

    fields = ("device_id", "latitude", "longitude", "accuracy", "occupancy_count",
              "over_capacity_flag", "gps_quality_flag", "gps_timestamp", "client_seq",
              "client_online_event_at")
    a = [[getattr(r, f) for f in fields] for r in rows(db, TRIP)]
    b = [[getattr(r, f) for f in fields] for r in rows(db, OTHER)]
    assert a == b
    assert len(a) == 16


def test_server_timestamps_are_per_record_and_in_order(db):
    send(db, [point(s) for s in range(1, 30)])
    ts = [r.timestamp for r in rows(db)]
    assert ts == sorted(ts)
    assert len(set(ts)) > 1 or len(ts) == 1      # never one stamp for the whole batch


# ── invalid points and partial acceptance ───────────────────────────────────

def test_invalid_point_rejected_neighbours_accepted(db):
    r = send(db, [point(1), point(2, accuracy=0), point(3, latitude="north"), point(4)])
    assert [x.status for x in r.results] == ["accepted", "rejected", "rejected", "accepted"]
    assert "accuracy" in r.results[1].reason
    assert len(rows(db)) == 2


def test_partial_acceptance_reasons(db):
    add_trip(db, "ENDED", status=TripStatusEnum.COMPLETED)
    logs = [point(1), point(2, trip="NO-SUCH-TRIP"), point(3, trip="ENDED"),
            point(4, client_seq=None), "not an object", point(5, device_id="   ")]
    r = send(db, logs)
    assert [x.status for x in r.results] == [
        "accepted", "rejected", "rejected", "rejected", "rejected", "rejected"]
    assert r.results[1].reason == "Trip not found"
    assert "not ACTIVE" in r.results[2].reason
    assert "client_seq" in r.results[3].reason
    assert (r.accepted, r.rejected) == (1, 5)


def test_oversized_batch_is_refused(db, monkeypatch):
    monkeypatch.setattr(gps_routes, "GPS_BATCH_MAX_SIZE", 5)
    with pytest.raises(HTTPException) as e:
        send(db, [point(s) for s in range(1, 7)])
    assert e.value.status_code == 413
    assert rows(db) == []


# ── idempotency ──────────────────────────────────────────────────────────────

def test_same_batch_twice_does_not_duplicate(db):
    batch = [point(s) for s in range(1, 11)]
    first = send(db, batch)
    second = send(db, batch)
    assert first.accepted == 10
    assert (second.accepted, second.duplicate) == (0, 10)
    assert [x.log_id for x in second.results] == [x.log_id for x in first.results]
    assert len(rows(db)) == 10


def test_retry_after_lost_response_is_safe(db):
    """Server stored the batch but the response never arrived (timeout)."""
    batch = [point(s) for s in range(1, 6)]
    send(db, batch)                     # response "lost"
    retry = send(db, batch)             # client retries the identical batch
    assert retry.duplicate == 5 and retry.accepted == 0
    assert len(rows(db)) == 5


def test_partial_failure_can_be_retried(db, monkeypatch):
    """A transient DB failure stores nothing; the retry stores everything once."""
    real_commit = db.commit
    calls = {"n": 0}

    def failing_commit():
        calls["n"] += 1
        if calls["n"] == 1:
            raise OperationalError("COMMIT", {}, Exception("connection reset"))
        return real_commit()

    monkeypatch.setattr(db, "commit", failing_commit)
    batch = [point(s) for s in range(1, 8)]
    first = send(db, batch)
    assert first.retryable == 7 and first.accepted == 0
    assert rows(db) == []

    second = send(db, batch)
    assert second.accepted == 7
    assert len(rows(db)) == 7


def test_accepted_records_never_inserted_twice(db):
    send(db, [point(s) for s in range(1, 6)])                 # 1..5 stored
    mixed = [point(s) for s in range(3, 9)]                   # 3..5 again + 6..8 new
    r = send(db, mixed)
    assert [x.status for x in r.results] == ["duplicate"] * 3 + ["accepted"] * 3
    assert [x.client_seq for x in rows(db)] == list(range(1, 9))


def test_repeat_inside_one_batch_is_stored_once(db):
    r = send(db, [point(1), point(1), point(2)])
    assert [x.status for x in r.results] == ["accepted", "duplicate", "accepted"]
    assert r.results[1].log_id == r.results[0].log_id
    assert len(rows(db)) == 2


def test_sequence_collision_is_reported_not_merged(db):
    """Same (trip, seq) but a different reading: never silently dropped as a replay."""
    send(db, [point(1)])
    r = send(db, [point(1, latitude=14.70, gps_timestamp=1793811999999)])
    assert r.results[0].status == "conflict"
    assert r.conflict == 1
    stored = rows(db)
    assert len(stored) == 1 and stored[0].latitude == point(1)["latitude"]


def test_concurrent_insert_race_resolves_without_duplicates(db, monkeypatch):
    """Another upload stores seq 2 between the pre-check and the bulk insert."""
    real_execute = db.execute
    raced = {"done": False}

    def racing_execute(stmt, *args, **kwargs):
        if raced["done"] or not str(stmt).lstrip().upper().startswith("INSERT"):
            return real_execute(stmt, *args, **kwargs)
        raced["done"] = True
        other = db._factory()
        p = point(2)
        other.add(GPSLog(log_id="RACE", trip_id=TRIP, device_id=p["device_id"],
                         latitude=p["latitude"], longitude=p["longitude"],
                         accuracy=p["accuracy"], occupancy_count=p["occupancy_count"],
                         over_capacity_flag=False, gps_quality_flag="GOOD",
                         gps_timestamp=gps_routes._gps_ts(GPSLogCreate(**p)),
                         client_seq=2, timestamp=datetime(2026, 11, 28)))
        other.commit()
        other.close()
        return real_execute(stmt, *args, **kwargs)

    monkeypatch.setattr(db, "execute", racing_execute)
    r = send(db, [point(1), point(2), point(3)])
    assert [x.status for x in r.results] == ["accepted", "duplicate", "accepted"]
    assert r.results[1].log_id == "RACE"
    assert [x.client_seq for x in rows(db)] == [1, 2, 3]
