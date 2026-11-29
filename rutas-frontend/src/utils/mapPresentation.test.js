// node --test   Map presentation: demand heat, marker kinds, label budget, clean defaults.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CLUSTER_HEAT_OPTIONS, TRIP_HEAT_OPTIONS, HEAT_LEGEND, HEAT_STOPS, binnedDemandHeat, cappedWeights, clusterHeatPoints,
  hotspotOutline, labelBudget, markerKind, occupancyHeatPoints, percentile, samplePoints,
} from "./mapPresentation.js";
import { hotspotLabel } from "./adminFormatters.js";

const SRC = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const read = (rel) => readFileSync(join(SRC, rel), "utf8");

// ── demand heat ──────────────────────────────────────────────────────────────

test("heat weight is the occupancy, capped at the 95th percentile", () => {
  const occ = Array.from({ length: 100 }, (_, i) => i + 1);      // 1..100, P95 = 95
  assert.equal(percentile(occ, 0.95), 95);
  const w = cappedWeights(occ);
  assert.equal(w[94], 1);                     // the 95th value saturates
  assert.equal(w[99], 1);                     // values above the cap saturate, no more
  assert.equal(w[47], 48 / 95);               // proportional below the cap
  assert.ok(w[89] > w[9] * 5);                // high demand is visibly stronger
});

test("one extreme reading does not flatten everything else", () => {
  const occ = [...Array(99).fill(20), 5000];
  const capped = cappedWeights(occ);
  const naive = occ.map((x) => x / Math.max(...occ));            // the old max-normalisation
  assert.equal(capped[0], 1);                 // typical readings stay at full strength
  assert.ok(naive[0] < 0.005);                // ...where the old scale made them invisible
});

