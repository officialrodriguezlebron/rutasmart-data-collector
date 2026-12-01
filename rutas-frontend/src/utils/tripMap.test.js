// node --test   Single Trip and By Day maps: shared naming, geography and direction.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  MR, RM, directionForTrip, stopsForDirection, tracksByTrip,
} from "./tripMapData.js";

const SRC = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const read = (rel) => readFileSync(join(SRC, rel), "utf8");
const tripMap = read("pages/TripMap.jsx");
const trips = read("pages/admin/AdminTrips.jsx");
const zones = read("pages/admin/AdminStopZones.jsx");
const demand = read("pages/admin/AdminDemandHotspots.jsx");

// ── direction and trip selection ─────────────────────────────────────────────

test("an explicit direction wins over the trip id; ids are parsed otherwise", () => {
  assert.equal(directionForTrip("2026-05-09_JEEP4_MLD-RCT_c49e", RM), RM);
  assert.equal(directionForTrip("2026-05-28_JEEP-006_RECTO-MALANDAY_ab12"), RM);
  assert.equal(directionForTrip("ALANDAY_1234"), RM);
  assert.equal(directionForTrip("2026-05-28_JEEP-006_MALANDAY-RECTO_ab12"), MR);
});

// ── geography ────────────────────────────────────────────────────────────────

test("GPS tracks keep the recorded coordinates and stay one path per trip", () => {
  const logs = { t1: [{ lat: 14.70011, lon: 120.96203 }, { lat: 14.70052, lon: 120.96188 }],
                 t2: [{ lat: 14.61, lon: 120.98 }, { lat: NaN, lon: 120.98 }], t3: [] };
  const out = tracksByTrip(logs);
  assert.deepEqual(out.map((t) => t.tripId), ["t1", "t2"]);
  assert.deepEqual(out[0].points, logs.t1);                     // untouched, same order
  assert.equal(out[1].points.length, 1);                        // invalid point dropped, not moved
});

test("verified stops: own direction or BOTH, one marker per physical stop", () => {
  const stops = [
    { canonical_stop_id: "S1", direction: "BOTH", latitude: 14.7, longitude: 120.96 },
    { canonical_stop_id: "S1", direction: "BOTH", latitude: 14.7, longitude: 120.96 },
    { canonical_stop_id: "S2", direction: RM, latitude: 14.6, longitude: 120.98 },
    { canonical_stop_id: "S3", direction: MR, latitude: 14.61, longitude: 120.98 },
    { canonical_stop_id: "S4", direction: MR, latitude: null, longitude: 120.98 },
  ];
  assert.deepEqual(stopsForDirection(stops, MR).map((s) => s.canonical_stop_id), ["S1", "S3"]);
  assert.deepEqual(stopsForDirection(stops, RM).map((s) => s.canonical_stop_id), ["S1", "S2"]);
});

// ── the three maps use the same naming and geography ─────────────────────────

test("Single Trip / Day map names every cluster with the shared formatter", () => {
  assert.match(tripMap, /import \{ hotspotLabel \} from "\.\.\/utils\/adminFormatters"/);
  assert.match(tripMap, /hotspotLabel\(c\.canonical_stop_match, c\)/);
  assert.match(tripMap, /<strong>\{hl\.text\}<\/strong>/);
});

test("Single Trip / Day map draws the registry, not a hard-coded stop list", () => {
  assert.doesNotMatch(tripMap, /GROUND_TRUTH|GT-\{/);
  assert.match(tripMap, /getCanonicalStops\(direction\)/);
  assert.match(tripMap, /stopsForDirection\(r\.data, direction\)/);
});

test("Single Trip / Day map never snaps GPS or centroids", () => {
  assert.doesNotMatch(tripMap, /snapToRoad\(/);
  assert.match(tripMap, /markerPosition\(c, "centroid_lat", "centroid_lon"\)/);   // display position, analytical kept
  assert.match(tripMap, /const filteredLogs = logs;/);
});

test("single-trip investigation lives under Trips and gets the trip's recorded direction", () => {
  assert.match(trips, /<TripMap tripId=\{mapTrip\.trip_id\} direction=\{mapTrip\.direction\}/);
  assert.match(trips, /params\.get\("trip"\)/);                 // ?trip= deep link (old /analytics?trip=)
});

test("Demand Hotspots, Stop Zones and the trip map share one label call", () => {
  for (const src of [demand, zones, tripMap]) {
    assert.match(src, /hotspotLabel\(c\.canonical_stop_match, c\)/);
    assert.doesNotMatch(src, /hotspotLabel\(c\.canonical_stop_match\)/);   // never without the cluster
    assert.doesNotMatch(src, /field_stop_match/);
  }
});

test("no source file still renders the old Unnamed wording", () => {
  const hits = [];
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(jsx?|css)$/.test(f) && !f.endsWith(".test.js")
               && /Unnamed demand hotspot|No nearby field stop identified/.test(readFileSync(p, "utf8"))) hits.push(p);
    }
  };
  walk(SRC);
  assert.deepEqual(hits, []);
});
