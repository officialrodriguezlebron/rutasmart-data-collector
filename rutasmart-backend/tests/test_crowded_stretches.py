"""Where a time window is above seated capacity: stretches of route, per
window, where the trip-averaged load exceeded the seats, named end to end."""
import inspect
from datetime import datetime, timedelta

from app.analytics import route_display as rd
from app.analytics import stop_areas as sa
from app.models.gps_log import GPSLog
from app.models.trip import Trip, TripStatusEnum
from tests._sqlite import sqlite_db

DIR = "MALANDAY-RECTO"
SEG = rd.SEGMENT_M


def loads(window, segs_and_loads):
    return tuple((window, s, float(v), 10) for s, v in segs_and_loads)


def test_joins_neighbouring_segments_and_bridges_one_quiet_segment():
    a = loads("Afternoon Peak", [(10, 120), (11, 130), (12, 90), (13, 115), (14, 110), (30, 140)])
    b = loads("Afternoon Peak", [(10, 110), (11, 120), (12, 95), (13, 105), (14, 120), (30, 150)])
    out = sa.crowded_stretches([a, b], DIR)
    assert len(out) == 1                                  # segment 30 alone is too short
    s = out[0]
    assert (s["window"], s["start_m"], s["end_m"]) == ("Afternoon Peak", 10 * SEG, 15 * SEG)
    assert s["trips"] == 2
    assert s["mean_load_factor_pct"] > 100 and s["peak_load_factor_pct"] == 125.0


def test_needs_the_trip_average_above_seats_and_enough_trips():
    over = loads("Midday", [(s, 130) for s in range(5)])
    under = loads("Midday", [(s, 60) for s in range(5)])
    assert sa.crowded_stretches([over, under], DIR) == []                # mean 95%: not above
    assert sa.crowded_stretches([over], DIR) == []                       # one trip < min_trips=2
    assert len(sa.crowded_stretches([over], DIR, min_trips=1)) == 1      # single-trip view
    other = loads("Morning Peak", [(s, 130) for s in range(5)])
    got = sa.crowded_stretches([over, over, other], DIR)
    assert [s["window"] for s in got] == ["Midday"]                      # windows never mixed


def _add_moving_trip(db, tid, start, occ, cap=20, from_m=1000, to_m=3000):
    db.add(Trip(trip_id=tid, route_id="MR-001", direction=DIR, recorder_id="RS-T", jeep_code="J1",
                official_capacity=cap, starting_occupancy=0, status=TripStatusEnum.COMPLETED,
                start_time=start, created_at=start))
    route = rd.ROUTES[DIR]
    for i, ch in enumerate(range(from_m, to_m, 10)):
        lat, lon = route.point_at(ch)
        ts = start + timedelta(seconds=4 * i)
        db.add(GPSLog(log_id=f"{tid}-{i}", trip_id=tid, device_id="d", latitude=lat, longitude=lon,
                      accuracy=5.0, occupancy_count=occ, over_capacity_flag=occ > cap,
                      gps_quality_flag="GOOD", timestamp=ts))


def test_stop_areas_endpoint_names_the_crowded_stretch_end_to_end():
    from app.routes.analytics_routes import get_stop_areas
    sa.clear_cache()
    with sqlite_db() as (db, _):
        t0 = datetime(2026, 11, 5, 9, 0)                  # 17:00 Manila: Afternoon Peak
        _add_moving_trip(db, "A", t0, occ=26)             # 130% of 20 seats
        _add_moving_trip(db, "B", t0 + timedelta(minutes=30), occ=24)   # 120%
        db.commit()
        out = inspect.unwrap(get_stop_areas)(request=None, date_from="2026-11-05", date_to="2026-11-05",
                                             direction=DIR, db=db)
        st = out["crowded_stretches"]
        assert len(st) == 1
        s = st[0]
        assert s["window"] == "Afternoon Peak" and s["trips"] == 2
        assert 950 <= s["start_m"] <= 1050 and 2900 <= s["end_m"] <= 3050   # +-1 segment of matching
        assert s["mean_load_factor_pct"] == 125.0
        assert s["from_name"] and s["to_name"] and s["from_name"] != s["to_name"]
        assert "crowded_stretches_metric" in out
