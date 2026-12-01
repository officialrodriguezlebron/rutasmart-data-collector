"""Stop-zone publication: eligibility, candidate checks, comparison with what is
live, a fingerprint binding a publish to the reviewed preview, and a
recoverable snapshot of the live publication.

What a stop zone is
-------------------
A place where recorded jeepneys' GPS shows them stationary (DBSCAN over slow
readings). It is an observed VEHICLE stop. It is not a measured boarding,
alighting or passenger demand, and nothing here claims it is.

Eligibility (documented, and returned with every preview)
---------------------------------------------------------
Every COMPLETED trip of the route in the direction, using its GOOD and
ACCEPTABLE readings. All eligible trips are used: no sample, no cap. The
detection is the one publish has always run: run_dbscan with eps 30 m,
min_samples 20, speed computed within each trip; only TRUE_STOP clusters
(mean member speed < 0.3 m/s) are candidates. Creeping queues and moving
clusters are reported as excluded, never published.

Candidate checks
----------------
Blocking (publish refuses while any candidate has one):
  * the cluster centre lies more than OFF_ROUTE_BLOCK_M from the approved
    route line of its direction (implausibly far for a stop on this route);
  * it was seen on fewer than MIN_TRIPS_BLOCK distinct trips (not repeatable).
Warnings (shown for review, not blocking):
  * fewer than MIN_TRIPS_WARN trips, or under MIN_SHARE_WARN of the trips;
  * readings per visit over LONG_DWELL_FACTOR x the median candidate's: a
    layover, queue or parked vehicle rather than a passing stop;
  * within TERMINAL_M of a route end (terminal layover likely).
"""
from __future__ import annotations

import hashlib
import json
import math
from datetime import datetime
from statistics import median
from typing import Dict, List, Optional, Sequence

from app.analytics import route_geometry
from app.analytics.corridor import haversine_m, match_to_corridor

EPS_M = 30.0
MIN_SAMPLES = 20
GPS_QUALITY = ("GOOD", "ACCEPTABLE")

ELIGIBILITY_RULE = (
    "Every COMPLETED trip of this route in this direction, using its GOOD and "
    "ACCEPTABLE GPS readings. All eligible trips are used; there is no sample or cap."
)
SETTINGS = {
    "eps_m": EPS_M,
    "min_samples": MIN_SAMPLES,
    "gps_quality": list(GPS_QUALITY),
    "speed": "computed within each trip",
    "candidates": "TRUE_STOP clusters only (mean member speed < 0.3 m/s)",
    "coordinates": "cluster centre snapped onto the approved route line of the direction",
}

OFF_ROUTE_BLOCK_M = 50.0
MIN_TRIPS_BLOCK = 2
MIN_TRIPS_WARN = 3
MIN_SHARE_WARN = 0.2
LONG_DWELL_FACTOR = 3.0
TERMINAL_M = 300.0

MATCH_M = 60.0      # a candidate and a live zone this close are the same area
MOVED_M = 15.0      # matched, but moved by more than this: "moved", else "retained"

SNAPSHOT_KIND = "rutasmart.stop_zone_snapshot"
ZONE_FIELDS = ("cluster_id", "lat", "lon", "point_count", "demand_tier", "avg_occupancy",
               "peak_period", "load_factor_pct", "color", "rank", "published_at",
               "trips_analyzed", "logs_analyzed")


# ── Candidates ──────────────────────────────────────────────────────────────

def split_candidates(clusters: Sequence) -> tuple:
    """(candidates, excluded): TRUE_STOP clusters by point count, the rest."""
    cands = [c for c in clusters if getattr(c, "cluster_type", "TRUE_STOP") == "TRUE_STOP"]
    cands.sort(key=lambda c: c.point_count, reverse=True)
    excluded = [c for c in clusters if c not in cands]
    return cands, excluded


