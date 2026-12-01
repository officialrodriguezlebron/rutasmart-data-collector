"""Name a detected demand hotspot after a verified canonical stop.

This is the only hotspot-naming implementation. The frontend formats the
result; it does not match anything itself.

    DBSCAN cluster
      -> centroid                          (stays the hotspot's coordinate)
      -> nearest ELIGIBLE canonical stop   (same direction, or BOTH)
      -> Haversine distance
      -> a name only inside the naming radius

Bands (metres from the hotspot centroid to the canonical stop, Haversine,
decided on the reported distance rounded to 0.1 m):

    0 <= d <= 75     NAMED     "Mercury Drug Store (Malanday)"
    75 < d <= 150    NEAR      "Near Mercury Drug Store (Malanday)"
    d > 150          UNNAMED   a fallback label (below), never a stop name

Every hotspot gets a non-empty label; `label_source` says where it came from:

    VERIFIED_STOP       NAMED: the verified stop's name
    NEAR_VERIFIED_STOP  NEAR:  "Near <verified stop>"
    ROAD                UNNAMED, but the centroid is unmistakably on one named
                        road of the route (app/analytics/route_roads.py):
                        "Along <road>" — a road, not a stop or a landmark
    BETWEEN_VERIFIED_STOPS  UNNAMED, on the route line: "Between <stop> and
                        <stop>" (the nearest eligible stops either side in the
                        direction of travel), or "Past <stop>" / "Before <stop>"
    GENERIC             UNNAMED otherwise (off the route): "Stop area at
                        <lat>, <lon>", stable because it is derived from the
                        centroid only. Never "Unnamed" (user rule, 2026-12-01).

A name means "this hotspot lies within the naming radius of this verified
stop". The canonical coordinate is a reference for the name only: the hotspot
keeps its own centroid, and nothing about the cluster (id, centroid, counts,
occupancy, load factor, tier, period) is read for anything but the centroid
or changed.

Eligibility
-----------
Registry: app/data/canonical_stops.csv, a byte-identical copy of the offline
canonical registry (tools/geocoder/canonical_stops.csv). A record can name a
hotspot only when ALL of these hold:

  * verification_status is VERIFIED
  * coordinate_source is an accepted verified source
  * it has a finite, valid latitude/longitude
  * it is not listed in app/data/canonical_stop_exclusions.json, the explicit
    record of verified coordinates that the independent coordinate audit could
    not confirm (docs/HOTSPOT_COORDINATE_AUDIT.md)

REVIEW, REJECTED and UNRESOLVED records are never candidates, whatever
candidate pin or approximate coordinate they carry.

Honesty rules (a nearest record is not automatically the right stop)
-------------------------------------------------------------------
  * Direction: a directional stop serves only its own direction; BOTH serves
    either. With no single direction only BOTH stops are considered, so a
    hotspot is never named from the opposite side of the corridor.
  * Tie: when a different stop is effectively as close (within TIE_ABS_M, or
    within TIE_RATIO of the nearest), picking one is arbitrary, so the
    hotspot is at most "Near" the nearest and the alternative is reported.
  * Contest: two hotspots cannot both BE one stop. Only the nearest keeps
    the plain name; the others become "Near <stop>".
  * Duplicates: eligible records within DUPLICATE_M of each other are one
    physical place and collapse to one candidate (lowest id), so a duplicate
    can never create a tie with itself.

Physical identity across directions
-----------------------------------
The registry already holds ONE row per physical place (sightings from both
directions merged into a BOTH row), so canonical_stop_id is the physical
location identity. A NAMED hotspot carries physical_location_id = that id.
Opposite-direction hotspots that share it are the same place, yet remain
separate analytical records: separate clusters, centroids, demand, load
factor and timestamps. Nothing is merged across directions, and no identity
is inferred from proximity alone, from NEAR, from ties or from contests.

Pure and deterministic: no database, no network, no randomness; ties in
distance break on canonical_stop_id.
"""
from __future__ import annotations

