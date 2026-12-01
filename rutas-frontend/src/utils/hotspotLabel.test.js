// node --test   Demand Hotspots labels and the map's basemap/marker wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  hotspotLabel, HOTSPOT_BAND, HOTSPOT_LABEL_TONE, HOTSPOT_SOURCE, genericHotspotLabel, DEMAND_COLOR,
  zoneDisplayName,
} from "./adminFormatters.js";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../config/basemap.js";

const SRC = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const read = (rel) => readFileSync(join(SRC, rel), "utf8");
const OLD_LABEL = "No nearby field stop identified";

const named = { band: "NAMED", display_name: "Mercury Drug Store (Malanday)",
  canonical_stop_id: "STOP-VAL-005", canonical_name: "Mercury Drug Store (Malanday)",
  distance_m: 31.4, alternative_stop_name: null, contested: false };

// ── labels ───────────────────────────────────────────────────────────────────

test("a named hotspot shows the verified canonical name exactly", () => {
  const l = hotspotLabel(named);
  assert.equal(l.band, HOTSPOT_BAND.NAMED);
  assert.equal(l.text, "Mercury Drug Store (Malanday)");
  assert.equal(l.detail, "31 m from verified stop");
  assert.equal(l.tone, "named");
});

test("a nearby hotspot shows Near <name>", () => {
  const l = hotspotLabel({ ...named, band: "NEAR", display_name: "Near Mercury Drug Store (Malanday)", distance_m: 112.6 });
  assert.equal(l.text, "Near Mercury Drug Store (Malanday)");
  assert.equal(l.detail, "113 m from verified stop");
  assert.equal(l.tone, "near");
});

test("tie and contest details are carried for the popup", () => {
  const l = hotspotLabel({ ...named, band: "NEAR", alternative_stop_name: "Marisyl School", contested: true });
  assert.equal(l.alternative, "Marisyl School");
  assert.equal(l.contested, true);
});

const cluster = { cluster_id: 7, centroid_lat: 14.619603, centroid_lon: 120.982003 };

test("an unmatched hotspot on the route is named after its road, not as a stop", () => {
  const l = hotspotLabel({ band: "UNNAMED", display_name: "Along MacArthur Highway",
    label_source: "ROAD", road_name: "MacArthur Highway", canonical_stop_id: null,
    canonical_name: null, distance_m: 264.4, nearest_canonical_stop_id: "STOP-VAL-030" }, cluster);
  assert.equal(l.band, HOTSPOT_BAND.UNNAMED);
  assert.equal(l.source, HOTSPOT_SOURCE.ROAD);
  assert.equal(l.text, "Along MacArthur Highway");
  assert.match(l.detail, /No verified stop within 150 m/);
  assert.equal(l.tone, "road");
  assert.equal(l.physicalLocationId, null);
});

test("an unmatched hotspot off any named road gets the stable centroid label", () => {
  const l = hotspotLabel({ band: "UNNAMED", display_name: "Stop area at 14.6196, 120.9820",
    label_source: "GENERIC", distance_m: 255.2 }, cluster);
  assert.equal(l.text, "Stop area at 14.6196, 120.9820");
  assert.equal(l.text, genericHotspotLabel(cluster));        // same text as the backend
  assert.equal(l.source, HOTSPOT_SOURCE.GENERIC);
  assert.equal(l.tone, "unnamed");
});

test("no payload ever renders as blank or as the old Unnamed wording", () => {
  const payloads = [undefined, null, {}, { band: "NAMED" }, { band: "NEAR", canonical_name: "X" },
    { band: "NAMED", canonical_name: "  ", distance_m: 5 },
    { band: "MATCHED", canonical_name: "X", distance_m: 5 },
    // an older backend's unnamed payload
    { band: "UNNAMED", display_name: "Unnamed demand hotspot", distance_m: 400 },
    // a ROAD claim without a road name is not trusted
    { band: "UNNAMED", label_source: "ROAD", display_name: "Along X" },
    // the old field_stop_match shape is not understood as a name
    { status: "matched", stop_name: "Isetann", distance_m: 71 }];
  for (const m of payloads) {
    const l = hotspotLabel(m, cluster);
    assert.equal(l.text, genericHotspotLabel(cluster), JSON.stringify(m));
    assert.ok(l.text.trim() && !/Unnamed demand hotspot|Demand hotspot/.test(l.text));
    assert.equal(l.physicalLocationId, null);
  }
  // without a cluster the label is still non-empty
  assert.equal(hotspotLabel(null).text, "Stop area");
  assert.equal(hotspotLabel(null, { cluster_id: 3 }).text, "Stop area 3");
});

