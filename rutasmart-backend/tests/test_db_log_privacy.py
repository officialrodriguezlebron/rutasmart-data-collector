"""DB log privacy: the app engine hides bound parameters in error messages.

Without hide_parameters, a DBAPIError's message ends with
"[parameters: (14.81234, 121.06789, ...)]". logger.exception (the GPS batch
insert failure, the unhandled-500 handler) and uvicorn tracebacks write that
message to the logs. With it, the line reads
"[SQL parameters hidden due to hide_parameters=True]".

The flag only affects how errors and echo output render parameters; the
values bound to queries are unchanged. The pool settings are unchanged too.
"""
import io
import logging

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import DBAPIError

from app import database

LAT, LON = 14.81234, 121.06789


def test_app_engine_hides_parameters():
    assert database.engine.hide_parameters is True


def test_app_engine_pool_and_dialect_unchanged():
    pool = database.engine.pool
    assert database.engine.dialect.name == "postgresql"
    assert pool.size() == 5
    assert pool._max_overflow == 5
    assert pool._pre_ping is True
    assert pool._recycle == 300
    assert database.SessionLocal.kw["bind"] is database.engine


def _engine_like_app():
    """An in-memory engine with the app engine's parameter-hiding setting."""
    e = sa.create_engine("sqlite://", hide_parameters=database.engine.hide_parameters)
    with e.begin() as c:
        c.exec_driver_sql(
            "CREATE TABLE g (id INTEGER PRIMARY KEY, lat REAL NOT NULL, "
            "lon REAL NOT NULL, CHECK (lat < 0))")
    return e


def _failing_insert(engine):
    with pytest.raises(DBAPIError) as info:
        with engine.begin() as c:
            c.execute(sa.text("INSERT INTO g (lat, lon) VALUES (:lat, :lon)"),
                      {"lat": LAT, "lon": LON})
    return info.value


def test_database_error_log_has_no_parameter_values():
    exc = _failing_insert(_engine_like_app())
    buf = io.StringIO()
    log = logging.getLogger("test_db_log_privacy")
    handler = logging.StreamHandler(buf)
    log.addHandler(handler)
    try:
        try:
            raise exc
        except DBAPIError:
            log.exception("GPS batch insert failed")
    finally:
        log.removeHandler(handler)
    out = buf.getvalue()
    for text in (str(LAT), str(LON), "%.5f" % LAT, "%.5f" % LON):
        assert text not in out, text
    assert "SQL parameters hidden due to hide_parameters=True" in out
    # The SQL itself is still shown, so the error stays diagnosable.
    assert "INSERT INTO g (lat, lon)" in out


def test_without_the_flag_the_values_would_leak():
    """Control: proves the check above would catch a regression."""
    e = sa.create_engine("sqlite://")
    with e.begin() as c:
        c.exec_driver_sql("CREATE TABLE g (id INTEGER PRIMARY KEY, lat REAL, lon REAL, CHECK (lat < 0))")
    assert str(LAT) in str(_failing_insert(e))


def test_bound_values_are_unchanged_by_the_flag():
    e = _engine_like_app()
    with e.begin() as c:
        c.exec_driver_sql("CREATE TABLE p (lat REAL, lon REAL)")
        c.execute(sa.text("INSERT INTO p VALUES (:lat, :lon)"), {"lat": LAT, "lon": LON})
        assert c.execute(sa.text("SELECT lat, lon FROM p WHERE lat = :lat"),
                         {"lat": LAT}).all() == [(LAT, LON)]
