"""
Service summary — the one source for the inspector's route-wide figures.

Overview, Demand Hotspots, Stop Zones and Trips all read this, so the same
date and direction selection always yields the same trips, readings and
denominators on every page.

Definitions (also shown in the UI)
----------------------------------
Service day
    The Asia/Manila calendar date of a trip's start time. Timestamps are
    stored as naive UTC; Manila is UTC+8 with no daylight saving, so a fixed
    +8 h offset is exact.

Eligible trip
    status COMPLETED and at least MIN_READINGS recorded readings. ACTIVE
    trips are still recording, CANCELLED trips were abandoned, and a trip
    with fewer readings than that cannot describe a route run. Excluded trips
    are counted, by reason, and never silently dropped.

Reading
    One GPS log: a position plus the passenger count the conductor had
    entered at that moment, taken every few seconds. Readings are
    occupancy snapshots, not boarding events, so they are never summed into
    passenger totals.

Load factor
    occupancy / the trip's recorded seated capacity x 100, per reading.

Aggregation rule
    Means are READING-WEIGHTED: every reading counts once, whichever trip it
    came from. Readings arrive at a near-constant interval, so this
    approximates a time-weighted mean. No figure is an average of per-trip
    averages.

Time windows
    The four operating periods of algorithms.categorise_time (Manila time),
    non-overlapping: Morning Peak 06:00-08:59, Midday 09:00-15:59,
    Afternoon Peak 16:00-18:59, Off-Peak 19:00-05:59. A window with no
    readings reports None, never 0.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Dict, Iterable, List, Optional, Sequence

from app.analytics.algorithms import categorise_time

PHT_OFFSET = timedelta(hours=8)
TIMEZONE = "Asia/Manila"
MIN_READINGS = 20
DIRECTIONS = ("MALANDAY-RECTO", "RECTO-MALANDAY")

WINDOWS = (
    ("Morning Peak", "06:00–08:59"),
    ("Midday", "09:00–15:59"),
    ("Afternoon Peak", "16:00–18:59"),
    ("Off-Peak", "19:00–05:59"),
)

# Reliable GPS share at or above which a trip's positions are rated Good /
# Fair. Below FAIR the trip still counts for occupancy (the passenger count
# does not depend on GPS accuracy) but its stop locations are less certain.
QUALITY_GOOD_PCT = 90.0
QUALITY_FAIR_PCT = 70.0


@dataclass
class Reading:
    timestamp: datetime            # naive UTC
    occupancy: int
    quality: str                   # GOOD | ACCEPTABLE | POOR


def service_day(ts_utc: Optional[datetime]) -> Optional[str]:
    """Asia/Manila calendar date (YYYY-MM-DD) of a naive-UTC timestamp."""
    if ts_utc is None:
        return None
    return (ts_utc + PHT_OFFSET).date().isoformat()


def day_bounds_utc(day_from: Optional[str], day_to: Optional[str]):
    """Naive-UTC [start, end) covering Manila days day_from..day_to inclusive."""
    start = end = None
    if day_from:
        d = date.fromisoformat(day_from)
        start = datetime(d.year, d.month, d.day) - PHT_OFFSET
    if day_to:
        d = date.fromisoformat(day_to) + timedelta(days=1)
        end = datetime(d.year, d.month, d.day) - PHT_OFFSET
    return start, end


def _pct(num: float, den: float) -> Optional[float]:
    return round(num / den * 100, 2) if den else None


class _Acc:
    """Reading-weighted accumulator for one group of readings."""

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

    def add(self, r: Reading, capacity: int, trip_id: str, vehicle: str):
        self.readings += 1
        self.lf_sum += r.occupancy / capacity * 100 if capacity else 0.0
        self.occ_sum += r.occupancy
        if r.occupancy > capacity:
            self.above += 1
        self.max_occ = r.occupancy if self.max_occ is None else max(self.max_occ, r.occupancy)
        self.trips.add(trip_id)
        self.vehicles.add(vehicle)
        if r.quality == "GOOD":
            self.good += 1
        elif r.quality == "ACCEPTABLE":
            self.acceptable += 1
        else:
            self.poor += 1

    def out(self) -> dict:
        n = self.readings
        return {
            "trips": len(self.trips),
            "vehicles": len(self.vehicles),
            "readings": n,
            "mean_occupancy": round(self.occ_sum / n, 2) if n else None,
            "mean_load_factor_pct": round(self.lf_sum / n, 2) if n else None,
            "above_capacity_pct": _pct(self.above, n),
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


def exclusion_reason(status: str, readings: int) -> Optional[str]:
    if status == "ACTIVE":
        return "Still recording"
    if status == "CANCELLED":
        return "Cancelled"
    if status != "COMPLETED":
        return f"Status {status}"
    if readings < MIN_READINGS:
        return f"Fewer than {MIN_READINGS} readings"
    return None


def summarize(trips: Sequence, readings_by_trip: Dict[str, List[Reading]],
              direction: str = "ALL",
              date_from: Optional[str] = None, date_to: Optional[str] = None,
              available_days: Optional[List[dict]] = None) -> dict:
    """Build the summary for `trips` (already filtered to the date range and
    direction). `trips` items need trip_id, direction, jeep_code, status,
    start_time, end_time, official_capacity."""
    trips = sorted(trips, key=lambda t: t.start_time or datetime.min, reverse=True)

    total = _Acc()
    by_dir: Dict[str, _Acc] = {}
    windows: Dict[tuple, _Acc] = {}
    days: Dict[str, _Acc] = {}
    day_dirs: Dict[str, Dict[str, set]] = {}
    trip_rows: List[dict] = []
    excluded: Dict[str, int] = {}
    eligible_ids: List[str] = []

    for t in trips:
        rs = readings_by_trip.get(t.trip_id, [])
        cap = t.official_capacity or 26
        vehicle = t.jeep_code or t.trip_id
        reason = exclusion_reason(str(getattr(t.status, "value", t.status)), len(rs))
        acc = _Acc()
        for r in rs:
            acc.add(r, cap, t.trip_id, vehicle)
        row_stats = acc.out()
        first = min((r.timestamp for r in rs), default=None)
        last = max((r.timestamp for r in rs), default=None)
        end = t.end_time or last
        duration = round((end - t.start_time).total_seconds() / 60, 1) if (end and t.start_time) else None
        day = service_day(t.start_time)
        trip_rows.append({
            "trip_id": t.trip_id,
            "direction": t.direction,
            "vehicle": t.jeep_code,
            "status": str(getattr(t.status, "value", t.status)),
            "service_day": day,
            "start_time": t.start_time.isoformat() + "Z" if t.start_time else None,
            "end_time": t.end_time.isoformat() + "Z" if t.end_time else None,
            "first_reading": first.isoformat() + "Z" if first else None,
            "last_reading": last.isoformat() + "Z" if last else None,
            "duration_min": duration,
            "capacity": cap,
            "readings": row_stats["readings"],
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
        for r in rs:
            total.add(r, cap, t.trip_id, vehicle)
            dacc.add(r, cap, t.trip_id, vehicle)
            day_acc.add(r, cap, t.trip_id, vehicle)
            w = categorise_time(r.timestamp)
            windows.setdefault((t.direction, w), _Acc()).add(r, cap, t.trip_id, vehicle)
            if direction == "ALL":
                windows.setdefault(("ALL", w), _Acc()).add(r, cap, t.trip_id, vehicle)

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
            "service_days": sorted(days),
        },
        "eligibility": {
            "rule": (f"Completed trips with at least {MIN_READINGS} recorded readings. "
                     "Active and cancelled trips are excluded."),
            "min_readings": MIN_READINGS,
            "eligible_trips": len(eligible_ids),
            "excluded": excluded,
        },
        "aggregation": ("Reading-weighted: every reading counts once. Load factor = "
                        "occupancy / the trip's seated capacity x 100."),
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
