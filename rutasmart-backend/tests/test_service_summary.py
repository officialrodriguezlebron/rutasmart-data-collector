"""Service summary and stop areas: Manila service days, eligibility, reading-
weighted means, no-data windows, scope bounds, full-scope stop areas (more
than 50 trips), determinism, direction/date filters and admin-only access."""
import inspect
import random
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.analytics import service_summary as ss
from app.analytics import stop_areas as sa
from app.analytics.algorithms import GPSPoint, categorise_time, cluster_support, VISIT_GAP_S
from app.models.gps_log import GPSLog
from app.models.trip import Trip, TripStatusEnum
from app.security import create_token
from tests._sqlite import sqlite_db


def trip(tid, start, direction="MALANDAY-RECTO", status="COMPLETED", jeep="J1", cap=20, end=None):
    return SimpleNamespace(trip_id=tid, start_time=start, end_time=end, direction=direction,
                           status=status, jeep_code=jeep, official_capacity=cap)


def readings(start, n, occ, step=5, quality="GOOD"):
    return [ss.Reading(start + timedelta(seconds=i * step), occ, quality) for i in range(n)]


def summarize(trips, rs, **kw):
    caps = {t.trip_id: t.official_capacity for t in trips}
    return ss.summarize(trips, {k: ss.groups_from_readings(v, caps.get(k)) for k, v in rs.items()}, **kw)


# ── Service day boundaries (Asia/Manila, stored naive UTC) ───────────────────
def test_service_day_uses_manila_date():
    assert ss.service_day(datetime(2026, 11, 4, 15, 59)) == "2026-11-04"   # 23:59 PHT
    assert ss.service_day(datetime(2026, 11, 4, 16, 0)) == "2026-11-05"    # 00:00 PHT next day


def test_day_bounds_cover_whole_manila_days():
    start, end = ss.day_bounds_utc("2026-11-05", "2026-11-05")
    assert start == datetime(2026, 11, 4, 16, 0)
    assert end == datetime(2026, 11, 5, 16, 0)


def test_time_windows_match_categorise_time_for_every_hour():
    for h_utc in range(24):
        ts = datetime(2026, 11, 5, h_utc, 30)
        assert ss.window_for_utc_hour(h_utc) == categorise_time(ts)
    assert ss.window_for_manila_hour(0) == "Off-Peak" and ss.window_for_manila_hour(23) == "Off-Peak"
    assert ss.window_for_manila_hour(6) == "Morning Peak" and ss.window_for_manila_hour(5) == "Off-Peak"


def test_range_validation_is_shared_and_bounded():
    assert ss.validate_range(None, "2026-11-05")
    assert ss.validate_range("2026-11-06", "2026-11-05")
    assert ss.validate_range("2026-11-05", "nope")
    assert ss.validate_range("2026-01-01", "2026-04-02") is None             # 92 days
    assert "92" in ss.validate_range("2026-01-01", "2026-04-03")              # 93 days


# ── Eligibility ──────────────────────────────────────────────────────────────
def test_excluded_trips_get_exactly_one_reason():
    t0 = datetime(2026, 11, 5, 0, 0)   # 08:00 PHT
    trips = [trip("A", t0), trip("B", t0, status="ACTIVE", cap=None), trip("C", t0, status="CANCELLED"),
             trip("D", t0), trip("E", t0, cap=0), trip("F", t0, cap=None)]
    rs = {"A": readings(t0, 30, 10), "B": readings(t0, 5, 10), "C": readings(t0, 30, 10),
          "D": readings(t0, 5, 10), "E": readings(t0, 30, 10), "F": readings(t0, 5, 10)}
    out = summarize(trips, rs)
    assert out["eligible_trip_ids"] == ["A"]
    assert out["eligibility"]["excluded"] == {
        "Still recording": 1, "Cancelled": 1, f"Fewer than {ss.MIN_READINGS} readings": 1,
        "No seating capacity recorded": 2}
    assert sum(out["eligibility"]["excluded"].values()) + 1 == len(trips)       # no double counting
    e = next(r for r in out["trips"] if r["trip_id"] == "E")
    assert e["mean_load_factor_pct"] is None and e["above_capacity_pct"] is None
    assert "not a validated" in out["eligibility"]["rule"]