test("a legacy 'Demand hotspot at …' name from an older backend is shown as a stop area", () => {
  const legacy = hotspotLabel({ band: "UNNAMED", display_name: "Demand hotspot at 14.6196, 120.9820",
    label_source: "GENERIC", distance_m: 255.2 }, cluster);
  assert.equal(legacy.text, "Stop area at 14.6196, 120.9820");
  assert.equal(legacy.source, HOTSPOT_SOURCE.GENERIC);
  assert.equal(zoneDisplayName("Demand hotspot at 14.6196, 120.9820"), "Stop area at 14.6196, 120.9820");
  assert.equal(zoneDisplayName("Demand hotspot (no valid coordinate)"), "Stop area (no valid coordinate)");
  for (const keep of ["Monumento LRT", "Near Mercury Drug Store (Malanday)", "Along MacArthur Highway", "", null, undefined]) {
    assert.equal(zoneDisplayName(keep), keep);
  }
});

test("every published-name display relabels legacy names", () => {
  assert.match(read("pages/PassengerStopMap.jsx"), /esc\(zoneDisplayName\(zone\.name\) \|\| "Stop area"\)/);   // public tooltip
  assert.match(read("pages/PassengerStopMap.jsx"), /\{zoneDisplayName\(selZone\.name\) \|\| selTier\.badge\}/);   // public panel
  assert.match(read("pages/admin/AdminStopZones.jsx"), /\{zoneDisplayName\(z\.name\)\}/);                      // admin table
  assert.match(read("utils/adminFormatters.js"), /zoneDisplayName\(match\.display_name\.trim\(\)\)/);           // preview, maps
});

test("the generic label is stable: the same centroid always gives the same text", () => {
  assert.equal(genericHotspotLabel({ ...cluster, cluster_id: 99 }), genericHotspotLabel(cluster));
});

test("a named hotspot passes its shared physical identity through", () => {
  assert.equal(hotspotLabel({ ...named, physical_location_id: "STOP-VAL-005" }).physicalLocationId, "STOP-VAL-005");
});

test("near and unnamed hotspots never carry a physical identity", () => {
  // even if a payload wrongly included one, only NAMED may assert identity
  assert.equal(hotspotLabel({ ...named, band: "NEAR", physical_location_id: "STOP-VAL-005" }).physicalLocationId, null);
  assert.equal(hotspotLabel({ band: "UNNAMED", physical_location_id: "STOP-VAL-005" }).physicalLocationId, null);
  assert.equal(hotspotLabel(null).physicalLocationId, null);
});

test("opposite-direction hotspots at one place share identity, not analytics", () => {
  const mr = { cluster_id: 4, centroid_lat: 14.7178, point_count: 30, avg_occupancy: 10,
    canonical_stop_match: { ...named, physical_location_id: "STOP-VAL-005", distance_m: 35 } };
  const rm = { cluster_id: 2, centroid_lat: 14.7171, point_count: 30, avg_occupancy: 20,
    canonical_stop_match: { ...named, physical_location_id: "STOP-VAL-005", distance_m: 42 } };
  const [a, b] = [mr, rm].map((c) => hotspotLabel(c.canonical_stop_match));
  assert.equal(a.physicalLocationId, b.physicalLocationId);
  assert.notEqual(mr.centroid_lat, rm.centroid_lat);        // two records, untouched
  assert.notEqual(mr.avg_occupancy, rm.avg_occupancy);
});

test("the old misleading label is gone from every source file", () => {
  const hits = [];
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(jsx?|css)$/.test(f) && !f.endsWith(".test.js") && readFileSync(p, "utf8").includes(OLD_LABEL)) hits.push(p);
    }
  };
  walk(SRC);
  assert.deepEqual(hits, []);
});

test("every label tone has a colour, separate from the demand palette", () => {
  for (const tone of ["named", "near", "road", "unnamed"]) assert.ok(HOTSPOT_LABEL_TONE[tone]);
  const tier = new Set(Object.values(DEMAND_COLOR));
  for (const c of Object.values(HOTSPOT_LABEL_TONE)) assert.ok(!tier.has(c));
});

// ── the Demand Hotspots page wiring ──────────────────────────────────────────

const page = read("pages/admin/AdminDemandHotspots.jsx");

test("marker colour is the stop area's occupancy band, never a demand tier", () => {
  // The Normal/Moderate/High/Critical tiers classified per-reading occupancy,
  // which is not a demand distribution; the inspector map no longer uses them.
  assert.deepEqual(DEMAND_COLOR, { Normal: "#30d158", Moderate: "#ffd60a", High: "#ff9f0a", Critical: "#ff453a" });
  assert.match(page, /const st = capacityStatus\(c\.mean_load_factor_pct\);/);
  assert.match(page, /fillColor: st\.fill/);
  assert.doesNotMatch(page, /DEMAND_COLOR|demand_tier/);
});

