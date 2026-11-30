"""Route-constrained DISPLAY geometry and trip-aware demand segments.

Two kinds of geometry, never mixed:

  ANALYTICAL  the recorded GPS observations and the DBSCAN centroids. Every
              algorithm uses these. Nothing here reads them back into storage
              or changes them.
  DISPLAY     a representation drawn on the map: positions projected onto the
              direction's DISPLAY route, app/data/route_display_geometry.json
              (built offline by scripts/build_route_display_geometry.py): the
              analytical corridor polyline (corridor.py) moved onto the OSM
              centre-line of the route's own road, one-way carriageways only in
              the direction of travel, never more than 20 m from the
              analytical polyline. Display coordinates are always returned
              alongside the analytical ones, never in their place.

Display path (match_track / display_pieces)
-------------------------------------------
Each trip's readings, in time order, are projected onto ITS direction's
polyline (one polyline per direction, so the opposite carriageway or a
parallel road is never a candidate). Continuity rules:

  * the search for the next reading is limited to a window along the route,
    from BACK_TOL_M behind the previous position to what the vehicle could
    plausibly cover since (MAX_SPEED_MS x elapsed time + FORWARD_SLACK_M), so
    a reading cannot jump to a far part of the route that happens to be near,
    and a GPS spike far ahead is not accepted (it would drag the display
    forward and hold later readings behind it);
  * the display never runs backwards (a jeepney does not reverse): a reading a
    little behind the previous one is held at the previous position;
  * a reading more than MAX_SNAP_M from the route, or only explicable beyond
    the plausible window, is NOT snapped and NOT drawn. An isolated one is a
    spike and the path continues along the route; REACQUIRE_N or more in a row
    are an off-route stretch or a GPS gap: the path breaks, and the next
    plausible reading anywhere on the route restarts it;
  * a forward jump over GAP_BREAK_M also breaks the path, so no line is
    invented across a missing stretch.

Because every displayed position lies on the polyline and progresses
monotonically, one unbroken run of readings is drawn as the polyline itself
between the run's first and last position: it follows the road, never a
chord across a block.

Demand segments (demand_segments)
---------------------------------
The previous map heat summed occupancy over every GPS reading, so a place
glowed in proportion to how many readings were taken there: dwell time and
logging frequency, not passengers (on the fixture, per-bin heat correlated
1.00 with the reading count). Here each trip contributes ONCE per route
segment: its mean occupancy over its own readings in that segment. A segment
reports the number of trips, the sum of those per-trip means and their mean
(passengers on board, averaged over trips), i.e. the same quantity the load
factor and demand tiers are built from, without reading-count or dwell
weighting. POOR-accuracy readings are excluded, as they are from DBSCAN.

Pure and deterministic: no database, no network.
"""
from __future__ import annotations

import bisect
import json
import math
from pathlib import Path
from dataclasses import dataclass
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

from app.analytics.corridor import haversine_m
from app.analytics.route_roads import POLYLINES

MAX_SNAP_M = 50.0         # farther than this from the route: not snapped
BACK_TOL_M = 40.0         # GPS jitter behind the previous position, held
GAP_BREAK_M = 300.0       # forward jump that breaks the drawn path
MAX_SPEED_MS = 25.0       # 90 km/h: bound on plausible progress
FORWARD_SLACK_M = 30.0    # GPS error allowance on top of that bound
REACQUIRE_N = 3           # consecutive unplaceable readings that break the path
SEGMENT_M = 50.0          # demand segment length along the route
HOTSPOT_SNAP_M = 50.0     # hotspot marker drawn on the route within this
STOP_SNAP_M = 100.0       # verified-stop marker drawn on the route within this


