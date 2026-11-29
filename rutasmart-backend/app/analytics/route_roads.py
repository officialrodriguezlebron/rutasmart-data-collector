"""Which road of the jeepney route a hotspot lies on (geographic fallback name).

Used only when no verified canonical stop names a hotspot. It answers one
narrow question, "which named road of the route is this centroid on?", from
app/data/route_roads.json: for each direction, consecutive stretches of the
route polyline (app/analytics/corridor.py) and the OpenStreetMap road each
stretch runs along. That file is generated offline by
scripts/build_route_roads.py from an OpenStreetMap snapshot (ODbL) and is
read-only here.

A road is returned only when the answer is not in doubt:

  * the centroid lies within ROAD_MAX_OFFSET_M of the direction's polyline,
    so it is on the route, not on a side street;
  * its position along the route falls inside one named stretch, at least
    ROAD_EDGE_MARGIN_M from either end, so a hotspot at a junction between
    two roads is never given one of them arbitrarily;
  * with no single direction (a mixed selection) both polylines must agree.

Anything else returns None and the caller uses a coordinate-based label.
A road name is never a stop name, a landmark or an intersection.

Pure and deterministic: no database, no network.
"""
from __future__ import annotations

import json
import math
from functools import lru_cache
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

from app.analytics.corridor import MR_CORRIDOR, RM_CORRIDOR, haversine_m

DATA_FILE = Path(__file__).resolve().parent.parent / "data" / "route_roads.json"

MR, RM = "MALANDAY-RECTO", "RECTO-MALANDAY"
POLYLINES: Dict[str, Sequence[Tuple[float, float]]] = {MR: MR_CORRIDOR, RM: RM_CORRIDOR}

ROAD_MAX_OFFSET_M = 40.0    # farther from the route than this: not on the route
ROAD_EDGE_MARGIN_M = 20.0   # this close to a change of road: ambiguous


def project_chainage(lat: float, lon: float,
                     poly: Sequence[Tuple[float, float]]) -> Tuple[float, float]:
    """(offset_m, chainage_m) of the nearest point on `poly` to (lat, lon).

    Nearest point per segment in a local equirectangular frame, distances by
    the project's Haversine. Chainage is metres along the polyline from its
    first vertex. The generator uses this same function, so the data file and
    the lookup always measure the route identically.
    """
    k = math.cos(math.radians(lat))
    best_off, best_ch, run = math.inf, 0.0, 0.0
    for (a1, o1), (a2, o2) in zip(poly, poly[1:]):
        ax, ay, bx, by = o1 * k, a1, o2 * k, a2
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy
        t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((lon * k - ax) * dx + (lat - ay) * dy) / l2))
        q_lat, q_lon = ay + t * dy, (ax + t * dx) / k
        off = haversine_m(lat, lon, q_lat, q_lon)
        seg = haversine_m(a1, o1, a2, o2)
        if off < best_off:
            best_off, best_ch = off, run + t * seg
        run += seg
    return best_off, best_ch


@lru_cache(maxsize=1)
def load_stretches(path: Path = DATA_FILE) -> Dict[str, List[Tuple[float, float, str]]]:
    """{direction: [(start_m, end_m, road), ...]}; empty when the file is absent."""
    if not path.exists():
        return {}
    payload = json.loads(path.read_text(encoding="utf-8"))
    return {d: [(float(s), float(e), str(n)) for s, e, n in rows]
            for d, rows in payload.get("directions", {}).items()}


def _road_one(lat: float, lon: float, direction: str,
              stretches: Dict[str, List[Tuple[float, float, str]]]) -> Optional[str]:
    poly = POLYLINES.get(direction)
    rows = stretches.get(direction)
    if not poly or not rows:
        return None
    off, ch = project_chainage(lat, lon, poly)
    if off > ROAD_MAX_OFFSET_M:
        return None
    for start, end, road in rows:
        if start + ROAD_EDGE_MARGIN_M <= ch <= end - ROAD_EDGE_MARGIN_M:
            return road
    return None


def road_at(lat: float, lon: float, direction: Optional[str],
            stretches: Optional[Dict[str, List[Tuple[float, float, str]]]] = None) -> Optional[str]:
    """The route road under (lat, lon) for `direction`, or None when not certain."""
    if stretches is None:
        stretches = load_stretches()
    if direction in POLYLINES:
        return _road_one(lat, lon, direction, stretches)
    roads = {_road_one(lat, lon, d, stretches) for d in POLYLINES}
    return roads.pop() if len(roads) == 1 else None