test("markers sit at the centroid's route display position, never on a stop coordinate", () => {
  assert.match(page, /center=\{markerPosition\(c, "centroid_lat", "centroid_lon"\)\}/);
  assert.doesNotMatch(page, /canonical_stop_match[^\n]*\b(latitude|longitude)\b/);
});

test("marker tooltip, popup, list and findings all use the same label", () => {
  // One label function, fed into the findings every view renders from.
  assert.match(page, /const labelOf = \(c\) => stopAreaLabel\(hotspotLabel\(c\.canonical_stop_match, c\)\);/);
  assert.equal((page.match(/hotspotLabel\(/g) || []).length, 1);
  assert.match(page, /stopAreaFindings\(hotspots, \{ directionTrips: dirTrips, labelOf \}\)/);
  // Tooltip repeats the name, the trip support and the colour band as text.
  assert.match(page, /<Tooltip[^>]*>\s*\{hl\.text\} · \{f\.trips \?\? "—"\} of \{dirTrips\} trips · \{st\.label\.toLowerCase\(\)\}\s*<\/Tooltip>/);
  assert.match(page, /admin-map-popup-name">\{hl\.text\}/);
  assert.match(page, /Stop area \{c\.cluster_id\}/);   // identification kept
  assert.doesNotMatch(page, /fieldStopLabel|field_stop_match/);
});

test("popups, zoom control, corridor path and fly-to are still wired", () => {
  assert.match(page, /<Popup className="admin-map-popup" autoPanPaddingTopLeft=\{\[10, 56\]\}/);
  assert.match(page, /zoomControl/);
  assert.match(page, /<Polyline positions=\{corridorPath\}/);
  assert.match(page, /setFlyTarget\(\(prev\) => \(\{ lat: c\.centroid_lat, lon: c\.centroid_lon/);
});

// ── basemap ──────────────────────────────────────────────────────────────────

test("basemap keeps a keyless tile URL, attribution and max zoom", () => {
  assert.match(TILE_URL, /^https:\/\/.+\{z\}\/\{x\}\/\{y\}/);
  assert.doesNotMatch(TILE_URL, /api_?key|access_token|\{key\}/i);
  assert.match(TILE_ATTRIBUTION, /OpenStreetMap/);
  assert.ok(TILE_MAX_ZOOM >= 18);
  assert.match(page, /<TileLayer url=\{TILE_URL\} attribution=\{TILE_ATTRIBUTION\}/);
});

test("the muted basemap is scoped to the tile pane of this map only", () => {
  const css = read("pages/admin/AdminDemandHotspots.css");
  assert.match(page, /className="admin-map-muted"/);
  const rule = css.match(/\.admin-map-muted ([^{]+)\{([^}]*)\}/);
  assert.ok(rule, "muted rule present");
  assert.equal(rule[1].trim(), ".leaflet-tile-pane");          // tiles only, not markers or controls
  assert.match(rule[2], /filter:/);
  // the shared rule every other map uses is untouched
  assert.match(read("index.css"), /\.leaflet-tile-pane \{\s*filter: invert\(1\) hue-rotate\(180deg\) brightness\(0\.92\) contrast\(0\.88\) saturate\(0\.55\);/);
});

test("between two verified stops: named by them, never 'Unnamed'; old wording is relabelled", () => {
  const l = hotspotLabel({ band: "UNNAMED", label_source: "BETWEEN_VERIFIED_STOPS",
    display_name: "Between Monumento and 5th Avenue", between_from: "Monumento", between_to: "5th Avenue",
    distance_m: 260 }, cluster);
  assert.equal(l.text, "Between Monumento and 5th Avenue");
  assert.equal(l.source, "BETWEEN_VERIFIED_STOPS");
  assert.match(l.detail, /between verified stops Monumento and 5th Avenue/);
  assert.equal(l.physicalLocationId, null);
  assert.equal(zoneDisplayName("Unnamed stop area at 14.6257, 120.9786"), "Stop area at 14.6257, 120.9786");
  assert.equal(zoneDisplayName("Demand hotspot at 14.6257, 120.9786"), "Stop area at 14.6257, 120.9786");
  for (const m of [null, { band: "UNNAMED", label_source: "GENERIC", display_name: "Unnamed stop area at 1, 2" }]) {
    assert.doesNotMatch(hotspotLabel(m, cluster).text, /Unnamed/);
  }
});