class Route:
    """One direction's polyline with cumulative chainage."""

    def __init__(self, pts: Sequence[Tuple[float, float]]):
        self.pts = [(float(a), float(b)) for a, b in pts]
        self.cum = [0.0]
        for (a1, o1), (a2, o2) in zip(self.pts, self.pts[1:]):
            self.cum.append(self.cum[-1] + haversine_m(a1, o1, a2, o2))
        self.length = self.cum[-1]

    def _project_seg(self, i: int, lat: float, lon: float):
        (a1, o1), (a2, o2) = self.pts[i], self.pts[i + 1]
        k = math.cos(math.radians(lat))
        ax, ay, bx, by = o1 * k, a1, o2 * k, a2
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy
        t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((lon * k - ax) * dx + (lat - ay) * dy) / l2))
        q_lat, q_lon = ay + t * dy, (ax + t * dx) / k
        return haversine_m(lat, lon, q_lat, q_lon), self.cum[i] + t * (self.cum[i + 1] - self.cum[i]), q_lat, q_lon

    def locate(self, lat: float, lon: float, lo: Optional[float] = None, hi: Optional[float] = None):
        """(offset_m, chainage_m, lat, lon) of the nearest route point, optionally
        only among segments overlapping chainage [lo, hi]."""
        n = len(self.pts) - 1
        i0 = 0 if lo is None else max(0, bisect.bisect_right(self.cum, lo) - 1)
        i1 = n - 1 if hi is None else min(n - 1, bisect.bisect_right(self.cum, hi) - 1)
        best = (math.inf, 0.0, lat, lon)
        for i in range(i0, i1 + 1):
            r = self._project_seg(i, lat, lon)
            if r[0] < best[0]:
                best = r
        return best

    def point_at(self, ch: float) -> Tuple[float, float]:
        ch = max(0.0, min(self.length, ch))
        i = min(len(self.pts) - 2, max(0, bisect.bisect_right(self.cum, ch) - 1))
        seg = self.cum[i + 1] - self.cum[i]
        t = 0.0 if seg == 0 else (ch - self.cum[i]) / seg
        (a1, o1), (a2, o2) = self.pts[i], self.pts[i + 1]
        return a1 + t * (a2 - a1), o1 + t * (o2 - o1)

    def subpath(self, a: float, b: float) -> List[Tuple[float, float]]:
        """The polyline from chainage a to b (a <= b), vertices included."""
        out = [self.point_at(a)]
        i = bisect.bisect_right(self.cum, a)
        while i < len(self.cum) and self.cum[i] < b:
            out.append(self.pts[i])
            i += 1
        end = self.point_at(b)
        if end != out[-1]:
            out.append(end)
        return out


DISPLAY_GEOMETRY_FILE = Path(__file__).resolve().parent.parent / "data" / "route_display_geometry.json"


def _display_polylines() -> Dict[str, Sequence[Tuple[float, float]]]:
    """Display route per direction; the analytical polyline if the file is absent."""
    lines = dict(POLYLINES)
    if DISPLAY_GEOMETRY_FILE.exists():
        payload = json.loads(DISPLAY_GEOMETRY_FILE.read_text(encoding="utf-8"))
        for d, pts in payload.get("directions", {}).items():
            if d in lines and len(pts) >= 2:
                lines[d] = [(float(a), float(b)) for a, b in pts]
    return lines


ROUTES: Dict[str, Route] = {d: Route(p) for d, p in _display_polylines().items()}
ROUTE_SOURCE = ("route_display_geometry.json (OSM centre-line, display only)"
                if DISPLAY_GEOMETRY_FILE.exists() else "analytical corridor polyline")


def route_geometry() -> Dict[str, List[List[float]]]:
    """The display route of each direction as [lat, lon] lists: exactly the
    vertices trip paths are cut from (Route.subpath) and markers are placed on."""
    return {d: [[lat, lon] for lat, lon in r.pts] for d, r in ROUTES.items()}


@dataclass
class Matched:
    """One reading: raw (analytical) and display position. Raw is never altered."""
    raw_lat: float
    raw_lon: float
    chainage: Optional[float]          # None: off-route, not snapped
    display_lat: Optional[float]
    display_lon: Optional[float]
    moved_m: Optional[float]           # raw -> display distance
    break_before: bool                 # the drawn path restarts here


def match_track(points: Iterable, direction: str) -> List[Matched]:
    """Continuity-aware projection of one trip's readings (time order) onto its
    direction's route. Each point needs latitude, longitude, timestamp."""
    route = ROUTES[direction]
    out: List[Matched] = []
    prev_ch: Optional[float] = None
    prev_t = None
    misses = 0                                   # consecutive unplaced readings

    def unplaced(lat, lon):
        out.append(Matched(lat, lon, None, None, None, None, True))

    for p in points:
        lat, lon = float(p.latitude), float(p.longitude)
        if prev_ch is None or misses >= REACQUIRE_N:
            off, ch, _, _ = route.locate(lat, lon)          # (re)acquire anywhere
            if off > MAX_SNAP_M:
                misses += 1
                unplaced(lat, lon)
                continue
            brk = True
        else:
            dt = max(0.0, (p.timestamp - prev_t).total_seconds()) if prev_t is not None else 0.0
            lo = prev_ch - BACK_TOL_M
            hi = prev_ch + MAX_SPEED_MS * dt + FORWARD_SLACK_M
            off, ch, _, _ = route.locate(lat, lon, lo, hi)
            if off > MAX_SNAP_M or ch > hi or ch < lo:
                misses += 1                              # off-route, or a spike ahead/behind
                unplaced(lat, lon)
                continue
            ch = max(ch, prev_ch)                        # never runs backwards
            brk = ch - prev_ch > GAP_BREAK_M
        d_lat, d_lon = route.point_at(ch)
        out.append(Matched(lat, lon, ch, d_lat, d_lon, haversine_m(lat, lon, d_lat, d_lon), brk))
        prev_ch, prev_t, misses = ch, p.timestamp, 0
    return out