import csv
import json
import math
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

# The project's one Haversine (Earth radius 6 371 000 m), argument order
# (lat, lon, lat, lon) — the same function corridor map-matching uses.
from app.analytics.corridor import haversine_m
from app.analytics.route_roads import road_at
from app.analytics.route_geometry import DIRECTIONS as ROUTE_DIRECTIONS, line as route_line

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
REGISTRY_FILE = DATA_DIR / "canonical_stops.csv"
EXCLUSIONS_FILE = DATA_DIR / "canonical_stop_exclusions.json"

NAME_M = 75.0        # d <= 75 m: the verified stop's name
NEAR_M = 150.0       # 75 < d <= 150 m: "Near <name>"
TIE_ABS_M = 10.0     # a different stop this much farther or less: a tie
TIE_RATIO = 1.25     # ...or within this ratio of the nearest distance
DUPLICATE_M = 15.0   # eligible records this close are one physical place

USABLE_STATUS = "VERIFIED"
USABLE_SOURCES = frozenset({
    "FIELD_VERIFIED", "MANUALLY_VERIFIED", "GOOGLE_PLACES_VERIFIED",
    "DERIVED_INTERSECTION",
})
BOTH = "BOTH"

BAND_NAMED, BAND_NEAR, BAND_UNNAMED = "NAMED", "NEAR", "UNNAMED"
SOURCE_STOP, SOURCE_NEAR, SOURCE_ROAD, SOURCE_GENERIC = (
    "VERIFIED_STOP", "NEAR_VERIFIED_STOP", "ROAD", "GENERIC")
# No verified stop within 150 m and no certain road: named by the verified
# stops on either side of it along the route, in the direction of travel.
SOURCE_BETWEEN = "BETWEEN_VERIFIED_STOPS"
BETWEEN_MAX_OFF_M = 100.0   # the point (and each stop used) must be this close to the route line
# A detected cluster is a place vehicles stopped; that alone does not show
# passenger demand, so the fallback name says "stop area". Names are computed
# when zones are read (published_stop_zones stores no name), so this renames
# existing published zones too without touching stored records.
# (Before 2026-11-30 the prefix was "Demand hotspot"; a frontend served by an
# older backend relabels that wording for display, see adminFormatters.js.)
# Last resort only (off the route, or no verified stop on the route at all).
# Never "Unnamed": the user ruled that out on 2026-12-01.
GENERIC_PREFIX = "Stop area"
INVALID_LABEL = GENERIC_PREFIX + " (no valid coordinate)"


def generic_label(lat: float, lon: float) -> str:
    """Stable last-resort label: from the centroid alone, never from run order."""
    return "%s at %.4f, %.4f" % (GENERIC_PREFIX, lat, lon)



# ── Registry ──────────────────────────────────────────────────────────────────
@dataclass(frozen=True)
class CanonicalStop:
    canonical_stop_id: str
    canonical_name: str
    direction: str
    latitude: Optional[float]
    longitude: Optional[float]
    coordinate_source: str
    verification_status: str
    excluded_reason: str = ""
    duplicate_ids: Tuple[str, ...] = ()

    @property
    def eligible(self) -> bool:
        return (self.verification_status == USABLE_STATUS
                and self.coordinate_source in USABLE_SOURCES
                and valid_coordinate(self.latitude, self.longitude)
                and not self.excluded_reason)

    def serves(self, direction: Optional[str]) -> bool:
        if self.direction == BOTH:
            return True
        return bool(direction) and self.direction == direction


def valid_coordinate(lat: Any, lon: Any) -> bool:
    """Finite numbers in range. A swapped Manila pair (lat 120.9) fails."""
    try:
        lat, lon = float(lat), float(lon)
    except (TypeError, ValueError):
        return False
    return (math.isfinite(lat) and math.isfinite(lon)
            and -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0)