def assess(clusters: Sequence, direction: str, trips_used: int) -> List[dict]:
    """Support and geographic checks for each candidate, in the given order."""
    line = route_geometry.line(direction)
    ends = (line[0], line[-1])
    rpv = [c.point_count / max(1, c.visit_count or 1) for c in clusters]
    typical = median(rpv) if rpv else 0.0
    out = []
    for c, per_visit in zip(clusters, rpv):
        s_lat, s_lon, off = match_to_corridor(c.centroid_lat, c.centroid_lon, direction)
        trips = len(c.trip_ids or [])
        share = trips / trips_used if trips_used else 0.0
        blocking, warnings = [], []
        if off > OFF_ROUTE_BLOCK_M:
            blocking.append("%.0f m from the approved route line (limit %.0f m)" % (off, OFF_ROUTE_BLOCK_M))
        if trips < MIN_TRIPS_BLOCK:
            blocking.append("seen on %d trip only; not a repeatable stop" % trips)
        elif trips < MIN_TRIPS_WARN or share < MIN_SHARE_WARN:
            warnings.append("seen on %d of %d trips" % (trips, trips_used))
        if typical and per_visit > LONG_DWELL_FACTOR * typical:
            warnings.append("long dwell (%.0f readings per visit, typical %.0f): layover or queue?"
                            % (per_visit, typical))
        d_end = min(haversine_m(s_lat, s_lon, *e) for e in ends)
        if d_end <= TERMINAL_M:
            warnings.append("%.0f m from a route end: terminal layover likely" % d_end)
        out.append({
            "snapped_lat": round(s_lat, 7),
            "snapped_lon": round(s_lon, 7),
            "offset_from_route_m": round(off, 1),
            "trip_count": trips,
            "trip_share": round(share, 3),
            "visit_count": int(c.visit_count or 0),
            "readings_per_visit": round(per_visit, 1),
            "blocking": blocking,
            "warnings": warnings,
        })
    return out