# ── Aggregation: reading-weighted, never an average of trip averages ─────────
def test_load_factor_is_reading_weighted_with_each_trips_own_capacity():
    t0 = datetime(2026, 11, 5, 0, 0)
    trips = [trip("A", t0, jeep="J1", cap=20), trip("B", t0, jeep="J2", cap=10)]
    rs = {"A": readings(t0, 90, 20), "B": readings(t0, 30, 5)}   # 100% x90, 50% x30
    out = summarize(trips, rs)
    assert out["totals"]["mean_load_factor_pct"] == 87.5       # (90*100 + 30*50)/120, not (100+50)/2
    assert out["totals"]["vehicles"] == 2
    assert "not weighted by trip, passenger or time" in out["aggregation"]


def test_above_capacity_uses_the_trips_own_seats():
    t0 = datetime(2026, 11, 5, 0, 0)
    out = summarize([trip("A", t0, cap=10)], {"A": readings(t0, 20, 11) + readings(t0, 20, 10)})
    assert out["totals"]["above_capacity_pct"] == 50.0


# ── No observations is None, not 0 ───────────────────────────────────────────
def test_empty_windows_report_none_not_zero():
    t0 = datetime(2026, 11, 5, 0, 0)   # 08:00 PHT -> Morning Peak only
    out = summarize([trip("A", t0)], {"A": readings(t0, 30, 10)}, direction="MALANDAY-RECTO")
    rows = {r["window"]: r for r in out["windows"]}
    assert rows["Morning Peak"]["readings"] == 30
    assert rows["Morning Peak"]["mean_load_factor_pct"] == 50.0
    for w in ("Midday", "Afternoon Peak", "Off-Peak"):
        assert rows[w]["readings"] == 0
        assert rows[w]["mean_load_factor_pct"] is None
        assert rows[w]["above_capacity_pct"] is None
    assert {r["direction"] for r in out["windows"]} == {"MALANDAY-RECTO"}


def test_no_trips_gives_empty_totals_without_zero_load():
    out = ss.summarize([], {})
    assert out["totals"]["readings"] == 0
    assert out["totals"]["mean_load_factor_pct"] is None
    assert out["days"] == []


def test_both_directions_get_separate_and_combined_windows():
    t0 = datetime(2026, 11, 5, 0, 0)
    trips = [trip("A", t0), trip("B", t0, direction="RECTO-MALANDAY")]
    out = summarize(trips, {"A": readings(t0, 30, 10), "B": readings(t0, 30, 20)})
    morning = {r["direction"]: r for r in out["windows"] if r["window"] == "Morning Peak"}
    assert morning["MALANDAY-RECTO"]["trips"] == 1
    assert morning["RECTO-MALANDAY"]["trips"] == 1
    assert morning["ALL"]["trips"] == 2 and morning["ALL"]["mean_load_factor_pct"] == 75.0


def test_days_split_by_manila_service_day():
    d1 = datetime(2026, 11, 4, 15, 0)   # 23:00 PHT on 11-04
    d2 = datetime(2026, 11, 4, 17, 0)   # 01:00 PHT on 11-05
    out = summarize([trip("A", d1), trip("B", d2)], {"A": readings(d1, 30, 10), "B": readings(d2, 30, 10)})
    assert [d["date"] for d in out["days"]] == ["2026-11-04", "2026-11-05"]
    assert all(d["trips"] == 1 for d in out["days"])


def test_trip_quality_status_uses_three_way_split():
    t0 = datetime(2026, 11, 5, 0, 0)
    rs = readings(t0, 10, 10, quality="GOOD") + readings(t0, 10, 10, quality="ACCEPTABLE") \
        + readings(t0, 10, 10, quality="POOR")
    out = summarize([trip("A", t0)], {"A": rs})
    row = out["trips"][0]
    assert row["gps"] == {"good": 10, "acceptable": 10, "poor": 10}
    assert row["reliable_gps_pct"] == pytest.approx(66.67)
    assert row["quality_status"] == "Weak GPS"


