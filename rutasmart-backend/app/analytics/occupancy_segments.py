"""
Historical recorded occupancy along MR-001, per route segment.

Question it answers for an inspector: along which parts of the route were
recorded jeepneys often at or above their recorded seated capacity, in which
direction and time window, and across how many trips?

What this is NOT: boardings (the app records how many are aboard, not who
got on or off), passenger demand, or a prediction of the next jeep. Nothing
here is shown to passengers or published as a stop zone.

Inputs (per eligible trip, service_summary.eligible_trips: COMPLETED, seats
recorded, >= 20 readings; Manila service day; one direction):
  GPS readings: latitude, longitude, gps_quality_flag, occupancy_count, and
  the reading time = gps_timestamp (the phone's GPS fix time) when present,
  else timestamp (server receive time). Stored readings are never altered.
  Trip: official_capacity (that trip's recorded seats), jeep_code.

Geometry: the approved field-traced line of the trip's direction
(app/data/routes/MR-001.route.v1.geojson via route_geometry), never the OSM
display line. Each direction is cut into SEGMENT_M segments by distance
along its own line (the two directions are separate lines).

Per trip (cached on the trip's readings, see TRIP_CACHE):
  1. A reading is VALID when its quality is GOOD or ACCEPTABLE (POOR, i.e.
     reported accuracy > 50 m, is excluded), it lies inside the Metro Manila
     GPS envelope (a swapped lon/lat pair falls outside and is rejected), and
     it projects onto the direction's line within MAX_OFFSET_M.
  2. Exposure: readings are ordered by time; the interval to the next
     reading (dt) is attributed to the reading that starts it, with its
     occupancy, segment and Manila time window. dt <= 0 is ignored; dt >
     MAX_GAP_S is an implausible gap and is excluded (not attributed),
     never stretched over the map.
  3. Per (segment, window): observed seconds, seconds at >= 100% of seats,
     seconds above 100%, and load-factor-seconds.

Per segment (for the selected days, direction and window):
  A trip SUPPORTS a segment when it has >= MIN_TRIP_SECONDS observed seconds
  from >= MIN_TRIP_READINGS valid readings there. Every figure uses
  supported trips only, EACH TRIP WEIGHTED ONCE (a jeep parked for ten
  minutes counts as one trip, not as ten minutes of everyone's time):
    at_capacity_pct  mean over supported trips of (time at >= 100% of that
                     trip's seats / that trip's observed time in the segment)
    above_capacity_pct  the same for > 100%
    trips_mostly_at_capacity  supported trips at >= 100% for at least half
                     of their observed time there
    typical_load_pct  median over supported trips of the trip's time-weighted
                     mean load factor (occupancy / seats x 100) there
  Support: "none" (no trip observed), "low" (fewer than MIN_TRIPS_FINDING
  supported trips: shown, never ranked) or "ok".

Bounds: every eligible trip in the selection is used (no sampling, no
150-trip limit). Readings are aggregated here, in batches of CHUNK trips;
raw readings never go to the browser. More than MAX_TRIPS eligible trips is
refused (ScopeTooLarge) rather than answered partially.
"""
from __future__ import annotations

import math
from collections import OrderedDict
from dataclasses import dataclass
from statistics import median
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

from app.analytics import route_geometry as rg
from app.analytics.service_summary import window_for_utc_hour

SEGMENT_M = 250.0          # readable on a phone, coarser than stop spacing
MAX_OFFSET_M = 50.0        # farther from the direction's line: off route, not used
MAX_GAP_S = 60.0           # a longer interval between readings is not attributed
MIN_TRIP_SECONDS = 20.0    # a trip supports a segment with this much observed time...
MIN_TRIP_READINGS = 3      # ...from at least this many valid readings
MIN_TRIPS_FINDING = 3      # supported trips before a segment is ranked
AT_CAPACITY = 1.0          # occupancy / seats at or above this = at seated capacity
MOSTLY = 0.5               # "mostly at capacity": at least half the observed time
MAX_TRIPS = 2000           # eligible trips per request; more is refused, never sampled
CHUNK = 25                 # trips loaded per database round trip
TRIP_CACHE_MAX = 4000
WINDOWS = ("Morning Peak", "Midday", "Afternoon Peak", "Off-Peak")