def fingerprint(direction: str, trip_ids: Sequence[str], logs: int, candidates: Sequence[dict]) -> str:
    """Identifies one preview result. Publish recomputes it and refuses when it
    differs, so what goes live is exactly what the admin reviewed."""
    payload = {
        "direction": direction,
        "geometry": route_geometry.SHA256,
        "trips": sorted(trip_ids),
        "logs": logs,
        "zones": [[c["rank"], c["lat"], c["lon"], c["point_count"], c["trip_count"]] for c in candidates],
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


# ── Comparison with what is live ────────────────────────────────────────────

def compare(live: Sequence[dict], proposed: Sequence[dict]) -> dict:
    """Spatial comparison. Pairs are matched closest-first within MATCH_M, each
    zone at most once. Every entry carries its coordinates and, when matched,
    the distance moved."""
    pairs = sorted(
        (haversine_m(a["lat"], a["lon"], b["lat"], b["lon"]), i, j)
        for i, a in enumerate(live) for j, b in enumerate(proposed)
    )
    used_live, used_new, matched = set(), set(), []
    for d, i, j in pairs:
        if d > MATCH_M:
            break
        if i in used_live or j in used_new:
            continue
        used_live.add(i)
        used_new.add(j)
        matched.append((i, j, d))

    def brief(z):
        return {k: z.get(k) for k in ("rank", "lat", "lon", "name", "point_count", "trip_count")
                if z.get(k) is not None}

    retained, moved = [], []
    for i, j, d in sorted(matched, key=lambda m: m[1]):
        entry = {"live": brief(live[i]), "proposed": brief(proposed[j]), "moved_m": round(d, 1)}
        (moved if d > MOVED_M else retained).append(entry)
    return {
        "match_m": MATCH_M,
        "moved_threshold_m": MOVED_M,
        "retained": retained,
        "moved": moved,
        "new": [brief(proposed[j]) for j in range(len(proposed)) if j not in used_new],
        "removed": [brief(live[i]) for i in range(len(live)) if i not in used_live],
    }


# ── Snapshot and restore ────────────────────────────────────────────────────

def _iso(ts) -> Optional[str]:
    if ts is None:
        return None
    if isinstance(ts, str):
        return ts if ts.endswith("Z") else ts + "Z"
    return ts.isoformat() + "Z"


_FLOAT_FIELDS = ("lat", "lon", "avg_occupancy", "load_factor_pct")


def _normalised(z: dict) -> dict:
    """A zone with numeric fields in fixed types. A snapshot that went through
    a browser comes back with 12.0 written as 12 (JavaScript has one number
    type); the checksum must not depend on that."""
    return {k: (float(v) if k in _FLOAT_FIELDS and isinstance(v, (int, float)) else v)
            for k, v in z.items()}


def _checksum(route_id: str, direction: str, zones: Sequence[dict]) -> str:
    body = json.dumps({"route_id": route_id, "direction": direction,
                       "zones": [_normalised(z) for z in zones]},
                      sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode()).hexdigest()


def snapshot_from_rows(route_id: str, direction: str, rows: Sequence) -> dict:
    """A recoverable record of one direction's live publication: every stored
    field of every zone (not the surrogate row id), nothing else."""
    zones = []
    for z in sorted(rows, key=lambda r: r.rank):
        zones.append({
            "cluster_id": int(z.cluster_id), "lat": float(z.lat), "lon": float(z.lon),
            "point_count": int(z.point_count), "demand_tier": z.demand_tier,
            "avg_occupancy": float(z.avg_occupancy), "peak_period": z.peak_period,
            "load_factor_pct": float(z.load_factor_pct), "color": z.color, "rank": int(z.rank),
            "published_at": _iso(z.published_at),
            "trips_analyzed": int(z.trips_analyzed or 0), "logs_analyzed": int(z.logs_analyzed or 0),
        })
    return {
        "kind": SNAPSHOT_KIND, "version": 1, "route_id": route_id, "direction": direction,
        "taken_at": datetime.utcnow().isoformat(timespec="seconds") + "Z",
        "zone_count": len(zones), "zones": zones,
        "checksum": _checksum(route_id, direction, zones),
    }


def validate_snapshot(snap: dict, route_id: str, direction: str) -> List[dict]:
    """Return the zones of a snapshot that may be restored, or raise ValueError.

    Only a complete, unaltered snapshot of this route and direction passes: the
    checksum must match, every field must be present and typed, ranks must be
    1..n, and every zone must lie on the approved route line (published zones
    are snapped onto it), so a hand-made coordinate cannot be restored."""
    if not isinstance(snap, dict) or snap.get("kind") != SNAPSHOT_KIND:
        raise ValueError("not a stop-zone snapshot")
    if snap.get("route_id") != route_id or snap.get("direction") != direction:
        raise ValueError("snapshot is for %s %s" % (snap.get("route_id"), snap.get("direction")))
    zones = snap.get("zones")
    if not isinstance(zones, list) or not (1 <= len(zones) <= 200):
        raise ValueError("snapshot must hold 1 to 200 zones")
    if snap.get("checksum") != _checksum(route_id, direction, zones):
        raise ValueError("checksum mismatch: the snapshot was altered or is incomplete")
    for z in zones:
        if not isinstance(z, dict) or set(z) != set(ZONE_FIELDS):
            raise ValueError("zone fields must be exactly: " + ", ".join(ZONE_FIELDS))
        for k in ("lat", "lon", "avg_occupancy", "load_factor_pct"):
            if not isinstance(z[k], (int, float)) or not math.isfinite(z[k]):
                raise ValueError("zone %s is not a number" % k)
        for k in ("cluster_id", "point_count", "rank", "trips_analyzed", "logs_analyzed"):
            if not isinstance(z[k], int) or z[k] < 0:
                raise ValueError("zone %s must be a non-negative integer" % k)
        for k in ("demand_tier", "peak_period", "color", "published_at"):
            if not isinstance(z[k], str) or not z[k]:
                raise ValueError("zone %s must be text" % k)
        _, _, off = match_to_corridor(z["lat"], z["lon"], direction)
        if off > 5.0:
            raise ValueError("zone rank %d lies %.0f m off the approved route line" % (z["rank"], off))
    if sorted(z["rank"] for z in zones) != list(range(1, len(zones) + 1)):
        raise ValueError("ranks must be 1..n")
    return [_normalised(z) for z in zones]


def parse_ts(value: str) -> datetime:
    return datetime.fromisoformat(value.rstrip("Z"))


def eligibility(trips_found: int, trips_with_readings: int) -> Dict[str, object]:
    return {
        "rule": ELIGIBILITY_RULE,
        "trips_eligible": trips_found,
        "trips_with_usable_readings": trips_with_readings,
        "sample": False,
        "coverage": "all eligible trips",
    }
