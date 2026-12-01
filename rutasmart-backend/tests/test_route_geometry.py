"""The approved MR-001 route geometry: one versioned source, both directions,
coordinate order, bounds, continuity, closeness to the recorded traces, and
that every other copy is generated from it (or derived and checked)."""
import csv
import json
import re
import statistics
import sys
from pathlib import Path

import pytest

from app.analytics import corridor, route_display, route_geometry as g

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT.parent
DIRS = ("MALANDAY-RECTO", "RECTO-MALANDAY")


def _dist_to_line(p, line):
    return min(_seg(p, a, b) for a, b in zip(line, line[1:]))


def _seg(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    den = dx * dx + dy * dy
    t = 0.0 if den == 0 else max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / den))
    return g.haversine_m(p[0], p[1], a[0] + t * dx, a[1] + t * dy)


# ── the file ────────────────────────────────────────────────────────────────

def test_one_versioned_file_with_provenance_and_both_directions():
    doc = json.loads(g.GEOMETRY_FILE.read_text(encoding="utf-8"))
    meta = doc["metadata"]
    assert g.GEOMETRY_FILE.name == "MR-001.route.v1.geojson" and meta["version"] == g.VERSION == 1
    assert meta["route_id"] == "MR-001" and meta["status"] == "approved"
    assert "field-traced" in meta["provenance"]["method"].lower()
    assert len(meta["provenance"]["why_authoritative"]) >= 3
    feats = {f["properties"]["direction"]: f for f in doc["features"]}
    assert set(feats) == set(DIRS)
    for d, f in feats.items():
        assert f["geometry"]["type"] == "LineString"
        assert f["properties"]["vertex_count"] == len(f["geometry"]["coordinates"])


def test_geojson_positions_are_longitude_latitude_and_exports_are_latitude_longitude():
    doc = json.loads(g.GEOMETRY_FILE.read_text(encoding="utf-8"))
    for f in doc["features"]:
        for lon, lat in f["geometry"]["coordinates"]:
            assert 120.9 < lon < 121.0 and 14.6 < lat < 14.73      # [lon, lat] in the file
        line = g.line(f["properties"]["direction"])
        assert line[0] == (f["geometry"]["coordinates"][0][1], f["geometry"]["coordinates"][0][0])
        assert all(14.6 < lat < 14.73 and 120.9 < lon < 121.0 for lat, lon in line)


def test_swapped_coordinates_are_rejected():
    line = g.line("MALANDAY-RECTO")
    with pytest.raises(ValueError, match="swapped"):
        g.validate_line([(lon, lat) for lat, lon in line])
    with pytest.raises(ValueError, match="gap"):
        g.validate_line([line[0], (14.60, 120.98)])


@pytest.mark.parametrize("direction,start,end", [
    ("MALANDAY-RECTO", "Malanday", "Recto"),
    ("RECTO-MALANDAY", "Recto", "Malanday"),
])
def test_endpoints_direction_length_and_continuity(direction, start, end):
    line = g.line(direction)
    malanday, recto = (14.72, 120.958), (14.6035, 120.983)
    ends = {"Malanday": malanday, "Recto": recto}
    assert g.haversine_m(*line[0], *ends[start]) < 700
    assert g.haversine_m(*line[-1], *ends[end]) < 700
    length = sum(g.haversine_m(*a, *b) for a, b in zip(line, line[1:]))
    assert 14_000 < length < 16_000
    assert max(g.haversine_m(*a, *b) for a, b in zip(line, line[1:])) < 300
    # travels the right way: latitude falls going to Recto, rises going to Malanday
    assert (line[-1][0] < line[0][0]) == (direction == "MALANDAY-RECTO")


def test_return_journey_is_its_own_path_not_the_outbound_reversed():
    out, back = g.line("MALANDAY-RECTO"), g.line("RECTO-MALANDAY")
    assert back != out[::-1]
    assert max(_dist_to_line(p, out) for p in back) > 200        # different roads somewhere