# ── Cluster support: distinct trips and visits, not GPS points ───────────────
def gp(tid, ts, lat=14.6, lon=120.98, occ=5, q="GOOD"):
    return GPSPoint(log_id=f"{tid}{ts}{lat}", latitude=lat, longitude=lon, accuracy=5,
                    gps_quality_flag=q, occupancy_count=occ, timestamp=ts, trip_id=tid)


def test_cluster_support_counts_trips_and_visits():
    t0 = datetime(2026, 11, 5, 0, 0)
    pts = [gp("A", t0 + timedelta(seconds=3 * i)) for i in range(50)]        # one long dwell
    pts += [gp("A", t0 + timedelta(seconds=VISIT_GAP_S + 400))]                 # came back
    pts += [gp("B", t0 + timedelta(seconds=10))]
    s = cluster_support(pts)
    assert s["trip_ids"] == ["A", "B"]
    assert s["visit_count"] == 3
    assert s["trips_by_period"] == {"Morning Peak": 2}
    assert s["occupancy_sum"] == 5 * 52


# ── Database fixtures for the endpoints ──────────────────────────────────────
STOPS = [(14.6600, 120.9840), (14.6450, 120.9835), (14.6300, 120.9830)]   # three places, ~1.6 km apart


def add_trip(db, tid, start, direction="MALANDAY-RECTO", status=TripStatusEnum.COMPLETED, cap=26,
             jeep="J1", stops=STOPS, occ=13):
    db.add(Trip(trip_id=tid, route_id="MR-001", direction=direction, recorder_id="RS-TEST0001",
                jeep_code=jeep, official_capacity=cap, starting_occupancy=0, status=status,
                start_time=start, created_at=start))
    ts, i = start, 0
    for lat, lon in stops:                      # dwell 12 readings, 3 s apart, at each stop
        for _ in range(12):
            db.add(GPSLog(log_id=f"{tid}-{i}", trip_id=tid, device_id="d", latitude=lat, longitude=lon,
                          accuracy=5.0, occupancy_count=occ, over_capacity_flag=occ > cap,
                          gps_quality_flag="GOOD", timestamp=ts))
            ts += timedelta(seconds=3); i += 1
        ts += timedelta(minutes=4)              # drive to the next stop (no readings: never MOVING)


def summary_fn():
    from app.routes.analytics_routes import get_service_summary
    return inspect.unwrap(get_service_summary)


def stop_areas_fn():
    from app.routes.analytics_routes import get_stop_areas
    return inspect.unwrap(get_stop_areas)


def test_summary_sql_path_equals_python_path_and_filters_by_day_and_direction():
    with sqlite_db() as (db, _):
        t0 = datetime(2026, 11, 5, 1, 0)        # 09:00 PHT
        add_trip(db, "T1", t0)
        add_trip(db, "T2", t0, direction="RECTO-MALANDAY")
        add_trip(db, "T3", datetime(2026, 11, 5, 16, 30))   # 00:30 PHT on 11-06
        db.commit()
        fn = summary_fn()
        out = fn(request=None, date_from="2026-11-05", date_to="2026-11-05", direction="MALANDAY-RECTO", db=db)
        assert out["eligible_trip_ids"] == ["T1"]
        assert out["scope"]["service_days"] == ["2026-11-05"]
        assert {d["date"] for d in out["available_days"]} == {"2026-11-05", "2026-11-06"}

        rows = db.query(GPSLog).filter(GPSLog.trip_id == "T1").all()
        py = ss.summarize([db.get(Trip, "T1")], {"T1": ss.groups_from_readings(
            [ss.Reading(r.timestamp, r.occupancy_count, "GOOD") for r in rows], 26)},
            direction="MALANDAY-RECTO", date_from="2026-11-05", date_to="2026-11-05",
            available_days=out["available_days"])
        assert py == out

        nxt = fn(request=None, date_from="2026-11-06", date_to="2026-11-06", direction="ALL", db=db)
        assert nxt["eligible_trip_ids"] == ["T3"]
        none = fn(request=None, date_from="2026-11-07", date_to="2026-11-07", direction="ALL", db=db)
        assert none["eligible_trip_ids"] == [] and none["totals"]["mean_load_factor_pct"] is None
        for bad in (("2026-11-06", "2026-11-05"), (None, "2026-11-05"), ("2026-01-01", "2026-12-31")):
            with pytest.raises(HTTPException) as e:
                fn(request=None, date_from=bad[0], date_to=bad[1], direction="ALL", db=db)
            assert e.value.status_code == 400


