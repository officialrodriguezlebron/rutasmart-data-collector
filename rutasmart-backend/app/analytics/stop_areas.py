"""
Stop areas for an inspector scope: EVERY eligible trip, never a sample.

Why not one DBSCAN over all merged points
-----------------------------------------
/analytics/merged/run-all clusters the merged GPS points of up to 50 trips
with fixed eps / min_samples. Its output depends on how many trips are
merged: more trips put more slow-moving readings along the road, and the
fixed density threshold then chains neighbouring stops into one area (on the
fixture, 6 trips give 31 areas while the same trips replicated 4x give 3).

Method used here (deterministic, order-independent, linear in trips)
---------------------------------------------------------------------
1. Per trip: the study's own single-trip stop detection, run_dbscan with
   the same parameters as /analytics/{trip_id}/dbscan (eps 50 m,
   min_samples 5; POOR readings and MOVING points excluded). Each detected
   cluster is a stop of that trip; its stay(s) there are counted as visits
   (a trip that leaves and comes back counts twice, algorithms.VISIT_GAP_S).
2. Across trips, by position ALONG THE ROUTE: every stop is projected onto
   its direction's route line (chainage). The visit density along the route
   (each stop counted once, smoothed with a Gaussian of SMOOTH_M) is split
   into areas at its low points; peaks closer than MIN_SEP_M, or separated
   only by a shallow dip, form one area. Unlike distance-chaining (DBSCAN
   with min_samples 1, used in the previous version), the density shape
   converges as trips are added, so a long date range does not merge
   neighbouring stops that a short range keeps apart. Stops farther than
   OFF_ROUTE_M from the route are grouped among themselves by location.
   Resolution: stops less than about MIN_SEP_M apart along the road are
   reported as one area.
3. Support per area: distinct trips, distinct vehicles, visits, GPS readings
   (dwell, for reference only), the window each stop's readings mostly fell
   in, and a reading-weighted mean load factor using each trip's own seats.

Bounds: at most MAX_TRIPS eligible trips per request (refused, never
sampled, above that). Cold cost is ~0.35 s per trip on a laptop (route
matching dominates), so MAX_TRIPS keeps a cold request near a minute, inside
the client's 120 s heavy timeout. Per-trip results are cached in a compact
form (key includes the trip's reading count and newest log id).

The route heat is built per trip too (route_display.demand_segments for one
trip) and averaged over all eligible trips — identical to computing it over
all trips at once.

Nothing here is a boarding count: a stop area says vehicles stopped there.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from typing import Callable, Dict, List, Sequence

import numpy as np

from app.analytics import route_display as rd
from app.analytics.algorithms import run_dbscan
from app.analytics.corridor import EARTH_RADIUS_M, haversine_m
from app.analytics.service_summary import window_for_utc_hour

EPS_M = 50.0          # per-trip stop detection: the study's defaults
MIN_SAMPLES = 5
SMOOTH_M = 12.0       # Gaussian smoothing of the visit density along the route
MIN_SEP_M = 40.0      # peaks closer than this are one area
DIP_RATIO = 0.7       # ...and so are peaks whose separating dip is >= 70% of the lower peak
BIN_M = 2.0
OFF_ROUTE_M = 50.0    # stops farther than this from the route are grouped by location
MAX_TRIPS = 150       # eligible trips per request; above this the request is refused
CROWD_PCT = 100.0     # a stretch is "above seated capacity" when its mean load exceeds this
STRETCH_MIN_M = 150.0 # shorter runs are left out (a few readings, not a stretch of road)
STRETCH_GAP_SEGS = 1  # one quieter segment inside a run does not split it
CHUNK = 25            # trips loaded per database round trip
_CACHE_MAX = 1000     # compact per-trip entries (~35 KB each)

METHOD_TEXT = (
    "Each eligible trip's stops are detected on that trip alone (DBSCAN, 50 m, 5 readings; "
    "inaccurate and moving readings excluded). Stops of all trips are then grouped by where "
    "they lie along the route: each peak in how often trips stopped is one stop area (stops "
    "under about 40 m apart count as one). Every eligible trip in the selection is included.")


class ScopeTooLarge(Exception):
    def __init__(self, eligible: int):
        super().__init__(eligible)
        self.eligible = eligible


@dataclass(frozen=True)
class Visit:
    """One per-trip stop (a DBSCAN cluster of that trip)."""
    trip_id: str
    lat: float
    lon: float
    readings: int
    occ_sum: int
    max_occ: int
    window: str
    queue: bool          # CREEPING_QUEUE rather than TRUE_STOP
    visits: int = 1      # separate stays of this trip at this stop


@dataclass(frozen=True)
class TripEvidence:
    visits: tuple
    segments: tuple      # (segment index, trip mean occupancy, max occupancy, readings)
    window_loads: tuple = ()   # (time window, segment index, trip mean load % of seats, readings)


_cache: "OrderedDict[tuple, TripEvidence]" = OrderedDict()


def clear_cache():
    _cache.clear()


def trip_evidence(points: Sequence, trip_id: str, capacity: int, direction: str) -> TripEvidence:
    res = run_dbscan(list(points), capacity, EPS_M, MIN_SAMPLES)
    visits = tuple(
        Visit(trip_id, float(c.centroid_lat), float(c.centroid_lon), int(c.point_count),
              int(c.occupancy_sum or 0), int(c.max_occupancy), c.peak_period,
              c.cluster_type == "CREEPING_QUEUE", int(c.visit_count or 1))
        for c in res["clusters"] if c.cluster_type != "MOVING"
    )
    segs: tuple = ()
    loads: tuple = ()
    if direction in rd.ROUTES and points:
        matches = rd.match_track(points, direction)
        segs = tuple(
            (int(s["start_m"] // rd.SEGMENT_M), float(s["trip_mean_sum"]), int(s["max_occupancy"]), int(s["readings"]))
            for s in rd.demand_segments({trip_id: (points, matches)}, direction))
        if capacity and capacity > 0:
            loads = window_load_segments(points, matches, capacity, direction)
    return TripEvidence(visits, segs, loads)


def window_load_segments(points: Sequence, matches: Sequence, capacity: int, direction: str) -> tuple:
    """One trip's mean load (% of its recorded seats) per time window and
    SEGMENT_M of route, POOR readings excluded (the same readings the route
    heat uses). Window = Manila time of the reading."""
    route = rd.ROUTES[direction]
    last = int(route.length // rd.SEGMENT_M)
    per: Dict[tuple, List[int]] = {}
    for p, m in zip(points, matches):
        if m.chainage is None or str(p.gps_quality_flag).upper() == "POOR":
            continue
        seg = min(int(m.chainage // rd.SEGMENT_M), last)
        per.setdefault((window_for_utc_hour(p.timestamp.hour), seg), []).append(int(p.occupancy_count))
    return tuple((w, seg, round(sum(v) / len(v) / capacity * 100, 3), len(v))
                 for (w, seg), v in sorted(per.items()))


def crowded_stretches(per_trip: Sequence[Sequence[tuple]], direction: str, min_trips: int = 2) -> List[dict]:
    """Stretches of route where, in one time window, the load averaged over
    trips was above seated capacity (> CROWD_PCT % of seats).

    Each trip counts once per segment (its own mean there), so one slow trip
    cannot outweigh the others. A segment needs readings from at least
    `min_trips` trips. Neighbouring segments join into a stretch (a gap of up
    to STRETCH_GAP_SEGS quieter segments is bridged); stretches shorter than
    STRETCH_MIN_M are dropped. Longest first within each window."""
    route = rd.ROUTES[direction]
    acc: Dict[tuple, list] = {}
    for segs in per_trip:
        for w, seg, load, _n in segs:
            a = acc.setdefault((w, seg), [0, 0.0])
            a[0] += 1
            a[1] += load
    out: List[dict] = []
    for w in sorted({k[0] for k in acc}):
        hot = sorted((seg, a[1] / a[0], a[0]) for (ww, seg), a in acc.items()
                     if ww == w and a[0] >= min_trips and a[1] / a[0] > CROWD_PCT)
        runs: List[list] = []
        for item in hot:
            if runs and item[0] - runs[-1][-1][0] <= STRETCH_GAP_SEGS + 1:
                runs[-1].append(item)
            else:
                runs.append([item])
        for r in runs:
            start = r[0][0] * rd.SEGMENT_M
            end = min(route.length, (r[-1][0] + 1) * rd.SEGMENT_M)
            if end - start < STRETCH_MIN_M:
                continue
            weight = sum(t for _s, _m, t in r)
            a_lat, a_lon = route.point_at(start)
            b_lat, b_lon = route.point_at(end)
            out.append(dict(
                window=w, start_m=round(start), end_m=round(end), length_m=round(end - start),
                mean_load_factor_pct=round(sum(m * t for _s, m, t in r) / weight, 1),
                peak_load_factor_pct=round(max(m for _s, m, _t in r), 1),
                trips=max(t for _s, _m, t in r),
                from_lat=round(a_lat, 6), from_lon=round(a_lon, 6),
                to_lat=round(b_lat, 6), to_lon=round(b_lon, 6),
            ))
    out.sort(key=lambda s: (s["window"], -s["length_m"], s["start_m"]))
    return out


# ── grouping ──────────────────────────────────────────────────────────────────

def _split_1d(ch: np.ndarray) -> List[np.ndarray]:
    """Indices of `ch` (sorted chainage, metres) per area: density peaks split
    at the minima between them."""
    if len(ch) == 1:
        return [np.arange(1)]
    lo, hi = ch[0] - 4 * SMOOTH_M, ch[-1] + 4 * SMOOTH_M
    edges = np.arange(lo, hi + BIN_M, BIN_M)
    hist = np.histogram(ch, bins=edges)[0].astype(float)
    sig = SMOOTH_M / BIN_M
    k = np.arange(-int(4 * sig), int(4 * sig) + 1)
    dens = np.convolve(hist, np.exp(-0.5 * (k / sig) ** 2), mode="same")
    centres = (edges[:-1] + edges[1:]) / 2
    peaks = [i for i in range(len(dens))
             if dens[i] > 0 and (i == 0 or dens[i] >= dens[i - 1]) and (i == len(dens) - 1 or dens[i] > dens[i + 1])]
    # merge peaks that are too close or separated by a shallow dip (repeat until stable)
    merged = True
    while merged and len(peaks) > 1:
        merged = False
        for j in range(len(peaks) - 1):
            a, b = peaks[j], peaks[j + 1]
            dip = dens[a:b + 1].min()
            if (centres[b] - centres[a]) < MIN_SEP_M or dip >= DIP_RATIO * min(dens[a], dens[b]):
                peaks.pop(j + 1 if dens[a] >= dens[b] else j)
                merged = True
                break
    bounds = []
    for a, b in zip(peaks, peaks[1:]):
        bounds.append(centres[a + int(np.argmin(dens[a:b + 1]))])
    labels = np.searchsorted(np.array(bounds), ch, side="right") if bounds else np.zeros(len(ch), int)
    return [np.flatnonzero(labels == g) for g in range(len(bounds) + 1) if np.any(labels == g)]


def group_visits(visits: Sequence[Visit], direction: str = "") -> List[List[Visit]]:
    """Group the stops of all trips into areas. Deterministic and independent
    of input order: everything is sorted first."""
    if not visits:
        return []
    ordered = sorted(visits, key=lambda v: (v.trip_id, round(v.lat, 7), round(v.lon, 7), v.readings))
    route = rd.ROUTES.get(direction)
    on, off = [], []
    for v in ordered:
        if route is not None:
            offset, chainage, _, _ = route.locate(v.lat, v.lon)
            if offset <= OFF_ROUTE_M:
                on.append((chainage, v))
                continue
        off.append(v)
    groups: List[List[Visit]] = []
    if on:
        on.sort(key=lambda cv: (cv[0], cv[1].trip_id, cv[1].lat, cv[1].lon))
        ch = np.array([c for c, _ in on])
        for idx in _split_1d(ch):
            groups.append([on[i][1] for i in idx])
    if off:
        from sklearn.cluster import DBSCAN
        coords = np.radians(np.array([[v.lat, v.lon] for v in off]))
        labels = DBSCAN(eps=EPS_M / EARTH_RADIUS_M, min_samples=1,
                        metric="haversine", algorithm="ball_tree").fit(coords).labels_
        by: Dict[int, List[Visit]] = {}
        for v, lab in zip(off, labels):
            by.setdefault(int(lab), []).append(v)
        groups.extend(by[k] for k in sorted(by))
    return groups


def build_areas(visits: Sequence[Visit], trips_meta: Dict[str, tuple], direction: str = "") -> List[dict]:
    """trips_meta: trip_id -> (vehicle, capacity)."""
    areas = []
    for g in group_visits(visits, direction):
        lat = sum(v.lat for v in g) / len(g)          # each stop counts once (not dwell-weighted)
        lon = sum(v.lon for v in g) / len(g)
        trips = sorted({v.trip_id for v in g})
        readings = sum(v.readings for v in g)
        lf_sum = sum(v.occ_sum / trips_meta[v.trip_id][1] * 100 for v in g)
        by_window: Dict[str, set] = {}
        for v in g:
            by_window.setdefault(v.window, set()).add(v.trip_id)
        queues = sum(1 for v in g if v.queue)
        areas.append({
            "centroid_lat": round(lat, 7),
            "centroid_lon": round(lon, 7),
            "trip_count": len(trips),
            "vehicle_count": len({trips_meta[t][0] for t in trips}),
            "visit_count": sum(v.visits for v in g),
            "gps_readings": readings,
            "mean_load_factor_pct": round(lf_sum / readings, 2) if readings else None,
            "max_occupancy": max(v.max_occ for v in g),
            "trips_by_window": {k: len(s) for k, s in sorted(by_window.items())},
            "queue_visits": queues,
            "cluster_type": "CREEPING_QUEUE" if queues * 2 > len(g) else "TRUE_STOP",
            "spread_m": round(max(haversine_m(lat, lon, v.lat, v.lon) for v in g), 1),
        })
    areas.sort(key=lambda a: (-a["trip_count"], -a["visit_count"], a["centroid_lat"], a["centroid_lon"]))
    for i, a in enumerate(areas, start=1):
        a["cluster_id"] = i
    return areas


def combine_segments(per_trip: Sequence[Sequence[tuple]], direction: str) -> List[dict]:
    """Average per-trip segment means over trips. Same output as
    route_display.demand_segments over all trips at once."""
    route = rd.ROUTES[direction]
    acc: Dict[int, list] = {}
    for segs in per_trip:
        for seg, mean, mx, n in segs:
            a = acc.setdefault(seg, [0, 0.0, 0, 0])
            a[0] += 1
            a[1] += mean
            a[2] = max(a[2], mx)
            a[3] += n
    out = []
    for seg in sorted(acc):
        trips, msum, mx, n = acc[seg]
        lat, lon = route.point_at(min(route.length, (seg + 0.5) * rd.SEGMENT_M))
        out.append(dict(
            start_m=seg * rd.SEGMENT_M, end_m=min(route.length, (seg + 1) * rd.SEGMENT_M),
            lat=round(lat, 6), lon=round(lon, 6),
            trips=trips, trip_mean_sum=round(msum, 3),
            mean_occupancy=round(msum / trips, 3), max_occupancy=mx, readings=n,
        ))
    return out


def compute(trips: Sequence, versions: Dict[str, tuple], direction: str,
            fetch_points: Callable[[List[str]], Dict[str, list]]) -> dict:
    """trips: eligible Trip rows (newest first); versions: trip_id -> (reading
    count, newest log id). fetch_points(ids) -> {id: [GPSPoint]}."""
    if len(trips) > MAX_TRIPS:
        raise ScopeTooLarge(len(trips))
    meta = {t.trip_id: (t.jeep_code or t.trip_id, t.official_capacity) for t in trips}
    evidence: Dict[str, TripEvidence] = {}
    todo = []
    for t in trips:
        key = (t.trip_id, versions.get(t.trip_id), t.official_capacity, direction)
        hit = _cache.get(key)
        if hit is not None:
            _cache.move_to_end(key)
            evidence[t.trip_id] = hit
        else:
            todo.append((t, key))
    for i in range(0, len(todo), CHUNK):
        chunk = todo[i:i + CHUNK]
        pts = fetch_points([t.trip_id for t, _ in chunk])
        for t, key in chunk:
            ev = trip_evidence(pts.get(t.trip_id, []), t.trip_id, t.official_capacity, direction)
            evidence[t.trip_id] = _cache[key] = ev
            if len(_cache) > _CACHE_MAX:
                _cache.popitem(last=False)
        del pts
    visits = [v for t in trips for v in evidence[t.trip_id].visits]
    return {
        "areas": build_areas(visits, meta, direction),
        "segments": combine_segments([evidence[t.trip_id].segments for t in trips], direction),
        "crowded_stretches": (crowded_stretches([evidence[t.trip_id].window_loads for t in trips], direction,
                                                min_trips=2 if len(trips) >= 2 else 1)
                              if direction in rd.ROUTES else []),
        "trips_included": len(trips),
    }
