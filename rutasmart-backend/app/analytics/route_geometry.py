"""The approved route geometry for MR-001, one source for every consumer.

app/data/routes/MR-001.route.v1.geojson holds the field-traced route line, one
LineString per direction (the return journey uses different roads, so it is
NOT the outbound line reversed). Provenance and the reasons it is
authoritative are in the file's metadata.

Coordinate order
----------------
GeoJSON positions are [longitude, latitude]. Everything this module exports is
(latitude, longitude), the order corridor matching, haversine_m and Leaflet
use. The swap happens here and nowhere else.

The frontend gets the same file as a generated module
(rutas-frontend/src/data/routeGeometry.generated.js, written by
scripts/sync_route_geometry.py); tests check the two are identical.

Distinct datasets, never substituted for this line:
  * verified stops   app/data/canonical_stops.csv
  * stop zones       published_stop_zones (inferred from GPS dwell)
  * display line     app/data/route_display_geometry.json, derived from this
                     file onto OSM road centre-lines for the admin maps.
"""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Dict, List, Tuple

ROUTE_ID = "MR-001"
DIRECTIONS = ("MALANDAY-RECTO", "RECTO-MALANDAY")
GEOMETRY_FILE = Path(__file__).resolve().parent.parent / "data" / "routes" / "MR-001.route.v1.geojson"

# GPS acceptance envelope: a reading outside it is flagged out-of-corridor
# (POOR) on upload and rejected by the logs export. It is a generous box
# around the route (about 0.05 deg each side), not the route itself.
ENVELOPE_LAT = (14.55, 14.75)
ENVELOPE_LON = (120.95, 121.05)

# Plausibility limits for the route line itself.
_METRO_MANILA_LAT = (14.3, 14.9)
_METRO_MANILA_LON = (120.8, 121.2)
_MAX_VERTEX_GAP_M = 400.0      # the field trace's longest straight run is 299 m
_MIN_LENGTH_M = 10_000.0       # each direction is about 15 km

LatLon = Tuple[float, float]


EARTH_RADIUS_M: float = 6_371_000


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in metres between two WGS-84 coordinates.

    The project's one scalar distance function (re-exported by corridor.py).
    """
    lat1, lon1, lat2, lon2 = map(math.radians, [lat1, lon1, lat2, lon2])
    dlat = lat2 - lat1
    dlon = lon2 - lon1
    a = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return EARTH_RADIUS_M * 2 * math.asin(math.sqrt(a))


def validate_line(line: List[LatLon]) -> float:
    """Raise ValueError unless `line` is a plausible route line; return its length."""
    if len(line) < 2:
        raise ValueError("fewer than 2 positions")
    for lat, lon in line:
        if not (math.isfinite(lat) and math.isfinite(lon)):
            raise ValueError("non-numeric position")
        if not (_METRO_MANILA_LAT[0] <= lat <= _METRO_MANILA_LAT[1]
                and _METRO_MANILA_LON[0] <= lon <= _METRO_MANILA_LON[1]):
            # A swapped pair (lon, lat) lands here: 120.9 is not a latitude.
            raise ValueError("position outside Metro Manila (swapped coordinates?)")
    total = 0.0
    for a, b in zip(line, line[1:]):
        d = haversine_m(a[0], a[1], b[0], b[1])
        if d > _MAX_VERTEX_GAP_M:
            raise ValueError("gap of %.0f m between consecutive vertices" % d)
        total += d
    if total < _MIN_LENGTH_M:
        raise ValueError("line only %.0f m long" % total)
    return total


def fingerprint(doc: dict) -> str:
    """sha256 of the document's canonical JSON: independent of whitespace and
    line endings, so a CRLF checkout and an LF deploy agree."""
    canon = json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canon.encode("utf-8")).hexdigest()


def _load() -> Tuple[dict, Dict[str, List[LatLon]], str]:
    doc = json.loads(GEOMETRY_FILE.read_text(encoding="utf-8"))
    meta = doc.get("metadata", {})
    if meta.get("route_id") != ROUTE_ID:
        raise ValueError("geometry file is not for %s" % ROUTE_ID)
    lines: Dict[str, List[LatLon]] = {}
    for f in doc["features"]:
        props, geom = f["properties"], f["geometry"]
        if geom["type"] != "LineString" or props.get("role") != "field_trace":
            continue
        d = props["direction"]
        if d not in DIRECTIONS or d in lines:
            raise ValueError("unexpected or duplicate direction %r" % d)
        line = [(float(lat), float(lon)) for lon, lat in geom["coordinates"]]   # [lon, lat] -> (lat, lon)
        validate_line(line)
        lines[d] = line
    if set(lines) != set(DIRECTIONS):
        raise ValueError("geometry file must hold both directions")
    return meta, lines, fingerprint(doc)


METADATA, _LINES, SHA256 = _load()
VERSION: int = int(METADATA["version"])


def line(direction: str) -> List[LatLon]:
    """The field-traced line for a direction, (lat, lon) from start to end."""
    if direction not in _LINES:
        raise KeyError(direction)
    return list(_LINES[direction])


def bounds() -> Tuple[LatLon, LatLon]:
    """((min_lat, min_lon), (max_lat, max_lon)) over both directions."""
    pts = [p for d in DIRECTIONS for p in _LINES[d]]
    return ((min(p[0] for p in pts), min(p[1] for p in pts)),
            (max(p[0] for p in pts), max(p[1] for p in pts)))


def in_envelope(lat: float, lon: float) -> bool:
    """True when a GPS reading is inside the route's acceptance envelope."""
    return ENVELOPE_LAT[0] <= lat <= ENVELOPE_LAT[1] and ENVELOPE_LON[0] <= lon <= ENVELOPE_LON[1]