def test_all_days_covers_every_recorded_day_beyond_the_92_day_bound():
    sa.clear_cache()
    with sqlite_db() as (db, _):
        add_trip(db, "EARLY", datetime(2026, 1, 10, 1, 0))
        add_trip(db, "LATE", datetime(2026, 11, 5, 1, 0))          # ~300 days later
        add_trip(db, "BACK", datetime(2026, 6, 1, 1, 0), direction="RECTO-MALANDAY")
        db.commit()
        out = summary_fn()(request=None, date_from=None, date_to=None, direction="ALL", all_days=True, db=db)
        assert sorted(out["eligible_trip_ids"]) == ["BACK", "EARLY", "LATE"]
        assert (out["scope"]["date_from"], out["scope"]["date_to"], out["scope"]["all_days"]) == \
            ("2026-01-10", "2026-11-05", True)
        # Dates are ignored with all_days, even an invalid range.
        same = summary_fn()(request=None, date_from="2026-12-01", date_to="2026-01-01", direction="ALL",
                            all_days=True, db=db)
        assert same["eligible_trip_ids"] == out["eligible_trip_ids"]
        areas = stop_areas_fn()(request=None, date_from=None, date_to=None, direction="MALANDAY-RECTO",
                                all_days=True, db=db)
        assert areas["coverage"]["eligible_trips"] == 2 and areas["scope"]["all_days"] is True
        # Without all_days the 92-day bound still applies.
        with pytest.raises(HTTPException) as e:
            summary_fn()(request=None, date_from="2026-01-10", date_to="2026-11-05", direction="ALL", db=db)
        assert e.value.status_code == 400


def test_trip_id_scopes_summary_and_stop_areas_to_that_one_trip():
    sa.clear_cache()
    with sqlite_db() as (db, _):
        t0 = datetime(2026, 11, 5, 1, 0)
        add_trip(db, "A", t0)
        add_trip(db, "B", t0 + timedelta(hours=2))                   # same day, same direction
        add_trip(db, "C", t0, direction="RECTO-MALANDAY")
        db.commit()
        out = summary_fn()(request=None, date_from=None, date_to=None, direction="ALL", trip_id="B", db=db)
        assert out["eligible_trip_ids"] == ["B"] and [t["trip_id"] for t in out["trips"]] == ["B"]
        assert out["scope"]["trip_id"] == "B" and out["scope"]["all_days"] is False
        assert out["scope"]["service_days"] == ["2026-11-05"]
        areas = stop_areas_fn()(request=None, date_from=None, date_to=None, direction="MALANDAY-RECTO",
                                trip_id="B", db=db)
        assert areas["coverage"]["eligible_trips"] == 1
        assert all(a["trip_count"] == 1 for a in areas["areas"])
        other_dir = stop_areas_fn()(request=None, date_from=None, date_to=None, direction="RECTO-MALANDAY",
                                    trip_id="B", db=db)
        assert other_dir["coverage"]["eligible_trips"] == 0
        with pytest.raises(HTTPException) as e:
            summary_fn()(request=None, date_from=None, date_to=None, direction="ALL", trip_id="NOPE", db=db)
        assert e.value.status_code == 404


