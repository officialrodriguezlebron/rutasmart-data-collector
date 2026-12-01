"""Build app/data/route_display_geometry.json: a road-following DISPLAY polyline
per direction (offline, from the same OpenStreetMap snapshot as
build_route_roads.py).

Input: the approved field-traced line, app/data/routes/MR-001.route.v1.geojson
(via corridor.py / route_roads.POLYLINES); the output records its version.

The analytical corridor polylines (app/analytics/corridor.py) have vertices up
to ~300 m apart, so at street zoom a line drawn on them runs along the edge of
the carriageway and cuts corners at curves (P95 ~10 m from the OSM centre-line,
40 m at one corner). They stay the analytical geometry. For DISPLAY only, each
direction's polyline is resampled every SAMPLE_M and every sample is moved to
the centre-line of the route's own road at that point:

  * candidate ways: drivable, and named as the route road of that stretch
    (app/data/route_roads.json), so a crossing or parallel street is never used.
    Where route_roads.json leaves a gap between two stretches, only the roads
    of the stretches on either side are candidates (never "any way nearby":
    that snapped samples onto side streets and produced jogs);
  * one-way carriageways only in this direction of travel (bearing within
    MAX_BEARING_DIFF of the route), so the opposite carriageway is never used;
  * within SNAP_M of the sample;
  * continuity: the way used for the previous sample is kept unless another
    candidate is more than SWITCH_M closer, so the line never flips back and
    forth between parallel ways of the same road;
  * a sample with no candidate is moved by the offset of the nearest snapped
    samples on either side (interpolated), so the line does not step back onto
    the analytical polyline and out again.

The result is simplified (Douglas-Peucker, SIMPLIFY_M) and checked: every
display vertex stays within SNAP_M of the analytical polyline.

usage (cwd rutasmart-backend):
    python scripts/build_route_display_geometry.py <osm_roads.json>
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.analytics.corridor import haversine_m  # noqa: E402
from app.analytics import route_geometry  # noqa: E402
from app.analytics.route_roads import POLYLINES, load_stretches, project_chainage  # noqa: E402

OUT = Path(__file__).resolve().parent.parent / "app" / "data" / "route_display_geometry.json"
SAMPLE_M = 5.0
SNAP_M = 20.0
MAX_BEARING_DIFF = 60.0
SIMPLIFY_M = 1.0
SWITCH_M = 5.0
DRIVABLE = {"trunk", "primary", "secondary", "tertiary", "unclassified", "residential"}


def bearing(a, b):
    y = math.sin(math.radians(b[1] - a[1])) * math.cos(math.radians(b[0]))
    x = (math.cos(math.radians(a[0])) * math.sin(math.radians(b[0]))
         - math.sin(math.radians(a[0])) * math.cos(math.radians(b[0])) * math.cos(math.radians(b[1] - a[1])))
    return math.degrees(math.atan2(y, x)) % 360


def angle_diff(a, b):
    return abs((a - b + 180) % 360 - 180)


def project(p, a, b):
    k = math.cos(math.radians(p[0]))
    ax, ay, bx, by, px, py = a[1] * k, a[0], b[1] * k, b[0], p[1] * k, p[0]
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / l2))
    q = (ay + t * dy, (ax + t * dx) / k)
    return haversine_m(p[0], p[1], q[0], q[1]), q


def samples(poly):
    out, run = [], 0.0
    for a, b in zip(poly, poly[1:]):
        seg = haversine_m(*a, *b)
        brg = bearing(a, b)
        n = max(1, int(seg // SAMPLE_M))
        for i in range(n):
            t = i / n
            out.append((run + t * seg, (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])), brg))
        run += seg
    out.append((run, tuple(poly[-1]), bearing(poly[-2], poly[-1])))
    return out


def stretch_roads(ch, rows):
    """Road names allowed at chainage ch: the stretch's own road, or in a gap
    between stretches the roads of the stretches on either side."""
    for s, e, n in rows:
        if s <= ch <= e:
            return {n}
    before = [n for s, e, n in rows if e < ch]
    after = [n for s, e, n in rows if s > ch]
    return {n for n in (before[-1] if before else None, after[0] if after else None) if n}


def fill_offsets(points, snapped):
    """Unsnapped samples take the offset (snapped - original) of the nearest
    snapped samples before and after them, interpolated by index (samples are
    evenly spaced)."""
    idx = [i for i, q in enumerate(snapped) if q is not None]
    out = []
    for i, (p, q) in enumerate(zip(points, snapped)):
        if q is not None:
            out.append(q)
            continue
        lo = max((j for j in idx if j < i), default=None)
        hi = min((j for j in idx if j > i), default=None)
        offs = [(snapped[j][0] - points[j][0], snapped[j][1] - points[j][1]) for j in (lo, hi) if j is not None]
        if len(offs) == 2:
            t = (i - lo) / (hi - lo)
            off = (offs[0][0] + t * (offs[1][0] - offs[0][0]), offs[0][1] + t * (offs[1][1] - offs[0][1]))
        else:
            off = offs[0] if offs else (0.0, 0.0)
        out.append((p[0] + off[0], p[1] + off[1]))
    return out


def jogs(line, window=30.0, turn=60.0):
    """Out-and-back jogs: a heading change of more than `turn` degrees followed,
    within `window` metres, by one of more than `turn` degrees the other way.
    A genuine corner is a single turn and is not counted."""
    pts = [p for _, p, _ in samples(line)]
    pts = [p for i, p in enumerate(pts) if i == 0 or haversine_m(*pts[i - 1], *p) > 0.5]
    heads = [bearing(a, b) for a, b in zip(pts, pts[1:])]
    k = max(1, int(window // SAMPLE_M))
    turns = [((h2 - h1 + 180) % 360) - 180 for h1, h2 in zip(heads, heads[1:])]
    found, i = [], 0
    while i < len(turns):
        if abs(turns[i]) > turn:
            back = next((j for j in range(i + 1, min(len(turns), i + 1 + k))
                         if abs(turns[j]) > turn and turns[j] * turns[i] < 0), None)
            if back is not None:
                found.append(pts[i + 1])
                i = back
        i += 1
    return found


def douglas_peucker(pts, tol):
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        best, idx = 0.0, None
        for k in range(i + 1, j):
            d, _ = project(pts[k], pts[i], pts[j])
            if d > best:
                best, idx = d, k
        if idx is not None and best > tol:
            keep[idx] = True
            stack += [(i, idx), (idx, j)]
    return [p for p, k in zip(pts, keep) if k]


def main(src):
    raw = json.loads(Path(src).read_text(encoding="utf-8"))
    ways = []
    for e in raw["elements"]:
        t = e.get("tags", {})
        if t.get("highway") not in DRIVABLE or "geometry" not in e or t.get("tunnel") == "yes":
            continue
        g = [(p["lat"], p["lon"]) for p in e["geometry"]]
        if len(g) < 2:
            continue
        ow = t.get("oneway")
        ways.append(dict(name=t.get("name", "").strip(), g=g,
                         oneway=1 if ow in ("yes", "true", "1") else -1 if ow == "-1" else 0,
                         box=(min(p[0] for p in g), max(p[0] for p in g), min(p[1] for p in g), max(p[1] for p in g))))
    stretches = load_stretches()
    out, report = {}, {}
    for d, poly in POLYLINES.items():
        rows = stretches.get(d, [])
        points, raw_snaps, moved, kept, prev_way = [], [], [], 0, None
        for ch, p, brg in samples(poly):
            roads = stretch_roads(ch, rows)
            per_way = {}
            for wi, w in enumerate(ways):
                if roads and w["name"] not in roads:
                    continue
                b = w["box"]
                if not (b[0] - 3e-4 <= p[0] <= b[1] + 3e-4 and b[2] - 3e-4 <= p[1] <= b[3] + 3e-4):
                    continue
                for a, c in zip(w["g"], w["g"][1:]):
                    if w["oneway"]:
                        seg_brg = bearing(a, c) if w["oneway"] == 1 else bearing(c, a)
                        if angle_diff(seg_brg, brg) > MAX_BEARING_DIFF:
                            continue
                    dist, q = project(p, a, c)
                    if dist <= SNAP_M and dist < per_way.get(wi, (SNAP_M + 1,))[0]:
                        per_way[wi] = (dist, q)
            points.append(p)
            if not per_way:
                raw_snaps.append(None); kept += 1; prev_way = None
                continue
            wi = min(per_way, key=lambda k: per_way[k][0])
            if prev_way in per_way and per_way[prev_way][0] <= per_way[wi][0] + SWITCH_M:
                wi = prev_way
            prev_way = wi
            raw_snaps.append(per_way[wi][1]); moved.append(per_way[wi][0])
        snapped = fill_offsets(points, raw_snaps)
        line = douglas_peucker(snapped, SIMPLIFY_M)
        worst = max(project_chainage(lat, lon, poly)[0] for lat, lon in line)
        assert worst <= SNAP_M + 0.5, (d, worst)
        out[d] = [[round(a, 7), round(b, 7)] for a, b in line]
        ms = sorted(moved)
        report[d] = dict(samples=len(snapped), on_osm_centreline=len(moved), kept=kept, vertices=len(line),
                         moved_p50=round(ms[len(ms) // 2], 1), moved_p95=round(ms[int(.95 * (len(ms) - 1))], 1),
                         max_from_analytical=round(worst, 1), jogs=len(jogs(line)))
    meta = raw.get("osm3s", {})
    OUT.write_text(json.dumps({
        "source": "OpenStreetMap contributors (ODbL), Overpass snapshot; display only",
        "osm_base": meta.get("timestamp_osm_base"),
        # The approved field-traced line this display line was derived from.
        "derived_from": {"file": "app/data/routes/" + route_geometry.GEOMETRY_FILE.name,
                         "version": route_geometry.VERSION,
                         "fingerprint": route_geometry.SHA256},
        "method": {"sample_m": SAMPLE_M, "snap_m": SNAP_M, "max_bearing_diff": MAX_BEARING_DIFF,
                   "simplify_m": SIMPLIFY_M, "switch_m": SWITCH_M,
                   "roads": "route_roads.json stretch names; in a gap, the neighbouring stretches' roads",
                   "unsnapped": "offset interpolated from the nearest snapped samples"},
        "report": report,
        "directions": out,
    }, indent=0) + "\n", encoding="utf-8")
    for d, r in report.items():
        print(d, r)


if __name__ == "__main__":
    main(sys.argv[1])