def test_bounds_and_gps_envelope():
    (lo_lat, lo_lon), (hi_lat, hi_lon) = g.bounds()
    assert g.ENVELOPE_LAT[0] < lo_lat < hi_lat < g.ENVELOPE_LAT[1]
    assert g.ENVELOPE_LON[0] < lo_lon < hi_lon < g.ENVELOPE_LON[1]
    assert g.in_envelope(14.65, 120.98) and not g.in_envelope(14.80, 120.98)


# ── one source, every consumer ──────────────────────────────────────────────

def test_corridor_matching_uses_the_file():
    assert corridor.MR_CORRIDOR == g.line("MALANDAY-RECTO")
    assert corridor.RM_CORRIDOR == g.line("RECTO-MALANDAY")


def test_gps_envelope_has_one_definition():
    from app.routes import analytics_routes, gps_routes
    assert (gps_routes.LAT_MIN, gps_routes.LAT_MAX) == g.ENVELOPE_LAT
    assert (gps_routes.LON_MIN, gps_routes.LON_MAX) == g.ENVELOPE_LON
    assert (analytics_routes.CORRIDOR_LAT_MIN, analytics_routes.CORRIDOR_LAT_MAX) == g.ENVELOPE_LAT
    for f in ("app/main.py", "app/routes/gps_routes.py", "app/routes/analytics_routes.py"):
        assert not re.search(r"=\s*14\.55,\s*14\.75", (ROOT / f).read_text(encoding="utf-8")), f


def test_frontend_copy_is_generated_from_the_file_and_in_sync():
    sys.path.insert(0, str(ROOT / "scripts"))
    import sync_route_geometry as sync
    target = sync.TARGET
    if not target.exists():
        pytest.skip("frontend not checked out")
    assert target.read_text(encoding="utf-8").replace("\r\n", "\n") == sync.render(), \
        "run python scripts/sync_route_geometry.py"
    assert g.SHA256 in target.read_text(encoding="utf-8")


def test_no_hand_kept_route_coordinate_arrays_remain():
    """A long literal list of MR-001 coordinates anywhere but the GeoJSON and
    its generated copy is a second route geometry. Research inputs and test
    fixtures are allowed (labelled historical)."""
    pair = r"[\[(]\s*14\.\d{4,}\s*,\s*120\.\d{4,}\s*[\])]"
    run = re.compile(r"(?:%s\s*,\s*){20,}" % pair)
    roots = [ROOT / "app", ROOT / "scripts", REPO / "rutas-frontend" / "src", REPO]
    skip = ("routeGeometry.generated.js", "__fixtures__", ".venv", "node_modules", "dist")
    offenders = []
    for root in roots:
        if not root.exists():
            continue
        files = root.glob("*.py") if root == REPO else [*root.rglob("*.py"), *root.rglob("*.js"), *root.rglob("*.jsx")]
        for f in files:
            if any(s in str(f) for s in skip) or f.name.endswith(".test.js"):
                continue
            if run.search(f.read_text(encoding="utf-8", errors="ignore")):
                offenders.append(str(f.relative_to(REPO)))
    assert offenders == []


def test_display_line_is_derived_from_the_approved_line():
    """The admin maps' OSM-snapped display line comes from this geometry: every
    vertex lies within the builder's 20 m snap limit of it, both ways."""
    for d in DIRS:
        disp = [tuple(p) for p in route_display.route_geometry()[d]]
        trace = g.line(d)
        assert max(_dist_to_line(p, trace) for p in disp) <= 20.0
        assert g.haversine_m(*disp[0], *trace[0]) <= 20 and g.haversine_m(*disp[-1], *trace[-1]) <= 20


def test_recorded_traces_lie_on_the_approved_line_of_their_direction():
    rows = list(csv.DictReader(open(ROOT / "data" / "labeled_gps_logs.csv", newline="")))
    by = {"0": "MALANDAY-RECTO", "1": "RECTO-MALANDAY"}
    for code, d in by.items():
        pts = [(float(r["latitude"]), float(r["longitude"])) for r in rows if r["direction"] == code][::40]
        own = statistics.median(_dist_to_line(p, g.line(d)) for p in pts)
        assert own < 3.0, (d, own)