METHOD_TEXT = (
    f"Each direction's approved field-traced line is cut into {SEGMENT_M:.0f} m segments. "
    f"GOOD and ACCEPTABLE readings within {MAX_OFFSET_M:.0f} m of the line are used; POOR readings "
    f"(accuracy over 50 m), off-route readings and readings outside Metro Manila are not. "
    f"Each reading stands for the time until the next one (gaps over {MAX_GAP_S:.0f} s are left out). "
    f"A trip counts for a segment with at least {MIN_TRIP_SECONDS:.0f} s from {MIN_TRIP_READINGS} readings "
    f"there, and every trip counts once, so a parked jeep cannot outweigh the others. "
    f"At seated capacity = passengers aboard at or above that trip's recorded seats."
)


class ScopeTooLarge(Exception):
    def __init__(self, eligible: int):
        super().__init__(eligible)
        self.eligible = eligible


# ── Geometry ───────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class _Line:
    pts: np.ndarray          # (m+1, 2) lat, lon
    a: np.ndarray            # (m, 2) segment starts, local metres (x, y)
    d: np.ndarray            # (m, 2) segment vectors, local metres
    d2: np.ndarray           # (m,) squared lengths, local metres (for the projection fraction only)
    seg_m: np.ndarray        # (m,) true (haversine) segment lengths, metres
    cum: np.ndarray          # (m+1,) chainage at each vertex, haversine metres
    lat0: float
    kx: float
    ky: float

    @property
    def length(self) -> float:
        return float(self.cum[-1])


_LINES: Dict[str, _Line] = {}


def line_for(direction: str) -> _Line:
    """The direction's approved line, prepared for vectorised projection."""
    if direction not in _LINES:
        pts = np.asarray(rg.line(direction), dtype=float)          # (lat, lon), validated on load
        lat0 = float(pts[:, 0].mean())
        kx = math.cos(math.radians(lat0)) * 111320.0
        ky = 110574.0
        xy = np.column_stack(((pts[:, 1] - pts[0, 1]) * kx, (pts[:, 0] - pts[0, 0]) * ky))
        d = xy[1:] - xy[:-1]
        # Distances ALONG the line use the project's haversine (route_geometry), so
        # segment boundaries sit where the approved line's own lengths put them;
        # the flat projection only picks the nearest piece and the fraction along it.
        seg_m = np.array([rg.haversine_m(a[0], a[1], b[0], b[1]) for a, b in zip(pts[:-1], pts[1:])])
        _LINES[direction] = _Line(pts, xy[:-1], d, (d ** 2).sum(axis=1), seg_m,
                                  np.concatenate(([0.0], np.cumsum(seg_m))), lat0, kx, ky)
    return _LINES[direction]


def project(direction: str, lats, lons) -> Tuple[np.ndarray, np.ndarray]:
    """(chainage m, offset m) of each point on the direction's line."""
    ln = line_for(direction)
    lats = np.asarray(lats, dtype=float)
    lons = np.asarray(lons, dtype=float)
    if lats.size == 0:
        return np.zeros(0), np.zeros(0)
    p = np.column_stack(((lons - ln.pts[0, 1]) * ln.kx, (lats - ln.pts[0, 0]) * ln.ky))     # (n, 2)
    d2 = np.where(ln.d2 > 0, ln.d2, 1.0)[None, :]
    chain = np.empty(len(p))
    offset = np.empty(len(p))
    for s in range(0, len(p), 1000):                     # bounded memory: 1000 x segments at a time
        rel = p[s:s + 1000, None, :] - ln.a[None, :, :]                                     # (b, m, 2)
        t = np.clip((rel * ln.d[None, :, :]).sum(axis=2) / d2, 0.0, 1.0)
        diff = rel - t[:, :, None] * ln.d[None, :, :]
        dist = np.hypot(diff[:, :, 0], diff[:, :, 1])                                        # (b, m)
        j = dist.argmin(axis=1)
        rows = np.arange(len(j))
        chain[s:s + 1000] = ln.cum[j] + t[rows, j] * ln.seg_m[j]
        offset[s:s + 1000] = dist[rows, j]
    return chain, offset


def segment_count(direction: str) -> int:
    return int(math.ceil(line_for(direction).length / SEGMENT_M))


def point_at(direction: str, ch: float) -> Tuple[float, float]:
    ln = line_for(direction)
    ch = min(max(ch, 0.0), ln.length)
    i = int(min(len(ln.cum) - 2, max(0, np.searchsorted(ln.cum, ch, side="right") - 1)))
    seg = ln.cum[i + 1] - ln.cum[i]
    f = 0.0 if seg <= 0 else (ch - ln.cum[i]) / seg
    a, b = ln.pts[i], ln.pts[i + 1]
    return float(a[0] + f * (b[0] - a[0])), float(a[1] + f * (b[1] - a[1]))


