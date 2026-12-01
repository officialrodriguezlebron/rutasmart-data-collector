"""
Service summary — the one source for the inspector's route-wide figures.

Overview, Demand Hotspots, Stop Zones, Trips and Export all read this (and
stop_areas.py uses the same eligibility), so the same date and direction
selection always yields the same trips, readings and denominators.

Definitions (also shown in the UI)
----------------------------------
Service day
    The Asia/Manila calendar date of a trip's START time. Timestamps are
    stored as naive UTC; Manila is UTC+8 with no daylight saving, so a fixed
    +8 h offset is exact. A trip that runs past midnight stays on the day it
    started.

Scope
    Both dates are required and a request covers at most MAX_DAYS service
    days, so every query is bounded by the date range.

Eligible trip (a product rule, not a validated quality threshold)
    status COMPLETED, a recorded seating capacity > 0, and at least
    MIN_READINGS readings. ACTIVE trips are still recording, CANCELLED trips
    were abandoned, a trip without a capacity has no load factor, and
    MIN_READINGS (about one minute of logging at the app's ~3 s interval) is
    a floor chosen for this dashboard so that a stub recording is not
    counted as a route run. It has not been validated as a data-quality
    threshold. Each excluded trip gets exactly ONE reason, checked in that
    order, so the reason counts never double count.

Reading
    One GPS log: a position plus the passenger count the conductor had
    entered at that moment. Readings are occupancy snapshots, not boarding
    events, so they are never summed into passenger totals.

Load factor
    occupancy / that trip's recorded seating capacity x 100, per reading.
    Above 100% means the recorded count exceeded the seats; it is reported
    as such, not as an error or a safety finding.

Aggregation rule
    READING-WEIGHTED means: every reading counts once, whichever trip it came
    from. This is not a trip-weighted, passenger-weighted or time-weighted
    mean: a trip that logged more readings (longer, or logged more often)
    weighs more. No figure is an average of per-trip averages.

Time windows
    The four operating periods of algorithms.categorise_time (Manila time),
    non-overlapping and covering all 24 hours: Morning Peak 06:00-08:59,
    Midday 09:00-15:59, Afternoon Peak 16:00-18:59, Off-Peak 19:00-05:59.
    A window with no readings reports None, never 0.

Efficiency
    The endpoint aggregates in SQL: one row per (trip, UTC hour, GPS quality)
    with counts, occupancy sum and max, and readings above capacity. Python
    only combines those groups, so memory does not grow with readings.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Dict, Iterable, List, Optional, Sequence

PHT_OFFSET = timedelta(hours=8)
TIMEZONE = "Asia/Manila"
MIN_READINGS = 20
MAX_DAYS = 92
DIRECTIONS = ("MALANDAY-RECTO", "RECTO-MALANDAY")

WINDOWS = (
    ("Morning Peak", "06:00–08:59"),
    ("Midday", "09:00–15:59"),
    ("Afternoon Peak", "16:00–18:59"),
    ("Off-Peak", "19:00–05:59"),
)

# Reliable-GPS share (Good + Acceptable, i.e. <= 50 m) at or above which a
# trip's positions are rated Good / Fair. Display bands for the Trips page;
# the trip still counts for occupancy below them.
QUALITY_GOOD_PCT = 90.0
QUALITY_FAIR_PCT = 70.0

RULE_TEXT = (f"Completed trips with a recorded seating capacity and at least {MIN_READINGS} "
             "readings. Active and cancelled trips are excluded. The 20-reading floor is a "
             "dashboard rule to skip stub recordings, not a validated quality threshold.")
AGGREGATION_TEXT = ("Reading-weighted: every GPS reading counts once, whichever trip it came from "
                    "(not weighted by trip, passenger or time). Load factor = occupancy / that "
                    "trip's recorded seats x 100.")


def window_for_manila_hour(h: int) -> str:
    """Same boundaries as algorithms.categorise_time (tested to agree)."""
    if 6 <= h < 9:
        return "Morning Peak"
    if 9 <= h < 16:
        return "Midday"
    if 16 <= h < 19:
        return "Afternoon Peak"
    return "Off-Peak"


def window_for_utc_hour(h_utc: int) -> str:
    return window_for_manila_hour((int(h_utc) + 8) % 24)


@dataclass
class Group:
    """Readings of one trip in one UTC clock hour with one GPS quality."""
    hour_utc: int
    quality: str                 # GOOD | ACCEPTABLE | POOR
    n: int
    occ_sum: int
    max_occ: int
    above: int                   # readings with occupancy > the trip's capacity
    first: Optional[datetime] = None
    last: Optional[datetime] = None


@dataclass
class Reading:
    """One reading; used by tests and small callers via groups_from_readings."""
    timestamp: datetime          # naive UTC
    occupancy: int
    quality: str


def groups_from_readings(readings: Iterable[Reading], capacity: Optional[int]) -> List[Group]:
    """The same grouping the endpoint does in SQL, done in Python."""
    acc: Dict[tuple, Group] = {}
    for r in readings:
        k = (r.timestamp.hour, r.quality)
        g = acc.get(k)
        if g is None:
            g = acc[k] = Group(r.timestamp.hour, r.quality, 0, 0, r.occupancy, 0, r.timestamp, r.timestamp)
        g.n += 1
        g.occ_sum += r.occupancy
        g.max_occ = max(g.max_occ, r.occupancy)
        if capacity and r.occupancy > capacity:
            g.above += 1
        g.first = min(g.first, r.timestamp)
        g.last = max(g.last, r.timestamp)
    return list(acc.values())


def service_day(ts_utc: Optional[datetime]) -> Optional[str]:
    """Asia/Manila calendar date (YYYY-MM-DD) of a naive-UTC timestamp."""
    if ts_utc is None:
        return None
    return (ts_utc + PHT_OFFSET).date().isoformat()


def day_bounds_utc(day_from: str, day_to: str):
    """Naive-UTC [start, end) covering Manila days day_from..day_to inclusive."""
    a = date.fromisoformat(day_from)
    b = date.fromisoformat(day_to) + timedelta(days=1)
    return (datetime(a.year, a.month, a.day) - PHT_OFFSET,
            datetime(b.year, b.month, b.day) - PHT_OFFSET)


def validate_range(date_from: Optional[str], date_to: Optional[str]) -> Optional[str]:
    """Error text for an invalid scope, or None. Shared by every scoped endpoint."""
    if not date_from or not date_to:
        return "Both date_from and date_to are required (YYYY-MM-DD, Manila service days)."
    try:
        a, b = date.fromisoformat(date_from), date.fromisoformat(date_to)
    except ValueError:
        return "Dates must be YYYY-MM-DD."
    if b < a:
        return "date_to is before date_from."
    if (b - a).days + 1 > MAX_DAYS:
        return f"At most {MAX_DAYS} service days per request."
    return None


def plain_scope_args(trip_id, all_days):
    """(trip_id or None, bool): parameter defaults are FastAPI Query objects
    when an endpoint is called directly (tests, internal reuse)."""
    return (trip_id if isinstance(trip_id, str) and trip_id else None), all_days is True


def resolve_scope(db,date_from: Optional[str], date_to: Optional[str],
                  all_days: bool = False, trip_id: Optional[str] = None):
    """(date_from, date_to, error) for a request.

    trip_id: that trip's own service day (the caller then keeps only that trip).
    all_days: first to last recorded service day, without the MAX_DAYS bound;
    the work stays bounded by trip count (stop areas refuse > MAX_TRIPS) and
    the summary's readings are aggregated in SQL.
    Otherwise both dates are required and validate_range applies."""
    if trip_id or all_days:
        from sqlalchemy import func
        from app.models.trip import Trip
        if trip_id:
            t = db.query(Trip.start_time).filter(Trip.trip_id == trip_id).first()
            if t is None or t[0] is None:
                return None, None, "Unknown trip."
            d = service_day(t[0])
            return d, d, None
        lo, hi = db.query(func.min(Trip.start_time), func.max(Trip.start_time)).one()
        if lo is None:
            d = service_day(datetime.utcnow())
            return d, d, None
        return service_day(lo), service_day(hi), None
    return date_from, date_to, validate_range(date_from, date_to)


def _pct(num: float, den: float) -> Optional[float]:
    return round(num / den * 100, 2) if den else None


class _Acc:
    """Reading-weighted accumulator for one population of readings."""

    __slots__ = ("readings", "lf_sum", "occ_sum", "above", "max_occ", "trips", "vehicles",
                 "good", "acceptable", "poor")

    def __init__(self):
        self.readings = 0
        self.lf_sum = 0.0
        self.occ_sum = 0
        self.above = 0
        self.max_occ: Optional[int] = None
        self.trips: set = set()
        self.vehicles: set = set()
        self.good = self.acceptable = self.poor = 0

    def add(self, g: Group, capacity: Optional[int], trip_id: str, vehicle: str):
        if not g.n:
            return
        self.readings += g.n
        if capacity:
            self.lf_sum += g.occ_sum / capacity * 100
        self.occ_sum += g.occ_sum
        self.above += g.above
        self.max_occ = g.max_occ if self.max_occ is None else max(self.max_occ, g.max_occ)
        self.trips.add(trip_id)
        self.vehicles.add(vehicle)
        if g.quality == "GOOD":
            self.good += g.n
        elif g.quality == "ACCEPTABLE":
            self.acceptable += g.n
        else:
            self.poor += g.n

    def out(self, with_load: bool = True) -> dict:
        n = self.readings
        return {
            "trips": len(self.trips),
            "vehicles": len(self.vehicles),
            "readings": n,
            "mean_occupancy": round(self.occ_sum / n, 2) if n else None,
            "mean_load_factor_pct": round(self.lf_sum / n, 2) if (n and with_load) else None,
            "above_capacity_pct": _pct(self.above, n) if with_load else None,
            "max_occupancy": self.max_occ,
            "reliable_gps_pct": _pct(self.good + self.acceptable, n),
        }


def quality_status(reliable_pct: Optional[float]) -> str:
    if reliable_pct is None:
        return "No readings"
    if reliable_pct >= QUALITY_GOOD_PCT:
        return "Good"
    if reliable_pct >= QUALITY_FAIR_PCT:
        return "Fair"
    return "Weak GPS"


def _status(t) -> str:
    return str(getattr(t.status, "value", t.status))


def exclusion_reason(status: str, capacity: Optional[int], readings: int) -> Optional[str]:
    """Exactly one reason per excluded trip, in a fixed order."""
    if status == "ACTIVE":
        return "Still recording"
    if status == "CANCELLED":
        return "Cancelled"
    if status != "COMPLETED":
        return f"Status {status}"
    if not capacity or capacity <= 0:
        return "No seating capacity recorded"
    if readings < MIN_READINGS:
        return f"Fewer than {MIN_READINGS} readings"
    return None


def summarize(trips: Sequence, groups_by_trip: Dict[str, List[Group]],
              direction: str = "ALL",
              date_from: Optional[str] = None, date_to: Optional[str] = None,
              available_days: Optional[List[dict]] = None,
              all_days: bool = False, trip_id: Optional[str] = None) -> dict:
    """Build the summary for `trips` (already filtered to the date range and
    direction). `trips` items need trip_id, direction, jeep_code, status,
    start_time, end_time, official_capacity."""
    trips = sorted(trips, key=lambda t: (t.start_time or datetime.min, t.trip_id), reverse=True)

    total = _Acc()
    by_dir: Dict[str, _Acc] = {}
    windows: Dict[tuple, _Acc] = {}
    days: Dict[str, _Acc] = {}
    day_dirs: Dict[str, Dict[str, set]] = {}
    trip_rows: List[dict] = []
    excluded: Dict[str, int] = {}
    eligible_ids: List[str] = []

    for t in trips:
        gs = groups_by_trip.get(t.trip_id, [])
        cap = t.official_capacity if (t.official_capacity or 0) > 0 else None
        vehicle = t.jeep_code or t.trip_id
        n = sum(g.n for g in gs)
        reason = exclusion_reason(_status(t), cap, n)
        acc = _Acc()
        for g in gs:
            acc.add(g, cap, t.trip_id, vehicle)
        row_stats = acc.out(with_load=cap is not None)
        first = min((g.first for g in gs if g.first), default=None)
        last = max((g.last for g in gs if g.last), default=None)
        end = t.end_time or last
        duration = round((end - t.start_time).total_seconds() / 60, 1) if (end and t.start_time) else None
        day = service_day(t.start_time)
        trip_rows.append({
            "trip_id": t.trip_id,
            "direction": t.direction,
            "vehicle": t.jeep_code,
            "status": _status(t),
            "service_day": day,
            "start_time": t.start_time.isoformat() + "Z" if t.start_time else None,
            "end_time": t.end_time.isoformat() + "Z" if t.end_time else None,
            "first_reading": first.isoformat() + "Z" if first else None,
            "last_reading": last.isoformat() + "Z" if last else None,
            "duration_min": duration,
            "capacity": cap,
            "readings": n,
            "gps": {"good": acc.good, "acceptable": acc.acceptable, "poor": acc.poor},
            "reliable_gps_pct": row_stats["reliable_gps_pct"],
            "quality_status": quality_status(row_stats["reliable_gps_pct"]),
            "mean_load_factor_pct": row_stats["mean_load_factor_pct"],
            "above_capacity_pct": row_stats["above_capacity_pct"],
            "max_occupancy": row_stats["max_occupancy"],
            "eligible": reason is None,
            "exclusion_reason": reason,
        })
        if reason is not None:
            excluded[reason] = excluded.get(reason, 0) + 1
            continue

        eligible_ids.append(t.trip_id)
        dacc = by_dir.setdefault(t.direction, _Acc())
        day_acc = days.setdefault(day, _Acc())
        day_dirs.setdefault(day, {}).setdefault(t.direction, set()).add(t.trip_id)
        for g in gs:
            total.add(g, cap, t.trip_id, vehicle)
            dacc.add(g, cap, t.trip_id, vehicle)
            day_acc.add(g, cap, t.trip_id, vehicle)
            w = window_for_utc_hour(g.hour_utc)
            windows.setdefault((t.direction, w), _Acc()).add(g, cap, t.trip_id, vehicle)
            if direction == "ALL":
                windows.setdefault(("ALL", w), _Acc()).add(g, cap, t.trip_id, vehicle)

    dirs_out = [d for d in DIRECTIONS if direction in ("ALL", d)]
    window_dirs = dirs_out + (["ALL"] if direction == "ALL" else [])
    window_rows = []
    for d in window_dirs:
        for name, rng in WINDOWS:
            stats = windows.get((d, name), _Acc()).out()
            window_rows.append({"direction": d, "window": name, "range": rng, **stats})

    return {
        "scope": {
            "direction": direction,
            "date_from": date_from,
            "date_to": date_to,
            "timezone": TIMEZONE,
            "max_days": MAX_DAYS,
            "service_days": sorted(days),
            "all_days": bool(all_days and not trip_id),
            "trip_id": trip_id,
        },
        "eligibility": {
            "rule": RULE_TEXT,
            "min_readings": MIN_READINGS,
            "eligible_trips": len(eligible_ids),
            "excluded": excluded,
        },
        "aggregation": AGGREGATION_TEXT,
        "totals": total.out(),
        "by_direction": {d: by_dir.get(d, _Acc()).out() for d in dirs_out},
        "windows": window_rows,
        "days": [
            {"date": d, **days[d].out(),
             "trips_by_direction": {k: len(v) for k, v in day_dirs.get(d, {}).items()}}
            for d in sorted(days)
        ],
        "trips": trip_rows,
        "eligible_trip_ids": eligible_ids,
        "available_days": available_days or [],
    }


def available_days(start_times: Iterable[Optional[datetime]]) -> List[dict]:
    """Service days with at least one completed trip, newest first."""
    counts: Dict[str, int] = {}
    for ts in start_times:
        d = service_day(ts)
        if d:
            counts[d] = counts.get(d, 0) + 1
    return [{"date": d, "trips": counts[d]} for d in sorted(counts, reverse=True)]


# ── Database access (shared by the scoped endpoints) ─────────────────────────

def scope_trips(db, date_from: str, date_to: str, direction: str, trip_id: Optional[str] = None):
    """Trip rows whose Manila service day falls in the range (any status);
    only `trip_id` when given."""
    from app.models.trip import Trip
    start, end = day_bounds_utc(date_from, date_to)
    q = db.query(Trip).filter(Trip.start_time >= start, Trip.start_time < end)
    if direction != "ALL":
        q = q.filter(Trip.direction == direction)
    if trip_id:
        q = q.filter(Trip.trip_id == trip_id)
    return q.all()


def scope_groups(db, date_from: str, date_to: str, direction: str,
                 trip_id: Optional[str] = None) -> Dict[str, List[Group]]:
    """Grouped reading statistics for the scope's trips: one SQL aggregation."""
    from sqlalchemy import case, extract, func
    from app.models.gps_log import GPSLog
    from app.models.trip import Trip
    start, end = day_bounds_utc(date_from, date_to)
    hour = extract("hour", GPSLog.timestamp)
    q = (db.query(
            GPSLog.trip_id, hour.label("h"), GPSLog.gps_quality_flag,
            func.count(GPSLog.id), func.sum(GPSLog.occupancy_count), func.max(GPSLog.occupancy_count),
            func.sum(case((GPSLog.occupancy_count > Trip.official_capacity, 1), else_=0)),
            func.min(GPSLog.timestamp), func.max(GPSLog.timestamp))
         .join(Trip, Trip.trip_id == GPSLog.trip_id)
         .filter(Trip.start_time >= start, Trip.start_time < end))
    if direction != "ALL":
        q = q.filter(Trip.direction == direction)
    if trip_id:
        q = q.filter(Trip.trip_id == trip_id)
    q = q.group_by(GPSLog.trip_id, hour, GPSLog.gps_quality_flag)
    out: Dict[str, List[Group]] = {}
    for tid, h, flag, n, s, mx, above, first, last in q.all():
        out.setdefault(tid, []).append(Group(
            int(h), str(getattr(flag, "value", flag)), int(n), int(s or 0), int(mx or 0),
            int(above or 0), first, last))
    return out


def eligible_trips(db, date_from: str, date_to: str, direction: str, trip_id: Optional[str] = None):
    """(eligible Trip rows newest first, {trip_id: (readings, newest log id)})
    under the shared rule. The version tuple lets callers cache per trip."""
    from sqlalchemy import func
    from app.models.gps_log import GPSLog
    trips = scope_trips(db, date_from, date_to, direction, trip_id)
    if not trips:
        return [], {}
    stats = {tid: (int(n), int(mx or 0)) for tid, n, mx in
             db.query(GPSLog.trip_id, func.count(GPSLog.id), func.max(GPSLog.id))
             .filter(GPSLog.trip_id.in_([t.trip_id for t in trips]))
             .group_by(GPSLog.trip_id).all()}
    keep = [t for t in trips
            if exclusion_reason(_status(t), t.official_capacity, stats.get(t.trip_id, (0, 0))[0]) is None]
    keep.sort(key=lambda t: (t.start_time, t.trip_id), reverse=True)
    return keep, {t.trip_id: stats.get(t.trip_id, (0, 0)) for t in keep}