test("zero, negative and invalid occupancy add nothing and never break the layer", () => {
  assert.deepEqual(cappedWeights([0, -3, null, undefined, NaN, "x"]), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(cappedWeights([]), []);
  const pts = occupancyHeatPoints([
    { lat: 14.70, lon: 120.96, occupancy: 0 },
    { lat: NaN, lon: 120.96, occupancy: 10 },
    { lat: 14.71, lon: 120.96, occupancy: 10 },
  ]);
  assert.deepEqual(pts, [[14.71, 120.96, 1]]);
  assert.deepEqual(occupancyHeatPoints(null), []);
});

test("heat keeps the recorded coordinates and is deterministic", () => {
  const logs = [{ lat: 14.700113, lon: 120.962031, occupancy: 12 }, { lat: 14.70052, lon: 120.96188, occupancy: 30 }];
  const a = occupancyHeatPoints(logs), b = occupancyHeatPoints(logs);
  assert.deepEqual(a, b);
  assert.deepEqual(a.map(([lat, lon]) => [lat, lon]), logs.map((l) => [l.lat, l.lon]));
});

test("hotspot heat aggregates the same metric: mean occupancy x readings", () => {
  const pts = clusterHeatPoints([
    { centroid_lat: 14.7, centroid_lon: 120.96, avg_occupancy: 10, point_count: 100 },   // 1000
    { centroid_lat: 14.6, centroid_lon: 120.98, avg_occupancy: 20, point_count: 25 },    // 500
    { centroid_lat: 14.65, centroid_lon: 120.98, avg_occupancy: 0, point_count: 90 },    // 0: left out
  ]);
  assert.deepEqual(pts, [[14.7, 120.96, 1], [14.6, 120.98, 0.5]]);
});

test("heat radius is local, not a city-wide blob", () => {
  for (const o of [TRIP_HEAT_OPTIONS, CLUSTER_HEAT_OPTIONS]) {
    assert.ok(o.radius <= 30 && o.blur <= 24, JSON.stringify(o));
    assert.ok(o.minOpacity <= 0.1);           // low demand subtle, not a uniform wash
    assert.equal(o.max, 1);                   // weights are pre-normalised
  }
  assert.match(HEAT_LEGEND.trip, /occupancy/i);
  assert.doesNotMatch(HEAT_LEGEND.trip, /GPS density/i);
});

// ── marker kinds ─────────────────────────────────────────────────────────────

test("fallback hotspots never look like verified stops", () => {
  const verified = markerKind(hotspotLabel({ band: "NAMED", canonical_name: "Monumento", distance_m: 12 }));
  const near = markerKind(hotspotLabel({ band: "NEAR", canonical_name: "Monumento", distance_m: 110 }));
  const road = markerKind(hotspotLabel({ band: "UNNAMED", label_source: "ROAD", road_name: "MacArthur Highway",
    display_name: "Along MacArthur Highway" }));
  const generic = markerKind(hotspotLabel(null, { centroid_lat: 14.6, centroid_lon: 120.98 }));
  assert.deepEqual([verified.kind, near.kind, road.kind, generic.kind], ["verified", "near", "road", "generic"]);
  assert.equal(road.type, "Road hotspot");
  assert.equal(hotspotOutline("verified").dashArray, null);
  assert.ok(hotspotOutline("road").dashArray && hotspotOutline("generic").dashArray);
});

test("label budget grows with zoom; sampling keeps ends and caps the count", () => {
  assert.ok(labelBudget(12) < labelBudget(14) && labelBudget(14) < labelBudget(16));
  assert.ok(labelBudget(13) <= 3);
  const pts = Array.from({ length: 35000 }, (_, i) => ({ i }));
  const s = samplePoints(pts, 2000);
  assert.equal(s.length, 2000);
  assert.equal(s[0].i, 0);
  assert.equal(s[1999].i, 34999);
  assert.equal(samplePoints(pts.slice(0, 10), 2000).length, 10);
});

// ── clean defaults and shared wiring ─────────────────────────────────────────

const tripMap = read("pages/TripMap.jsx");
const demand = read("pages/admin/AdminMap.jsx");
const zones = read("pages/admin/AdminStopZones.jsx");
const preview = read("components/StopZonePublishPreview.jsx");

test("Trip / Day map opens calm: raw GPS readings and corridor line off", () => {
  assert.match(tripMap, /const \[showDots, +setShowDots\] += useState\(false\)/);
  assert.match(tripMap, /const \[showRoute, +setShowRoute\] += useState\(false\)/);
  assert.match(tripMap, /const \[showHeat, +setShowHeat\] += useState\(true\)/);
  assert.match(tripMap, /samplePoints\(filteredLogs, GPS_DETAIL_LIMIT\)/);   // never one marker per reading
  assert.match(tripMap, /preferCanvas/);
  assert.match(tripMap, /binnedDemandHeat\(filteredLogs, mapZoom, TRIP_HEAT_RADIUS\)/);
  assert.match(tripMap, /<FitToData logs=\{filteredLogs\}/);                 // fit the recorded trip
  assert.doesNotMatch(tripMap, /snapToRoad|ClusterNumber/);
});

test("Trip / Day map: one popup per selected hotspot and a compact legend", () => {
  assert.match(tripMap, /<Popup className="rs-hotspot-popup"/);
  assert.match(tripMap, /setSelectedId\(c\.cluster_id\)/);
  assert.match(tripMap, /<MapLegend/);
});

test("Demand Hotspots shows demand heat with the shared legend and keeps its names", () => {
  assert.match(demand, /clusterHeatPoints\(hotspots\)/);
  assert.match(demand, /<HeatLayer points=\{heatPoints\}/);
  assert.match(demand, /<MapLegend/);
  assert.match(demand, /hotspotLabel\(c\.canonical_stop_match, c\)/);
});

test("Stop Zones names every zone with the shared label, per direction", () => {
  assert.match(zones, /hotspotLabel\(c\.canonical_stop_match, c\)/);
  assert.doesNotMatch(zones, />Cluster \{c\.cluster_id\}</);                  // id is never the name
  assert.doesNotMatch(zones, /value: "ALL"/);                                  // no mixed-direction run
  assert.doesNotMatch(zones, /field_stop_match|Unnamed demand hotspot/);
});

test("Publish preview names zones and draws registry stops, not hard-coded ground truth", () => {
  assert.match(preview, /hotspotLabel\(s\.canonical_stop_match/);
  assert.match(preview, /getCanonicalStops\(direction\)/);
  assert.doesNotMatch(preview, /GT_STOPS/);
});

test("trip heat: a loaded dwell is hot, a drive-through is cool, never one band", () => {
  // 3 km of driving: one reading every 25 m with 20 passengers ...
  const drive = Array.from({ length: 120 }, (_, i) => ({ lat: 14.70 - i * 0.000225, lon: 120.96, occupancy: 20 }));
  // ... and dwells: 60 readings with 30 passengers at each of 5 stops along it
  // (on the real trips, loaded dwells are a few % of the bins at any zoom).
  const stopsAt = [14.697, 14.692, 14.687, 14.682, 14.677];
  const dwell = stopsAt.flatMap((lat) =>
    Array.from({ length: 60 }, (_, i) => ({ lat: lat + (i % 3) * 0.00001, lon: 120.96, occupancy: 30 })));
  for (const zoom of [13, 15, 17]) {
    const pts = binnedDemandHeat([...drive, ...dwell], zoom, 18);
    const near = (p) => stopsAt.some((lat) => Math.abs(p[0] - lat) < 0.0004);
    const hot = Math.max(...pts.filter(near).map((p) => p[2]));
    const coolest = Math.min(...pts.filter((p) => !near(p)).map((p) => p[2]));
    assert.equal(hot, 1, `zoom ${zoom}`);
    assert.ok(coolest < 0.4, `zoom ${zoom}: drive-through ${coolest}`);
    assert.ok(pts.every((p) => p[2] > 0 && p[2] <= 1));
  }
});

test("bins sit on real readings and keep the occupancy-weighted position", () => {
  const logs = [{ lat: 14.7, lon: 120.96, occupancy: 10 }, { lat: 14.70001, lon: 120.96, occupancy: 30 }];
  const [[lat, lon, w]] = binnedDemandHeat(logs, 17, 18);
  assert.ok(Math.abs(lat - (14.7 * 10 + 14.70001 * 30) / 40) < 1e-12 && lon === 120.96 && w === 1);
  assert.deepEqual(binnedDemandHeat([{ lat: 14.7, lon: 120.96, occupancy: 0 }], 15), []);
});

test("legend gradient runs low to high (no integer-key reordering)", () => {
  const stops = HEAT_STOPS.map(([s]) => s);
  assert.deepEqual(stops, [...stops].sort((a, b) => a - b));
  assert.equal(stops.at(-1), 1);
});
