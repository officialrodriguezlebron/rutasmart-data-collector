"""A multi-trip SQLite database built from the real RutaSmart coordinates.

data/labeled_gps_logs.csv holds the 35,326 real corridor coordinates with
their direction and hour of day, but no trip id, timestamp, accuracy or
occupancy. Those are filled in deterministically, as in the P0 baseline:

  * a trip is a contiguous run of one direction whose hour of day does not
    go backwards (that splits the file into its recording sessions);
  * timestamps are 3 s apart from the trip's first hour;
  * accuracy and occupancy cycle through fixed patterns, so some points are
    POOR and occupancy varies; quality is assigned with the live upload's
    own rule (gps_routes._classify);
  * trips are spread over collection days, two trips per day, so trip-day
    coverage has something to count.

The point is not realism of every field but a fixed, non-trivial input on
which the old and new code must produce identical output.
"""
import csv
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import insert

from app.models.gps_log import GPSLog
from app.models.trip import Trip, TripStatusEnum
from app.routes.gps_routes import _classify
from app.schemas.gps_schema import GPSLogCreate

CSV = Path(__file__).resolve().parents[1] / "data" / "labeled_gps_logs.csv"
DIRECTIONS = {"0": "MALANDAY-RECTO", "1": "RECTO-MALANDAY"}
DAY0 = datetime(2026, 10, 1)


def _sessions(rows):
    trip, last_dir, last_hour = [], None, None
    for r in rows:
        d, h = r["direction"], int(r["hour_of_day"])
        if trip and (d != last_dir or h < last_hour):
            yield trip
            trip = []
        trip.append(r)
        last_dir, last_hour = d, h
    if trip:
        yield trip


def load_real_trips(db, max_points_per_trip=None):
    """Insert every session as a COMPLETED MR-001 trip. Returns trip ids."""
    rows = list(csv.DictReader(open(CSV, newline="")))
    trip_ids, log_rows, log_id = [], [], 0
    for n, session in enumerate(_sessions(rows)):
        if max_points_per_trip:
            session = session[:max_points_per_trip]
        direction = DIRECTIONS[session[0]["direction"]]
        day = DAY0 + timedelta(days=n // 2)
        start = day + timedelta(hours=int(session[0]["hour_of_day"]) - 8)  # PHT -> UTC
        tid = "%s_REALJEEP_%s_%02d" % (day.date(), direction, n)
        capacity = 22 if n % 3 == 0 else 26
        db.add(Trip(trip_id=tid, route_id="MR-001", direction=direction,
                    recorder_id="RS-TEST0001", jeep_code="REALJEEP",
                    official_capacity=capacity, starting_occupancy=0,
                    status=TripStatusEnum.COMPLETED, start_time=start,
                    end_time=start + timedelta(seconds=3 * len(session)),
                    created_at=start))
        trip_ids.append(tid)
        for i, r in enumerate(session):
            lat, lon = float(r["latitude"]), float(r["longitude"])
            acc = 5.0 + (i % 9) * 6.0                  # 5..53 m: some POOR
            occ = (i * 7 + n * 3) % 30                 # 0..29, some over capacity
            log = GPSLogCreate(trip_id=tid, device_id="RS-TEST0001", latitude=lat,
                               longitude=lon, accuracy=acc, occupancy_count=occ)
            quality, _ = _classify(log)
            log_id += 1
            log_rows.append(dict(
                log_id="%s_%06d" % (tid, i), trip_id=tid, device_id="RS-TEST0001",
                latitude=lat, longitude=lon, accuracy=acc, occupancy_count=occ,
                over_capacity_flag=occ > capacity, gps_quality_flag=quality,
                timestamp=start + timedelta(seconds=3 * i), client_seq=i + 1))
    db.commit()
    db.execute(insert(GPSLog), log_rows)
    db.commit()
    return trip_ids