# ── Stop areas: every eligible trip, deterministic, filtered ─────────────────
def test_stop_areas_include_every_eligible_trip_beyond_fifty():
    sa.clear_cache()
    with sqlite_db() as (db, _):
        base = datetime(2026, 11, 1, 0, 0)
        for i in range(60):                                   # 60 trips over 6 days, one direction
            add_trip(db, f"MR{i:02d}", base + timedelta(days=i % 6, minutes=i), jeep=f"J{i % 7}")
        for i in range(5):                                    # other direction: never counted
            add_trip(db, f"RM{i}", base + timedelta(minutes=i), direction="RECTO-MALANDAY")
        add_trip(db, "SHORT", base, stops=STOPS[:1])          # 12 readings: excluded
        add_trip(db, "OLD", base - timedelta(days=3))         # outside the range
        db.commit()
        out = stop_areas_fn()(request=None, date_from="2026-11-01", date_to="2026-11-06",
                              direction="MALANDAY-RECTO", db=db)
        assert out["coverage"] == {"eligible_trips": 60, "trips_included": 60, "complete": True,
                                   "max_trips": sa.MAX_TRIPS}
        areas = out["areas"]
        assert len(areas) == 3
        assert [a["trip_count"] for a in areas] == [60, 60, 60]       # distinct trips, not readings
        assert all(a["visit_count"] == 60 for a in areas)
        # The first reading after each 1.6 km jump is gated out as moving (the
        # study's velocity rule), so later stops keep 11 of 12 readings per visit.
        assert sorted(a["gps_readings"] for a in areas) == [660, 660, 720]
        assert all(a["vehicle_count"] == 7 for a in areas)
        assert all(a["mean_load_factor_pct"] == 50.0 for a in areas)
        assert sum(areas[0]["trips_by_window"].values()) == 60
        assert [a["cluster_id"] for a in areas] == [1, 2, 3]
        assert all(s["trips"] <= 60 for s in out["segments"])

        one_day = stop_areas_fn()(request=None, date_from="2026-11-01", date_to="2026-11-01",
                                  direction="MALANDAY-RECTO", db=db)
        assert one_day["coverage"]["eligible_trips"] == 10                     # 60 trips / 6 days
        assert one_day["areas"][0]["trip_count"] == 10
        summary = summary_fn()(request=None, date_from="2026-11-01", date_to="2026-11-01",
                               direction="MALANDAY-RECTO", db=db)
        assert summary["by_direction"]["MALANDAY-RECTO"]["trips"] == one_day["coverage"]["eligible_trips"]


def test_stop_areas_are_deterministic_and_order_independent():
    t0 = datetime(2026, 11, 5, 0, 0)
    visits = []
    for i in range(12):
        for k, (lat, lon) in enumerate(STOPS):
            jitter = (i % 3) * 1e-5
            visits.append(sa.Visit(f"T{i}", lat + jitter, lon - jitter, 10 + k, 130, 13, "Morning Peak", False))
    meta = {f"T{i}": (f"J{i % 4}", 26) for i in range(12)}
    a = sa.build_areas(visits, meta, "MALANDAY-RECTO")
    shuffled = visits[:]
    random.Random(7).shuffle(shuffled)
    assert sa.build_areas(shuffled, meta, "MALANDAY-RECTO") == a
    assert [x["trip_count"] for x in a] == [12, 12, 12] and a[0]["vehicle_count"] == 4
    del t0


def test_stop_area_scope_too_large_is_refused_not_sampled(monkeypatch):
    monkeypatch.setattr(sa, "MAX_TRIPS", 3)
    with sqlite_db() as (db, _):
        for i in range(4):
            add_trip(db, f"T{i}", datetime(2026, 11, 5, 0, i))
        db.commit()
        with pytest.raises(HTTPException) as e:
            stop_areas_fn()(request=None, date_from="2026-11-05", date_to="2026-11-05",
                            direction="MALANDAY-RECTO", db=db)
        assert e.value.status_code == 413
        assert e.value.detail["eligible_trips"] == 4 and e.value.detail["max_trips"] == 3


def test_combined_heat_equals_heat_over_all_trips_at_once():
    from app.analytics import route_display as rd
    pts = {}
    lat0, lon0 = rd.ROUTES["MALANDAY-RECTO"].pts[40]
    for k, tid in enumerate(("A", "B", "C")):
        pts[tid] = [gp(tid, datetime(2026, 11, 5, 0, 0) + timedelta(seconds=3 * i), lat0, lon0, occ=5 * (k + 1))
                    for i in range(10)]
    tracks = {t: (p, rd.match_track(p, "MALANDAY-RECTO")) for t, p in pts.items()}
    together = rd.demand_segments(tracks, "MALANDAY-RECTO")
    per = sa.combine_segments([sa.trip_evidence(p, t, 26, "MALANDAY-RECTO").segments for t, p in pts.items()],
                              "MALANDAY-RECTO")
    assert per == together


