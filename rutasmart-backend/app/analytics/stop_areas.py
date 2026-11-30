"""
Stop areas for an inspector scope: EVERY eligible trip, never a sample.

Why not one DBSCAN over all merged points
-----------------------------------------
/analytics/merged/run-all clusters the merged GPS points of up to 50 trips
with fixed eps / min_samples. Its output depends on how many trips are
merged: more trips put more slow-moving readings along the road, and the
fixed density threshold then chains neighbouring stops into one area (on the
fixture, 6 trips give 31 areas while the same trips replicated 4x give 3),
and its cost grows super-linearly with points. A ranking over a date range
would therefore change with the size of the range, not with what happened.

Method used here (deterministic, linear in trips, bounded)
----------------------------------------------------------
1. Per trip: the study's own single-trip stop detection, run_dbscan with
   the same parameters as /analytics/{trip_id}/dbscan (eps 50 m,
   min_samples 5, POOR readings and MOVING points excluded). Each detected
   cluster is one STOP VISIT by that trip. MOVING clusters are dropped.
2. Across trips: visits whose centres lie within GROUP_EPS_M of each other
   are grouped (DBSCAN, min_samples 1, input sorted for determinism). A
   group is a STOP AREA: a place where distinct trips stopped.
3. Support per area: distinct trips, distinct vehicles, visits, GPS readings
   (dwell, for reference only), the window each visit's readings mostly fell
   in, and a reading-weighted mean load factor using each trip's own seats.

Every eligible trip in the scope is processed (in chunks, so memory stays
bounded). A scope with more than MAX_TRIPS eligible trips is refused with
the counts, never sampled. Per-trip results are cached (a completed trip's
readings do not change), so repeated scopes are cheap.

The route heat is built the same way: each trip's mean occupancy per 50 m
route segment (route_display.demand_segments for that trip alone), averaged
over all eligible trips — identical to computing it over all trips at once.

Nothing here is a boarding count: a stop area says vehicles stopped there.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from typing import Callable, Dict, List, Sequence

import numpy as np

from app.analytics import route_display as rd
from app.analytics.algorithms import run_dbscan
from app.analytics.corridor import EARTH_RADIUS_M

EPS_M = 50.0          # per-trip stop detection: the study's defaults
MIN_SAMPLES = 5
GROUP_EPS_M = 50.0    # visits of different trips within this distance form one area
MAX_TRIPS = 400       # eligible trips per request; above this the request is refused
CHUNK = 25            # trips loaded per database round trip
_CACHE_MAX = 5000

METHOD_TEXT = (
    "Each eligible trip's stops are detected on that trip alone (DBSCAN, 50 m, 5 readings; "
    "inaccurate and moving readings excluded). Stops of different trips within 50 m of each "
    "other form one stop area. Every eligible trip in the selection is included.")


class ScopeTooLarge(Exception):
    def __init__(self, eligible: int):
        super().__init__(eligible)
        self.eligible = eligible


@dataclass(frozen=True)
class Visit:
    trip_id: str
    lat: float
    lon: float
    readings: int
    occ_sum: int
    max_occ: int
    window: str
    queue: bool          # CREEPING_QUEUE rather than TRUE_STOP


@dataclass(frozen=True)
class TripEvidence:
    visits: tuple
    segments: tuple      # per-trip demand segments (dicts), one trip each


_cache: "OrderedDict[tuple, TripEvidence]" = OrderedDict()


def clear_cache():
    _cache.clear()


def trip_evidence(points: Sequence, trip_id: str, capacity: int, direction: str) -> TripEvidence:
    res = run_dbscan(list(points), capacity, EPS_M, MIN_SAMPLES)
    visits = tuple(
        Visit(trip_id, float(c.centroid_lat), float(c.centroid_lon), int(c.point_count),
              int(c.occupancy_sum or 0), int(c.max_occupancy), c.peak_period,
              c.cluster_type == "CREEPING_QUEUE")
        for c in res["clusters"] if c.cluster_type != "MOVING"
    )
    segs: tuple = ()
    if direction in rd.ROUTES and points:
        matches = rd.match_track(points, direction)
        segs = tuple(rd.demand_segments({trip_id: (points, matches)}, direction))
    return TripEvidence(visits, segs)


def _cached(key: tuple, compute: Callable[[], TripEvidence]) -> TripEvidence:
    hit = _cache.get(key)
    if hit is not None:
        _cache.move_to_end(key)
        return hit
    val = compute()
    _cache[key] = val
    if len(_cache) > _CACHE_MAX:
        _cache.popitem(last=False)
    return val


def group_visits(visits: Sequence[Visit]) -> List[List[Visit]]:
    """Group visits of all trips by location. Deterministic: sorted input."""
    if not visits:
        return []
    from sklearn.cluster import DBSCAN
    ordered = sorted(visits, key=lambda v: (v.trip_id, round(v.lat, 7), round(v.lon, 7), v.readings))
    coords = np.radians(np.array([[v.lat, v.lon] for v in ordered]))
    labels = DBSCAN(eps=GROUP_EPS_M / EARTH_RADIUS_M, min_samples=1,
                    metric="haversine", algorithm="ball_tree").fit(coords).labels_
    groups: Dict[int, List[Visit]] = {}
    for v, lab in zip(ordered, labels):
        groups.setdefault(int(lab), []).append(v)
    return list(groups.values())


def _dist_m(a_lat, a_lon, b_lat, b_lon) -> float:
    from app.analytics.corridor import haversine_m
    return haversine_m(a_lat, a_lon, b_lat, b_lon)


def build_areas(visits: Sequence[Visit], trips_meta: Dict[str, tuple]) -> List[dict]:
    """trips_meta: trip_id -> (vehicle, capacity)."""
    areas = []
    for g in group_visits(visits):
        lat = sum(v.lat for v in g) / len(g)          # each visit counts once (not dwell-weighted)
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
            "visit_count": len(g),
            "gps_readings": readings,
            "mean_load_factor_pct": round(lf_sum / readings, 2) if readings else None,
            "max_occupancy": max(v.max_occ for v in g),
            "trips_by_window": {k: len(s) for k, s in sorted(by_window.items())},
            "queue_visits": queues,
            "cluster_type": "CREEPING_QUEUE" if queues * 2 > len(g) else "TRUE_STOP",
            "spread_m": round(max(_dist_m(lat, lon, v.lat, v.lon) for v in g), 1),
            "_trip_ids": trips,
        })
    areas.sort(key=lambda a: (-a["trip_count"], -a["visit_count"], a["centroid_lat"], a["centroid_lon"]))
    for i, a in enumerate(areas, start=1):
        a["cluster_id"] = i
        a.pop("_trip_ids")
    return areas


def combine_segments(per_trip: Sequence[Sequence[dict]]) -> List[dict]:
    """Average per-trip segment means over trips (same result as demand_segments over all)."""
    acc: Dict[float, dict] = {}
    for segs in per_trip:
        for s in segs:
            a = acc.setdefault(s["start_m"], {**s, "trips": 0, "trip_mean_sum": 0.0, "max_occupancy": 0, "readings": 0})
            a["trips"] += s["trips"]
            a["trip_mean_sum"] += s["trip_mean_sum"]
            a["max_occupancy"] = max(a["max_occupancy"], s["max_occupancy"])
            a["readings"] += s["readings"]
    out = []
    for k in sorted(acc):
        a = acc[k]
        a["trip_mean_sum"] = round(a["trip_mean_sum"], 3)
        a["mean_occupancy"] = round(a["trip_mean_sum"] / a["trips"], 3)
        out.append(a)
    return out


def compute(trips: Sequence, counts: Dict[str, int], direction: str,
            fetch_points: Callable[[List[str]], Dict[str, list]]) -> dict:
    """trips: eligible Trip rows (newest first). fetch_points(ids) -> {id: [GPSPoint]}."""
    if len(trips) > MAX_TRIPS:
        raise ScopeTooLarge(len(trips))
    meta = {t.trip_id: (t.jeep_code or t.trip_id, t.official_capacity) for t in trips}
    evidence: Dict[str, TripEvidence] = {}
    todo = []
    for t in trips:
        key = (t.trip_id, counts.get(t.trip_id, 0), t.official_capacity, direction)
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
            evidence[t.trip_id] = _cached(
                key, lambda t=t: trip_evidence(pts.get(t.trip_id, []), t.trip_id, t.official_capacity, direction))
        del pts
    visits = [v for t in trips for v in evidence[t.trip_id].visits]
    return {
        "areas": build_areas(visits, meta),
        "segments": combine_segments([evidence[t.trip_id].segments for t in trips]),
        "trips_included": len(trips),
    }