def _num(v: Any) -> Optional[float]:
    try:
        x = float(str(v).strip())
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def load_exclusions(path: Path = EXCLUSIONS_FILE) -> Dict[str, str]:
    """{canonical_stop_id: reason}. Missing file means no exclusions."""
    if not path.exists():
        return {}
    payload = json.loads(path.read_text(encoding="utf-8"))
    return {e["canonical_stop_id"]: e["reason"] for e in payload.get("excluded", [])}


def load_registry(path: Path = REGISTRY_FILE,
                  exclusions: Optional[Dict[str, str]] = None) -> List[CanonicalStop]:
    """Every registry record, eligible or not. Read-only."""
    if exclusions is None:
        exclusions = load_exclusions()
    with open(path, encoding="utf-8-sig", newline="") as f:
        return [CanonicalStop(
            canonical_stop_id=r["canonical_stop_id"].strip(),
            canonical_name=r["canonical_name"].strip(),
            direction=r["direction"].strip().upper(),
            latitude=_num(r.get("latitude")),
            longitude=_num(r.get("longitude")),
            coordinate_source=r["coordinate_source"].strip().upper(),
            verification_status=r["verification_status"].strip().upper(),
            excluded_reason=exclusions.get(r["canonical_stop_id"].strip(), ""),
        ) for r in csv.DictReader(f)]


def candidates(registry: Iterable[CanonicalStop]) -> List[CanonicalStop]:
    """Eligible records, with same-place duplicates collapsed to one."""
    elig = sorted((s for s in registry if s.eligible), key=lambda s: s.canonical_stop_id)
    kept: List[CanonicalStop] = []
    for s in elig:
        dup = next((k for k in kept
                    if haversine_m(s.latitude, s.longitude, k.latitude, k.longitude) <= DUPLICATE_M),
                   None)
        if dup is None:
            kept.append(s)
            continue
        # Same physical place: one candidate that serves every direction
        # either record served.
        merged_dir = dup.direction if dup.direction == s.direction else BOTH
        kept[kept.index(dup)] = CanonicalStop(
            dup.canonical_stop_id, dup.canonical_name, merged_dir, dup.latitude,
            dup.longitude, dup.coordinate_source, dup.verification_status,
            duplicate_ids=dup.duplicate_ids + (s.canonical_stop_id,))
    return kept


# ── Naming ────────────────────────────────────────────────────────────────────
@dataclass
class CanonicalStopMatch:
    """How a hotspot is labelled. Never replaces a cluster field."""
    band: str                                   # NAMED | NEAR | UNNAMED
    display_name: str
    canonical_stop_id: Optional[str] = None     # NAMED / NEAR only
    canonical_name: Optional[str] = None        # NAMED / NEAR only
    distance_m: Optional[float] = None          # to the nearest eligible stop
    nearest_canonical_stop_id: Optional[str] = None
    alternative_stop_name: Optional[str] = None  # set when effectively tied
    contested: bool = False
    reason: str = ""
    # Shared geographic identity across directions. Set ONLY when the hotspot
    # IS this physical stop (NAMED): a Malanday -> Recto hotspot and a
    # Recto -> Malanday hotspot that both resolve NAMED to the same canonical
    # stop share this id, while staying separate analytical records with
    # their own centroids and demand. NEAR, tied, contested and UNNAMED
    # hotspots get None, so no shared identity is ever inferred from a
    # weaker or ambiguous relationship.
    physical_location_id: Optional[str] = None
    # Where display_name came from: VERIFIED_STOP | NEAR_VERIFIED_STOP |
    # ROAD | GENERIC. ROAD and GENERIC are UNNAMED: no verified stop names
    # the hotspot, and the label must not be read as one.
    label_source: str = ""
    road_name: Optional[str] = None             # ROAD only
    between_from: Optional[str] = None          # BETWEEN only: verified stop before it
    between_to: Optional[str] = None            # BETWEEN only: verified stop after it

    def to_dict(self) -> dict:
        return asdict(self)


