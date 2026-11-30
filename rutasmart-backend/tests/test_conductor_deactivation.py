"""Removing a conductor's access: login and existing tokens refused, history
untouched, wrong confirmation changes nothing, other accounts unaffected."""
import inspect
from datetime import datetime, timedelta

import pytest
from fastapi import HTTPException

from app.database import get_db
from app.models.gps_log import GPSLog
from app.models.trip import Trip, TripStatusEnum
from app.models.user import User, UserRole
from app.security import create_token
from tests._sqlite import sqlite_db


def conductor(db, uid, emp, jeep, name, pin="1234"):
    u = User(user_id=uid, role=UserRole.CONDUCTOR, employee_id=emp, jeep_code=jeep,
             display_name=name, is_active=True, created_at=datetime(2026, 5, 10))
    u.set_pin(pin)
    db.add(u)


def trip_with_logs(db, tid, jeep, n):
    t0 = datetime(2026, 5, 20, 1, 0)
    db.add(Trip(trip_id=tid, route_id="MR-001", direction="MALANDAY-RECTO", recorder_id="RS-DEVICE01",
                jeep_code=jeep, official_capacity=26, starting_occupancy=0,
                status=TripStatusEnum.COMPLETED, start_time=t0, created_at=t0))
    for i in range(n):
        db.add(GPSLog(log_id=f"{tid}-{i}", trip_id=tid, device_id="RS-DEVICE01", latitude=14.62,
                      longitude=120.98, accuracy=8.0, occupancy_count=5, over_capacity_flag=False,
                      gps_quality_flag="GOOD", timestamp=t0 + timedelta(seconds=3 * i)))


@pytest.fixture
def db():
    with sqlite_db() as (s, _):
        conductor(s, "USR-042", "CDR-T-042", "JPN-T01", "Target One")
        conductor(s, "USR-043", "CDR-T-043", "JPN-T02", "Target Two")
        conductor(s, "USR-099", "CDR-T-099", "JPN-T01X", "Target One")     # same display name, other account
        trip_with_logs(s, "TRIP-1", "JPN-T01", 25)
        trip_with_logs(s, "TRIP-2", "JPN-T01", 10)
        trip_with_logs(s, "TRIP-3", "JPN-T02", 7)
        s.commit()
        yield s


def deactivate(db, emp, **body):
    from app.routes.auth_routes import deactivate_conductor
    return inspect.unwrap(deactivate_conductor)(employee_id=emp, body=body, db=db)


def counts(db):
    return db.query(Trip).count(), db.query(GPSLog).count()


def test_deactivation_keeps_history_and_reports_it(db):
    before = counts(db)
    out = deactivate(db, "CDR-T-042", confirm_employee_id="CDR-T-042", jeep_code="JPN-T01")
    assert out["was_active"] is True and out["is_active"] is False
    assert out["history_retained"] == {"trips_with_this_jeep_code": 2, "gps_readings_on_those_trips": 35}
    assert counts(db) == before
    assert db.get(User, "USR-042").is_active is False
    assert db.get(User, "USR-099").is_active is True                    # same name, untouched
    assert db.query(Trip).filter(Trip.jeep_code == "JPN-T01").count() == 2


def test_wrong_confirmation_changes_nothing(db):
    for body in ({"confirm_employee_id": "CDR-T-043", "jeep_code": "JPN-T01"},
                 {"confirm_employee_id": "CDR-T-042", "jeep_code": "JPN-T02"},
                 {}):
        with pytest.raises(HTTPException) as e:
            deactivate(db, "CDR-T-042", **body)
        assert e.value.status_code == 409
    assert db.get(User, "USR-042").is_active is True
    with pytest.raises(HTTPException) as e:
        deactivate(db, "Target One", confirm_employee_id="Target One", jeep_code="JPN-T01")
    assert e.value.status_code == 404                                   # never by display name


def test_idempotent(db):
    deactivate(db, "CDR-T-043", confirm_employee_id="CDR-T-043", jeep_code="JPN-T02")
    out = deactivate(db, "CDR-T-043", confirm_employee_id="CDR-T-043", jeep_code="JPN-T02")
    assert out["was_active"] is False


def test_deactivated_conductor_cannot_log_in_and_existing_token_is_refused(db):
    from app import main
    from tests._asgi import request
    token = create_token("USR-042", "CONDUCTOR", "Target One")         # issued before removal
    main.app.dependency_overrides[get_db] = lambda: db
    try:
        login = lambda: request(main.app, "POST", "/auth/login/conductor",
                                json={"employee_id": "CDR-T-042", "pin": "1234"})
        assert login().status == 200
        deactivate(db, "CDR-T-042", confirm_employee_id="CDR-T-042", jeep_code="JPN-T01")
        assert login().status == 401
        r = request(main.app, "GET", "/trip/export/TRIP-1", headers={"Authorization": f"Bearer {token}"})
        assert r.status == 401 and "no longer active" in r.json()["detail"]
        other = create_token("USR-043", "CONDUCTOR", "Target Two")       # still active
        assert request(main.app, "GET", "/trip/export/TRIP-3",
                       headers={"Authorization": f"Bearer {other}"}).status == 200
    finally:
        main.app.dependency_overrides.pop(get_db, None)


def test_deactivate_is_admin_only():
    from app import main
    from tests._asgi import request
    path = "/auth/conductors/CDR-T-042/deactivate"
    assert request(main.app, "POST", path, json={}).status == 401
    tok = create_token("USR-T", "CONDUCTOR", "x")
    assert request(main.app, "POST", path, json={}, headers={"Authorization": f"Bearer {tok}"}).status == 403
