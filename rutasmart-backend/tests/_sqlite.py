"""Throwaway in-memory SQLite database for handler-level tests.

Same approach as test_gps_idempotency.py. The models' PostgreSQL server
defaults (now() AT TIME ZONE 'UTC') cannot be parsed by SQLite, so they are
dropped while the database exists and every timestamp is supplied explicitly.
Nothing here touches PostgreSQL, Railway or the network.
"""
from contextlib import contextmanager
from datetime import datetime

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base
from app.models.gps_log import GPSLog  # noqa: F401  (registers the table)
from app.models.published_stop_zone import PublishedStopZone  # noqa: F401
from app.models.trip import Trip, TripStatusEnum
from app.models.user import User  # noqa: F401


@contextmanager
def sqlite_db():
    saved = {}
    for table in Base.metadata.tables.values():
        for col in table.columns:
            if col.server_default is not None:
                saved[(table.name, col.name)] = col.server_default
                col.server_default = None
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    session = Session()
    try:
        yield session, Session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()
        for (tname, cname), default in saved.items():
            Base.metadata.tables[tname].columns[cname].server_default = default


def add_trip(db, trip_id, status=TripStatusEnum.ACTIVE, route_id="MR-001",
             direction="MALANDAY-RECTO", capacity=26, jeep="TESTJEEP"):
    db.add(Trip(trip_id=trip_id, route_id=route_id, direction=direction,
                recorder_id="RS-TEST0001", jeep_code=jeep,
                official_capacity=capacity, starting_occupancy=0, status=status,
                start_time=datetime(2026, 11, 5, 1, 0, 0),
                created_at=datetime(2026, 11, 5, 1, 0, 0)))
    db.commit()