def _project(lat: float, lon: float, pts: Sequence[Tuple[float, float]]) -> Tuple[float, float]:
    """(chainage m, offset m) of (lat, lon) on a (lat, lon) polyline, in a
    local flat projection around the point (accurate to well under 1% over
    the route's few kilometres either side)."""
    kx = math.cos(math.radians(lat)) * 111320.0
    ky = 110540.0
    best_off, best_ch, run = math.inf, 0.0, 0.0
    for (a_lat, a_lon), (b_lat, b_lon) in zip(pts, pts[1:]):
        ax, ay = (a_lon - lon) * kx, (a_lat - lat) * ky
        dx, dy = (b_lon - a_lon) * kx, (b_lat - a_lat) * ky
        l2 = dx * dx + dy * dy
        t = 0.0 if l2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / l2))
        off = math.hypot(ax + t * dx, ay + t * dy)
        if off < best_off:
            best_off, best_ch = off, run + t * math.sqrt(l2)
        run += math.sqrt(l2)
    return best_ch, best_off


def between_stops(lat: float, lon: float, direction: Optional[str],
                  stops: Sequence["CanonicalStop"]) -> Optional[Tuple[Optional[str], Optional[str]]]:
    """(verified stop before, verified stop after) along the route in the
    direction of travel, or None when the point is off the route line or no
    eligible stop lies on it. A mixed-direction selection uses the
    Malanday -> Recto line and the BOTH stops (those that serve it)."""
    pts = route_line(direction if direction in ROUTE_DIRECTIONS else ROUTE_DIRECTIONS[0])
    here, off = _project(lat, lon, pts)
    if off > BETWEEN_MAX_OFF_M:
        return None
    marks = []
    for s in stops:
        if not (s.eligible and s.serves(direction)):
            continue
        ch, s_off = _project(s.latitude, s.longitude, pts)
        if s_off <= BETWEEN_MAX_OFF_M:
            marks.append((ch, s.canonical_name))
    if not marks:
        return None
    marks.sort()
    before = [n for ch, n in marks if ch <= here]
    after = [n for ch, n in marks if ch > here]
    return (before[-1] if before else None), (after[0] if after else None)


def _unnamed(reason: str, lat: Optional[float] = None, lon: Optional[float] = None,
             direction: Optional[str] = None, stops: Optional[Sequence["CanonicalStop"]] = None,
             **kw) -> CanonicalStopMatch:
    """An UNNAMED hotspot (no verified stop within NEAR_M): labelled by the
    route road, else by the verified stops either side of it along the route
    ("Between A and B"), else "Stop area at <lat>, <lon>"."""
    if lat is None or lon is None:
        return CanonicalStopMatch(BAND_UNNAMED, INVALID_LABEL, reason=reason,
                                  label_source=SOURCE_GENERIC, **kw)
    road = road_at(lat, lon, direction)
    if road:
        return CanonicalStopMatch(BAND_UNNAMED, "Along %s" % road, label_source=SOURCE_ROAD,
                                  road_name=road, reason=reason + "; on the route along %s" % road,
                                  **kw)
    span = between_stops(lat, lon, direction, stops) if stops else None
    if span and (span[0] or span[1]):
        a, b = span
        text = ("Between %s and %s" % (a, b) if a and b and a != b
                else "Past %s" % a if a else "Before %s" % b)
        return CanonicalStopMatch(BAND_UNNAMED, text, label_source=SOURCE_BETWEEN,
                                  between_from=a, between_to=b,
                                  reason=reason + "; on the route " + text[0].lower() + text[1:], **kw)
    return CanonicalStopMatch(BAND_UNNAMED, generic_label(lat, lon), reason=reason,
                              label_source=SOURCE_GENERIC, **kw)