def segment_path(direction: str, index: int) -> List[List[float]]:
    """[lat, lon] points of one segment, following the line's vertices."""
    ln = line_for(direction)
    s, e = index * SEGMENT_M, min(ln.length, (index + 1) * SEGMENT_M)
    out = [list(point_at(direction, s))]
    for k in range(len(ln.cum)):
        if s < ln.cum[k] < e:
            out.append([float(ln.pts[k, 0]), float(ln.pts[k, 1])])
    out.append(list(point_at(direction, e)))
    return [[round(a, 6), round(b, 6)] for a, b in out]


# ── Per trip ───────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class TripLoad:
    """One trip's exposure, per (segment, window):
    rows = ((segment, window, observed_s, at_s, above_s, load_s, readings), ...)"""
    rows: tuple
    readings: int
    used: int
    poor: int
    off_route: int
    outside: int
    gap_s: float


_cache: "OrderedDict[tuple, TripLoad]" = OrderedDict()


def clear_cache() -> None:
    _cache.clear()


def reading_time(p):
    """The phone's GPS fix time when recorded, else the server receive time."""
    return getattr(p, "gps_timestamp", None) or p.timestamp


def trip_load(points: Sequence, capacity: int, direction: str) -> TripLoad:
    """Exposure of one trip (see module docstring). `points` need latitude,
    longitude, gps_quality_flag, occupancy_count and a time (reading_time)."""
    pts = sorted((p for p in points if reading_time(p) is not None), key=reading_time)
    n = len(pts)
    if n == 0 or not capacity or capacity <= 0:
        return TripLoad((), n, 0, 0, 0, 0, 0.0)
    lat = np.array([float(p.latitude) for p in pts])
    lon = np.array([float(p.longitude) for p in pts])
    quality = [str(getattr(p.gps_quality_flag, "value", p.gps_quality_flag)).upper() for p in pts]
    poor = np.array([q == "POOR" for q in quality])
    inside = ((lat >= rg.ENVELOPE_LAT[0]) & (lat <= rg.ENVELOPE_LAT[1])
              & (lon >= rg.ENVELOPE_LON[0]) & (lon <= rg.ENVELOPE_LON[1]))
    chain = np.zeros(n)
    off = np.full(n, np.inf)
    idx = np.flatnonzero(inside)
    if idx.size:
        c, o = project(direction, lat[idx], lon[idx])
        chain[idx], off[idx] = c, o
    on_route = off <= MAX_OFFSET_M
    valid = ~poor & inside & on_route
    last_seg = segment_count(direction) - 1
    acc: Dict[tuple, list] = {}
    gap_s = 0.0
    for i in range(n - 1):
        dt = (reading_time(pts[i + 1]) - reading_time(pts[i])).total_seconds()
        if dt <= 0:
            continue
        if dt > MAX_GAP_S:
            gap_s += dt
            continue
        if not valid[i]:
            continue
        p = pts[i]
        seg = min(int(chain[i] // SEGMENT_M), last_seg)
        win = window_for_utc_hour(reading_time(p).hour)
        lf = float(p.occupancy_count) / float(capacity)
        a = acc.setdefault((seg, win), [0.0, 0.0, 0.0, 0.0, 0])
        a[0] += dt
        if lf >= AT_CAPACITY:
            a[1] += dt
        if lf > AT_CAPACITY:
            a[2] += dt
        a[3] += lf * 100.0 * dt
        a[4] += 1
    rows = tuple((seg, win, round(v[0], 3), round(v[1], 3), round(v[2], 3), round(v[3], 3), v[4])
                 for (seg, win), v in sorted(acc.items()))
    return TripLoad(rows, n, int(valid.sum()), int(poor.sum()), int((~poor & inside & ~on_route).sum()),
                    int((~inside).sum()), round(gap_s, 3))


# ── Per segment ────────────────────────────────────────────────────────────

def aggregate(loads: Sequence[Tuple[object, TripLoad]], direction: str, window: str = "ALL") -> dict:
    """loads: [(trip, TripLoad)], trip needs trip_id, jeep_code, start_time.
    Returns segments (all, in route order) and the data-quality totals."""
    from app.analytics.service_summary import service_day
    nseg = segment_count(direction)
    per: List[Dict[str, dict]] = [dict() for _ in range(nseg)]      # segment -> trip_id -> totals
    meta = {}
    for trip, load in loads:
        meta[trip.trip_id] = (trip.jeep_code or trip.trip_id, service_day(trip.start_time))
        for seg, win, obs, at, above, lsec, nread in load.rows:
            if window != "ALL" and win != window:
                continue
            t = per[seg].setdefault(trip.trip_id, {"obs": 0.0, "at": 0.0, "above": 0.0, "lsec": 0.0, "n": 0,
                                                   "windows": set()})
            t["obs"] += obs; t["at"] += at; t["above"] += above; t["lsec"] += lsec; t["n"] += nread
            t["windows"].add(win)
    ln = line_for(direction)
    segments = []
    for i in range(nseg):
        trips = per[i]
        sup = {tid: t for tid, t in trips.items() if t["obs"] >= MIN_TRIP_SECONDS and t["n"] >= MIN_TRIP_READINGS}
        k = len(sup)
        at_f = [t["at"] / t["obs"] for t in sup.values()]
        above_f = [t["above"] / t["obs"] for t in sup.values()]
        loads_t = [t["lsec"] / t["obs"] for t in sup.values()]
        windows = {w: sum(1 for t in sup.values() if w in t["windows"]) for w in WINDOWS}
        segments.append({
            "index": i,
            "start_m": round(i * SEGMENT_M),
            "end_m": round(min(ln.length, (i + 1) * SEGMENT_M)),
            "support": "none" if not trips else ("ok" if k >= MIN_TRIPS_FINDING else "low"),
            "trips_observed": len(trips),
            "trips_supported": k,
            "trips_too_brief": len(trips) - k,
            "vehicles": len({meta[tid][0] for tid in sup}),
            "service_days": len({meta[tid][1] for tid in sup}),
            "observed_s": round(sum(t["obs"] for t in sup.values()), 1),
            "at_capacity_pct": round(sum(at_f) / k * 100, 1) if k else None,
            "above_capacity_pct": round(sum(above_f) / k * 100, 1) if k else None,
            "trips_mostly_at_capacity": sum(1 for f in at_f if f >= MOSTLY),
            "typical_load_pct": round(median(loads_t), 1) if k else None,
            "trips_by_window": windows,
            "trip_ids": sorted(sup),
        })
    totals = {"readings": 0, "used": 0, "poor": 0, "off_route": 0, "outside": 0, "gap_s": 0.0}
    for _trip, load in loads:
        totals["readings"] += load.readings; totals["used"] += load.used; totals["poor"] += load.poor
        totals["off_route"] += load.off_route; totals["outside"] += load.outside; totals["gap_s"] += load.gap_s
    totals["gap_s"] = round(totals["gap_s"], 1)
    return {"segments": segments, "quality": totals}


def ranked(segments: Sequence[dict]) -> List[int]:
    """Indices of rankable segments (support ok), most often at capacity first."""
    ok = [s for s in segments if s["support"] == "ok"]
    ok.sort(key=lambda s: (-s["at_capacity_pct"], -s["trips_supported"], s["index"]))
    return [s["index"] for s in ok]


def compute(trips: Sequence, versions: Dict[str, tuple], direction: str, window: str,
            fetch_points: Callable[[List[str]], Dict[str, list]]) -> dict:
    """trips: eligible Trip rows; versions: trip_id -> (reading count, newest log id).
    fetch_points(ids) -> {trip_id: [points]} (one database round trip per CHUNK)."""
    if len(trips) > MAX_TRIPS:
        raise ScopeTooLarge(len(trips))
    geom = rg.SHA256
    loads: Dict[str, TripLoad] = {}
    todo = []
    for t in trips:
        key = (t.trip_id, versions.get(t.trip_id), t.official_capacity, direction, geom, SEGMENT_M, MAX_OFFSET_M, MAX_GAP_S)
        hit = _cache.get(key)
        if hit is not None:
            _cache.move_to_end(key)
            loads[t.trip_id] = hit
        else:
            todo.append((t, key))
    for i in range(0, len(todo), CHUNK):
        chunk = todo[i:i + CHUNK]
        pts = fetch_points([t.trip_id for t, _ in chunk])
        for t, key in chunk:
            load = trip_load(pts.get(t.trip_id, []), t.official_capacity, direction)
            loads[t.trip_id] = _cache[key] = load
            if len(_cache) > TRIP_CACHE_MAX:
                _cache.popitem(last=False)
        del pts
    out = aggregate([(t, loads[t.trip_id]) for t in trips], direction, window)
    out["trips_included"] = len(trips)
    out["trips_with_observations"] = sum(1 for t in trips if loads[t.trip_id].rows)
    out["ranked"] = ranked(out["segments"])
    return out
