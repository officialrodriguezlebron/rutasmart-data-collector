"""One source of verified stops and their coordinates.

The app names and places stops from ONE registry: app/data/canonical_stops.csv,
a byte-identical copy of tools/geocoder/canonical_stops.csv, read only through
canonical_stop_match.py. The thesis's 70-stop evaluation list
(cluster_evaluation.GROUND_TRUTH_STOPS) is research data: it may be used to
score clustering, never to name or place anything the app shows. Earlier stop
datasets (app/data/field_stops.json, field_stop_match.py) are gone.
"""
import filecmp
import re
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "app"
REPO = APP.parents[1]

# Modules whose output reaches a passenger or an inspector screen.
APP_FACING = [
    "main.py", "public_live.py",
    "analytics/canonical_stop_match.py", "analytics/stop_publication.py", "analytics/stop_areas.py",
    "analytics/occupancy_segments.py", "analytics/service_summary.py", "analytics/route_geometry.py",
    "analytics/route_display.py", "analytics/route_roads.py", "analytics/corridor.py",
    "routes/gps_routes.py",
]


def test_the_app_registry_is_the_offline_registry():
    tools_copy = REPO / "tools" / "geocoder" / "canonical_stops.csv"
    app_copy = APP / "data" / "canonical_stops.csv"
    assert app_copy.exists()
    if tools_copy.exists():                       # tools/ is the offline source when present
        assert filecmp.cmp(app_copy, tools_copy, shallow=False)


def test_no_app_facing_module_uses_the_evaluation_list_or_old_stop_data():
    for rel in APP_FACING:
        src = (APP / rel).read_text(encoding="utf-8")
        assert "GROUND_TRUTH_STOPS" not in src, rel
        assert not re.search(r"field_stops\.json|field_stop_match|_nearest_gt_banded", src), rel


def test_stop_zone_names_come_only_from_the_verified_registry():
    src = (APP / "routes" / "stop_zone_routes.py").read_text(encoding="utf-8")
    # every "name" a stop-zone response carries is the canonical label
    for line in src.splitlines():
        if re.search(r'"name":\s', line):
            assert "display_name" in line, line
    # the evaluation list only fills the research field nearest_gt_name
    uses = [l for l in src.splitlines() if "_nearest_gt_banded(" in l and "def " not in l]
    assert uses and all("nearest_gt" in l for l in uses), uses


def test_old_stop_datasets_are_gone():
    assert not (APP / "data" / "field_stops.json").exists()
    assert not (APP / "analytics" / "field_stop_match.py").exists()
    assert not (REPO / "stop_zones_endpoint_temp.py").exists()