def name_hotspot(lat: Any, lon: Any, direction: Optional[str],
                 stops: Sequence[CanonicalStop]) -> CanonicalStopMatch:
    """Label one hotspot centroid (lat, lon) against eligible `stops`."""
    if not valid_coordinate(lat, lon):
        return _unnamed("hotspot centroid is not a valid coordinate")
    lat, lon = float(lat), float(lon)
    here = dict(lat=lat, lon=lon, direction=direction, stops=stops)
    ranked = sorted(((haversine_m(lat, lon, s.latitude, s.longitude), s)
                     for s in stops if s.eligible and s.serves(direction)),
                    key=lambda t: (t[0], t[1].canonical_stop_id))
    if not ranked:
        return _unnamed("no verified canonical stop serves this direction", **here)

    d0, best = ranked[0]
    d1, runner = ranked[1] if len(ranked) > 1 else (math.inf, None)
    # Bands are decided on the reported distance (0.1 m), so the distance a
    # user sees and the band it falls in can never disagree, and a centroid
    # a floating-point hair past 75 or 150 m is not pushed across the line.
    d0 = round(d0, 1)
    base = dict(distance_m=d0, nearest_canonical_stop_id=best.canonical_stop_id)
    if d0 > NEAR_M:
        return _unnamed("nearest verified stop %s is %.0f m away (more than %.0f m)"
                        % (best.canonical_stop_id, d0, NEAR_M), **here, **base)

    tied = runner is not None and (d1 - d0 <= TIE_ABS_M or d1 <= d0 * TIE_RATIO)
    if d0 <= NAME_M and not tied:
        return CanonicalStopMatch(
            BAND_NAMED, best.canonical_name, best.canonical_stop_id, best.canonical_name,
            reason="%.0f m from verified stop (within %.0f m)" % (d0, NAME_M),
            physical_location_id=best.canonical_stop_id, label_source=SOURCE_STOP, **base)
    if tied:
        reason = ("%s (%.0f m) and %s (%.0f m) are effectively equally close"
                  % (best.canonical_stop_id, d0, runner.canonical_stop_id, d1))
    else:
        reason = "%.0f m from verified stop (%.0f-%.0f m band)" % (d0, NAME_M, NEAR_M)
    return CanonicalStopMatch(
        BAND_NEAR, "Near %s" % best.canonical_name, best.canonical_stop_id,
        best.canonical_name, alternative_stop_name=(runner.canonical_name if tied else None),
        reason=reason, label_source=SOURCE_NEAR, **base)


def name_hotspots(centroids: Sequence[Tuple[Any, Any]], direction: Optional[str],
                  stops: Sequence[CanonicalStop]) -> List[CanonicalStopMatch]:
    """Label several hotspots of one run; resolves contested names.

    Order-independent: whichever order the hotspots arrive in, the nearest
    hotspot to a stop is the one that keeps its plain name.
    """
    out = [name_hotspot(lat, lon, direction, stops) for lat, lon in centroids]
    claims: Dict[str, List[int]] = {}
    for i, m in enumerate(out):
        if m.band == BAND_NAMED:
            claims.setdefault(m.canonical_stop_id, []).append(i)
    for idxs in claims.values():
        idxs.sort(key=lambda i: (out[i].distance_m, i))
        for i in idxs[1:]:
            m = out[i]
            m.band, m.contested = BAND_NEAR, True
            m.label_source = SOURCE_NEAR
            m.physical_location_id = None          # only the nearest IS the stop
            m.display_name = "Near %s" % m.canonical_name
            m.reason += "; a nearer hotspot already carries this name"
    return out


def resolve_direction(directions: Iterable[Optional[str]]) -> Optional[str]:
    """One direction if the whole selection agrees, otherwise None."""
    distinct = {d for d in directions if d}
    return distinct.pop() if len(distinct) == 1 else None


# Loaded once at import. Read-only.
REGISTRY: List[CanonicalStop] = load_registry()
CANDIDATES: List[CanonicalStop] = candidates(REGISTRY)


def name_clusters(clusters: Sequence[Any], direction: Optional[str]) -> List[CanonicalStopMatch]:
    """Label StopCluster-like objects (centroid_lat / centroid_lon) of one run."""
    return name_hotspots([(c.centroid_lat, c.centroid_lon) for c in clusters],
                         direction, CANDIDATES)