def _visits_along(direction, chainages, trips, sigma=15.0, seed=1):
    from app.analytics import route_display as rd
    route, rnd = rd.ROUTES[direction], random.Random(seed)
    out = []
    for i in range(trips):
        for c in chainages:
            lat, lon = route.point_at(c + rnd.gauss(0, sigma))
            out.append(sa.Visit(f"T{i}", lat, lon, 10, 100, 10, "Midday", False))
    return out


@pytest.mark.parametrize("spacing,expected", [(100.0, 4), (70.0, 4), (30.0, 2)])
def test_grouping_does_not_merge_more_stops_as_trips_are_added(spacing, expected):
    # Four real stops; 30 m apart is below the documented ~40 m resolution, so pairs merge.
    stops = [3000.0 + i * spacing for i in range(4)] if spacing >= 70 else [3000.0, 3030.0, 4000.0, 4030.0]
    counts = {n: len(sa.group_visits(_visits_along("MALANDAY-RECTO", stops, n), "MALANDAY-RECTO"))
              for n in (5, 20, 80, 200)}
    # From 20 trips the answer is fixed; it never DROPS as trips grow (the chaining
    # defect of distance-linking did: 3 -> 2 -> 1). At 5 trips a 70 m pair can blur.
    assert counts[20] == counts[80] == counts[200] == expected, counts
    assert counts[5] <= expected


def test_one_busy_stop_is_never_split_however_many_trips():
    for n in (3, 50, 300):
        assert len(sa.group_visits(_visits_along("RECTO-MALANDAY", [5000.0], n, sigma=20), "RECTO-MALANDAY")) == 1


def test_repeated_visits_by_one_trip_count_as_visits_not_trips():
    t0 = datetime(2026, 11, 5, 0, 0)
    lat, lon = STOPS[0]
    pts = [gp("A", t0 + timedelta(seconds=3 * i), lat, lon) for i in range(12)]
    pts += [gp("A", t0 + timedelta(minutes=30, seconds=3 * i), lat, lon) for i in range(12)]   # came back
    ev = sa.trip_evidence(pts, "A", 26, "MALANDAY-RECTO")
    areas = sa.build_areas(list(ev.visits), {"A": ("J1", 26)}, "MALANDAY-RECTO")
    assert len(areas) == 1 and areas[0]["trip_count"] == 1 and areas[0]["visit_count"] == 2


def test_per_trip_cache_is_invalidated_when_readings_change():
    sa.clear_cache()
    with sqlite_db() as (db, _):
        add_trip(db, "C1", datetime(2026, 11, 5, 0, 0))
        db.commit()
        fn = stop_areas_fn()
        first = fn(request=None, date_from="2026-11-05", date_to="2026-11-05", direction="MALANDAY-RECTO", db=db)
        assert len(first["areas"]) == 3
        # replace the trip's readings with a single stop, same trip id
        db.query(GPSLog).filter(GPSLog.trip_id == "C1").delete()
        ts = datetime(2026, 11, 5, 0, 0)
        for i in range(30):
            db.add(GPSLog(log_id=f"C1-new-{i}", trip_id="C1", device_id="d", latitude=STOPS[0][0],
                          longitude=STOPS[0][1], accuracy=5.0, occupancy_count=13, over_capacity_flag=False,
                          gps_quality_flag="GOOD", timestamp=ts + timedelta(seconds=3 * i)))
        db.commit()
        second = fn(request=None, date_from="2026-11-05", date_to="2026-11-05", direction="MALANDAY-RECTO", db=db)
        assert len(second["areas"]) == 1