def display_pieces(matches: Sequence[Matched], direction: str) -> List[List[Tuple[float, float]]]:
    """Unbroken runs of placed readings, each drawn as the route itself between
    the run's first and last position. An unplaced reading (an isolated spike)
    is simply skipped; only a placed reading flagged break_before (after an
    off-route stretch, or across a GPS gap) starts a new run. Runs that never
    advance along the route are dropped."""
    route = ROUTES[direction]
    pieces: List[List[Tuple[float, float]]] = []
    start = last = None

    def close():
        if start is not None and last is not None and last > start:
            pieces.append([(round(a, 6), round(b, 6)) for a, b in route.subpath(start, last)])

    for m in matches:
        if m.chainage is None:
            continue
        if m.break_before or start is None:
            close()
            start = last = m.chainage
        else:
            last = m.chainage
    close()
    return pieces


def projection_stats(matches: Sequence[Matched]) -> dict:
    """How far the display moved readings (QA): never used to change data."""
    moved = sorted(m.moved_m for m in matches if m.moved_m is not None)
    total = len(matches)
    if not moved:
        return dict(points=total, matched=0, off_route=total)
    q = lambda f: round(moved[min(len(moved) - 1, int(f * (len(moved) - 1)))], 1)
    return dict(points=total, matched=len(moved), off_route=total - len(moved),
                median_m=q(.5), p75_m=q(.75), p95_m=q(.95), max_m=round(moved[-1], 1),
                within_10m_pct=round(100 * sum(x <= 10 for x in moved) / len(moved), 1),
                within_25m_pct=round(100 * sum(x <= 25 for x in moved) / len(moved), 1),
                beyond_50m_pct=round(100 * sum(x > 50 for x in moved) / len(moved), 1),
                breaks=sum(1 for m in matches if m.chainage is not None and m.break_before))


def demand_segments(tracks: Dict[str, Tuple[Sequence, Sequence[Matched]]], direction: str) -> List[dict]:
    """Trip-aware demand per SEGMENT_M of route. `tracks` maps trip_id to
    (points, matches) of that trip. Each trip contributes its mean occupancy
    once per segment it was observed in (POOR readings excluded)."""
    route = ROUTES[direction]
    per: Dict[int, Dict[str, List[int]]] = {}
    for tid, (points, matches) in tracks.items():
        for p, m in zip(points, matches):
            if m.chainage is None or str(p.gps_quality_flag).upper() == "POOR":
                continue
            seg = min(int(m.chainage // SEGMENT_M), int(route.length // SEGMENT_M))
            per.setdefault(seg, {}).setdefault(tid, []).append(int(p.occupancy_count))
    out = []
    for seg in sorted(per):
        trip_means = [sum(v) / len(v) for v in per[seg].values()]
        lat, lon = route.point_at(min(route.length, (seg + 0.5) * SEGMENT_M))
        out.append(dict(
            start_m=seg * SEGMENT_M, end_m=min(route.length, (seg + 1) * SEGMENT_M),
            lat=round(lat, 6), lon=round(lon, 6),
            trips=len(trip_means), trip_mean_sum=round(sum(trip_means), 3),
            mean_occupancy=round(sum(trip_means) / len(trip_means), 3),
            max_occupancy=max(max(v) for v in per[seg].values()),
            readings=sum(len(v) for v in per[seg].values()),
        ))
    return out


def display_position(lat: float, lon: float, direction: Optional[str], snap_m: float):
    """(display_lat, display_lon, offset_m) of an analytical point drawn on its
    direction's route, or None when the direction is unknown or the point is
    farther than snap_m (then the analytical position is drawn as it is)."""
    route = ROUTES.get(direction or "")
    if route is None:
        return None
    off, _, q_lat, q_lon = route.locate(float(lat), float(lon))
    return (round(q_lat, 7), round(q_lon, 7), round(off, 1)) if off <= snap_m else (None, None, round(off, 1))
