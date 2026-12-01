"""
corridor.py — map-matching onto the approved MR-001 route line.

Exports:
  MR_CORRIDOR        — Malanday→Recto field-traced line, (lat, lon)
  RM_CORRIDOR        — Recto→Malanday field-traced line, (lat, lon); a
                       different path from the outbound line, not its reverse
  EARTH_RADIUS_M     — 6 371 000 m
  haversine_m()      — canonical scalar great-circle distance
  match_to_corridor()— nearest-point-on-segment snap to the route line

The coordinates are not kept here. They come from the versioned route
geometry, app/data/routes/MR-001.route.v1.geojson, via route_geometry.py.
"""

import math
from typing import Tuple

from app.analytics.route_geometry import EARTH_RADIUS_M, haversine_m, line

MR_CORRIDOR = [tuple(p) for p in line("MALANDAY-RECTO")]
RM_CORRIDOR = [tuple(p) for p in line("RECTO-MALANDAY")]

__all__ = ["MR_CORRIDOR", "RM_CORRIDOR", "EARTH_RADIUS_M", "haversine_m", "match_to_corridor"]


def match_to_corridor(
    lat: float,
    lng: float,
    direction: str,
) -> Tuple[float, float, float]:
    """
    Snap (lat, lng) to the nearest point on the jeepney corridor polyline.

    Implements nearest-point-on-segment with Haversine distance, ported from
    StopZoneMap.jsx::snapToRoad().  Iterates every segment of the polyline and
    projects the query point onto it, clamping t ∈ [0, 1] so the projection
    stays within the segment.

    Parameters
    ----------
    lat, lng  : WGS-84 coordinates to snap
    direction : "MALANDAY-RECTO" → MR_CORRIDOR; anything else → RM_CORRIDOR

    Returns
    -------
    (snapped_lat, snapped_lng, snap_distance_m)
    """
    corridor  = MR_CORRIDOR if direction == "MALANDAY-RECTO" else RM_CORRIDOR
    best_lat  = lat
    best_lng  = lng
    best_dist = math.inf

    for i in range(len(corridor) - 1):
        ax, ay = corridor[i]
        bx, by = corridor[i + 1]
        dx = bx - ax
        dy = by - ay
        denom = dx * dx + dy * dy
        if denom == 0.0:
            t = 0.0
        else:
            t = max(0.0, min(1.0, ((lat - ax) * dx + (lng - ay) * dy) / denom))
        s_lat = ax + t * dx
        s_lng = ay + t * dy
        d = haversine_m(lat, lng, s_lat, s_lng)
        if d < best_dist:
            best_dist = d
            best_lat  = s_lat
            best_lng  = s_lng

    return best_lat, best_lng, best_dist