def test_summary_and_stop_areas_count_the_same_eligible_trips():
    sa.clear_cache()
    with sqlite_db() as (db, _):
        add_trip(db, "IN-START", datetime(2026, 11, 4, 16, 0, 0))            # 00:00:00 PHT 11-05: counted
        add_trip(db, "PREV-DAY", datetime(2026, 11, 4, 15, 59, 59))          # 23:59:59 PHT 11-04: not
        add_trip(db, "LAST-SEC", datetime(2026, 11, 5, 15, 59, 59))          # 23:59:59 PHT 11-05: counted
        add_trip(db, "NEXT-DAY", datetime(2026, 11, 5, 16, 0, 0))            # 00:00 PHT 11-06: not
        add_trip(db, "SHORT", datetime(2026, 11, 5, 2, 0), stops=STOPS[:1])  # 12 readings
        add_trip(db, "LIVE", datetime(2026, 11, 5, 3, 0), status=TripStatusEnum.ACTIVE)
        add_trip(db, "GONE", datetime(2026, 11, 5, 4, 0), status=TripStatusEnum.CANCELLED)
        add_trip(db, "OTHER-DIR", datetime(2026, 11, 5, 5, 0), direction="RECTO-MALANDAY")
        db.commit()
        kw = dict(request=None, date_from="2026-11-05", date_to="2026-11-05", db=db)
        summ = summary_fn()(direction="MALANDAY-RECTO", **kw)
        areas = stop_areas_fn()(direction="MALANDAY-RECTO", **kw)
        assert summ["eligible_trip_ids"] == ["LAST-SEC", "IN-START"]
        assert areas["coverage"]["eligible_trips"] == summ["by_direction"]["MALANDAY-RECTO"]["trips"] == 2
        assert summ["eligibility"]["excluded"] == {
            f"Fewer than {ss.MIN_READINGS} readings": 1, "Still recording": 1, "Cancelled": 1}
        # (Seats are NOT NULL and > 0 in the database, so the missing-seats rule is
        # defensive; it is covered by test_excluded_trips_get_exactly_one_reason.)
        assert max(a["trip_count"] for a in areas["areas"]) == 2
        empty = stop_areas_fn()(request=None, date_from="2026-11-07", date_to="2026-11-07",
                                direction="MALANDAY-RECTO", db=db)
        assert empty["areas"] == [] and empty["segments"] == []
        assert empty["coverage"] == {"eligible_trips": 0, "trips_included": 0, "complete": True,
                                     "max_trips": sa.MAX_TRIPS}


# ── Admin only, through the real app ─────────────────────────────────────────
@pytest.mark.parametrize("path", [
    "/analytics/service-summary?date_from=2026-11-05&date_to=2026-11-05",
    "/analytics/stop-areas?date_from=2026-11-05&date_to=2026-11-05&direction=MALANDAY-RECTO",
    "/analytics/occupancy-segments?date_from=2026-11-05&date_to=2026-11-05&direction=MALANDAY-RECTO",
])
def test_scoped_endpoints_are_admin_only(path):
    from app import main
    from tests._asgi import request
    assert request(main.app, "GET", path).status == 401
    tok = create_token("USR-003", "CONDUCTOR", "J. dela Cruz")
    r = request(main.app, "GET", path, headers={"Authorization": f"Bearer {tok}"})
    assert r.status == 403


# ── Per-trip CSV export: stored UTC times are written as ISO 8601 "Z" ───────
def test_trip_export_labels_every_time_value_as_utc():
    import asyncio, csv, io
    from app.routes.trip_routes import export_trip_csv
    with sqlite_db() as (db, _):
        add_trip(db, "TX", datetime(2026, 11, 4, 16, 30), stops=STOPS[:2])   # 00:30 PHT 11-05
        db.commit()
        resp = inspect.unwrap(export_trip_csv)(trip_id="TX", db=db)

        async def body():
            return b"".join([c if isinstance(c, bytes) else c.encode() async for c in resp.body_iterator])
        rows = list(csv.DictReader(io.StringIO(asyncio.run(body()).decode())))
    assert rows[0]["timestamp"] == "2026-11-04T16:30:00Z"
    assert all(r["timestamp"].endswith("Z") for r in rows)
    # what the CSV importer does with it: strip "Z", parse ISO -> the same naive UTC value
    assert datetime.fromisoformat(rows[0]["timestamp"].replace("Z", "")) == datetime(2026, 11, 4, 16, 30)
