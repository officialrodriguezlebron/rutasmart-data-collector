"""R10: the out-of-corridor warning no longer logs raw GPS coordinates.

The warning still fires under exactly the same condition (the unchanged
bounding-box check in gps_routes._classify), at WARNING level, from both
the single and the batch endpoint. The stored row, including its
coordinates and its forced-POOR quality flag, is unchanged.
"""
import inspect
import logging

import pytest

from app.models.gps_log import GPSLog, GPSQualityEnum
from app.routes import gps_routes
from app.routes.gps_routes import create_gps_log, create_gps_log_batch
from app.schemas.gps_schema import GPSBatchCreate, GPSLogCreate
from tests._sqlite import add_trip, sqlite_db

TRIP = "2026-11-29_TESTJEEP_MALANDAY-RECTO_r10"
LOGGER = gps_routes.logger.name
PREFIX = "Out-of-corridor GPS"

single_handler = inspect.unwrap(create_gps_log)
batch_handler = inspect.unwrap(create_gps_log_batch)

# Distinctive coordinates outside the box, so any rendering of them
# (raw, %.5f, rounded) is recognisable in a log line.
OUT_LAT, OUT_LON = 14.81234, 121.06789
IN_LAT, IN_LON = 14.7187, 120.9570


def point(seq, **over):
    p = {"trip_id": TRIP, "device_id": "RS-TEST0001",
         "latitude": IN_LAT, "longitude": IN_LON, "accuracy": 12.5,
         "occupancy_count": 3, "gps_timestamp": 1793811439000 + seq * 3000,
         "client_seq": seq}
    p.update(over)
    return p


def coordinate_renderings(lat, lon):
    out = set()
    for v in (lat, lon):
        out.update({repr(v), str(v), "%.5f" % v, "%.4f" % v, "%.3f" % v, "%.2f" % v})
    return out


@pytest.fixture
def db():
    with sqlite_db() as (session, Session):
        add_trip(session, TRIP)
        session._factory = Session
        yield session


def corridor_records(caplog):
    return [r for r in caplog.records if r.getMessage().startswith(PREFIX)]


def send_single(db, p):
    return single_handler(request=None, log=GPSLogCreate(**p), db=db)


def send_batch(db, ps):
    return batch_handler(request=None, batch=GPSBatchCreate(logs=ps), db=db)


# ── the warning still fires, without coordinates ────────────────────────────

@pytest.mark.parametrize("send", ["single", "batch"])
def test_out_of_corridor_warns_without_coordinates(db, caplog, send):
    p = point(1, latitude=OUT_LAT, longitude=OUT_LON)
    with caplog.at_level(logging.WARNING, logger=LOGGER):
        send_single(db, p) if send == "single" else send_batch(db, [p])

    recs = corridor_records(caplog)
    assert len(recs) == 1
    rec = recs[0]
    assert rec.levelno == logging.WARNING
    assert rec.name == LOGGER
    msg = rec.getMessage()
    assert msg == "Out-of-corridor GPS | trip=%s seq=1 accuracy=12.5 quality=POOR" % TRIP
    for text in coordinate_renderings(OUT_LAT, OUT_LON):
        assert text not in msg, text
    assert "lat=" not in msg and "lon=" not in msg
    # The raw values are not smuggled in as log-record arguments either.
    assert OUT_LAT not in rec.args and OUT_LON not in rec.args


def test_missing_seq_is_logged_as_none(db, caplog):
    with caplog.at_level(logging.WARNING, logger=LOGGER):
        send_single(db, point(1, latitude=OUT_LAT, longitude=OUT_LON, client_seq=None))
    msg = corridor_records(caplog)[0].getMessage()
    assert "seq=None" in msg
    for text in coordinate_renderings(OUT_LAT, OUT_LON):
        assert text not in msg, text


# ── same condition as before ────────────────────────────────────────────────

LAT_MIN, LAT_MAX = gps_routes.LAT_MIN, gps_routes.LAT_MAX
LON_MIN, LON_MAX = gps_routes.LON_MIN, gps_routes.LON_MAX


@pytest.mark.parametrize("lat,lon,warns", [
    (IN_LAT, IN_LON, False),
    (LAT_MIN, LON_MIN, False),            # bounds are inclusive
    (LAT_MAX, LON_MAX, False),
    (LAT_MAX + 1e-6, IN_LON, True),       # latitude alone outside
    (LAT_MIN - 1e-6, IN_LON, True),
    (IN_LAT, LON_MAX + 1e-6, True),       # longitude alone outside
    (IN_LAT, LON_MIN - 1e-6, True),
    (OUT_LAT, OUT_LON, True),
])
def test_warning_condition_is_the_bounding_box_check(db, caplog, lat, lon, warns):
    with caplog.at_level(logging.WARNING, logger=LOGGER):
        send_single(db, point(1, latitude=lat, longitude=lon))
    assert bool(corridor_records(caplog)) is warns
    _, out_of_corridor = gps_routes._classify(GPSLogCreate(**point(1, latitude=lat, longitude=lon)))
    assert out_of_corridor is warns


def test_one_warning_per_out_of_corridor_point_in_a_batch(db, caplog):
    ps = [point(1), point(2, latitude=OUT_LAT), point(3), point(4, longitude=OUT_LON)]
    with caplog.at_level(logging.WARNING, logger=LOGGER):
        send_batch(db, ps)
    assert [r.getMessage().split("seq=")[1].split()[0] for r in corridor_records(caplog)] == ["2", "4"]


# ── stored data unchanged ───────────────────────────────────────────────────

def test_out_of_corridor_row_is_stored_exactly_as_before(db):
    send_single(db, point(1, latitude=OUT_LAT, longitude=OUT_LON))
    send_single(db, point(2))
    out, inside = db.query(GPSLog).filter(GPSLog.trip_id == TRIP).order_by(GPSLog.client_seq).all()
    # Coordinates are still collected and stored verbatim; only the log changed.
    assert (out.latitude, out.longitude, out.accuracy) == (OUT_LAT, OUT_LON, 12.5)
    assert out.gps_quality_flag == GPSQualityEnum.POOR       # forced POOR, as before
    assert (inside.latitude, inside.longitude) == (IN_LAT, IN_LON)
    assert inside.gps_quality_flag == GPSQualityEnum.GOOD    # accuracy 12.5 <= 20
