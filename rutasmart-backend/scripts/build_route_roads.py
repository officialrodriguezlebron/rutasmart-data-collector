"""Build app/data/route_roads.json from an OpenStreetMap snapshot (offline).

Input: an Overpass JSON export of named highway ways with geometry around both
route polylines, e.g. the query

    [out:json];(way(around:400,<MR polyline>)["highway"]["name"];
                way(around:400,<RM polyline>)["highway"]["name"];);out geom;

Method, per direction:
  1. Sample the route polyline every SAMPLE_M metres.
  2. At each sample take the nearest drivable named way within MATCH_M; if a
     differently named way is within AMBIGUOUS_M of that distance the sample
     is left unnamed (two roads side by side).
  3. Join equal consecutive samples into stretches; drop stretches shorter
     than MIN_STRETCH_M (junction noise), then join again.
  4. Two stretches of the SAME road separated by an unnamed gap of at most
     JUNCTION_GAP_M are one stretch: the gap is a cross-street junction,
     where the route road does not change. A change of road is never bridged.

Footways, steps, proposed roads, tunnels, motorways and *_link ramps are not
drivable route roads for a jeepney and are skipped.

usage (cwd rutasmart-backend):
    python scripts/build_route_roads.py <osm_roads.json>
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.analytics.corridor import haversine_m  # noqa: E402
from app.analytics.route_roads import DATA_FILE, POLYLINES  # noqa: E402

SAMPLE_M = 5.0
MATCH_M = 12.0
AMBIGUOUS_M = 3.0
MIN_STRETCH_M = 40.0
JUNCTION_GAP_M = 80.0   # same road on both sides of a cross street: one stretch
DRIVABLE = {"trunk", "primary", "secondary", "tertiary", "unclassified", "residential"}


def seg_dist(p, a, b):
    k = math.cos(math.radians(p[0]))
    ax, ay, bx, by, px, py = a[1] * k, a[0], b[1] * k, b[0], p[1] * k, p[0]
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / l2))
    return haversine_m(p[0], p[1], ay + t * dy, (ax + t * dx) / k)


def samples(poly):
    """(chainage_m, (lat, lon)) every SAMPLE_M along the polyline."""
    out, run = [], 0.0
    for (a1, o1), (a2, o2) in zip(poly, poly[1:]):
        seg = haversine_m(a1, o1, a2, o2)
        n = max(1, int(seg // SAMPLE_M))
        for i in range(n):
            t = i / n
            out.append((run + t * seg, (a1 + t * (a2 - a1), o1 + t * (o2 - o1))))
        run += seg
    out.append((run, poly[-1]))
    return out


def stretches(poly, ways):
    names = []
    for ch, p in samples(poly):
        best = {}
        for w in ways:
            g = w["g"]
            if not (w["box"][0] - 2e-4 <= p[0] <= w["box"][1] + 2e-4 and w["box"][2] - 2e-4 <= p[1] <= w["box"][3] + 2e-4):
                continue
            d = min(seg_dist(p, a, b) for a, b in zip(g, g[1:]))
            if d <= MATCH_M and d < best.get(w["name"], math.inf):
                best[w["name"]] = d
        ranked = sorted(best.items(), key=lambda kv: kv[1])
        if not ranked or (len(ranked) > 1 and ranked[1][1] - ranked[0][1] <= AMBIGUOUS_M):
            names.append((ch, None))
        else:
            names.append((ch, ranked[0][0]))

    def runs(seq):
        out = []
        for ch, n in seq:
            if out and out[-1][2] == n:
                out[-1][1] = ch
            else:
                out.append([ch, ch, n])
        return out

    rs = runs(names)
    keep = {(r[0], r[2]) for r in rs if r[2] and r[1] - r[0] >= MIN_STRETCH_M}
    cleaned = [(ch, n if n and any(s <= ch <= e for s, e, nn in rs if nn == n and (s, n) in keep) else None)
               for ch, n in names]
    merged = []
    for s, e, n in runs(cleaned):
        if not n:
            continue
        if merged and merged[-1][2] == n and s - merged[-1][1] <= JUNCTION_GAP_M:
            merged[-1][1] = e
        else:
            merged.append([s, e, n])
    return [[round(s, 1), round(e, 1), n] for s, e, n in merged]


def main(src: str) -> None:
    raw = json.loads(Path(src).read_text(encoding="utf-8"))
    ways = []
    for e in raw["elements"]:
        t = e.get("tags", {})
        if t.get("highway") not in DRIVABLE or t.get("tunnel") == "yes" or "geometry" not in e:
            continue
        g = [(p["lat"], p["lon"]) for p in e["geometry"]]
        if len(g) < 2:
            continue
        lats, lons = [p[0] for p in g], [p[1] for p in g]
        ways.append({"name": t["name"].strip(), "g": g, "box": (min(lats), max(lats), min(lons), max(lons))})
    meta = raw.get("osm3s", {})
    out = {
        "source": "OpenStreetMap contributors (ODbL), Overpass snapshot",
        "osm_base": meta.get("timestamp_osm_base"),
        "method": {"sample_m": SAMPLE_M, "match_m": MATCH_M, "ambiguous_m": AMBIGUOUS_M,
                   "min_stretch_m": MIN_STRETCH_M, "junction_gap_m": JUNCTION_GAP_M, "highway": sorted(DRIVABLE)},
        "directions": {d: stretches(poly, ways) for d, poly in POLYLINES.items()},
    }
    DATA_FILE.write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    for d, rows in out["directions"].items():
        print(d, len(rows), "stretches,", round(sum(e - s for s, e, _ in rows)), "m named")


if __name__ == "__main__":
    main(sys.argv[1])
