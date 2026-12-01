// node --test   Map presentation: route-segment demand heat, display positions, marker kinds, defaults.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HEAT_FLOOR, HEAT_LEGEND, HEAT_STOPS, ROUTE_HEAT_OPTIONS, cappedWeights, hotspotOutline,
  labelBudget, markerKind, markerPosition, percentile, samplePoints, segmentHeat,
} from "./mapPresentation.js";
import { hotspotLabel } from "./adminFormatters.js";

const SRC = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const read = (rel) => readFileSync(join(SRC, rel), "utf8");

/** Backend-shaped segments: 50 m each along a straight north-south route. */
const seg = (i, mean, trips = 3) => ({
  start_m: i * 50, end_m: i * 50 + 50, lat: 14.70 - i * 0.00045, lon: 120.96,
  trips, trip_mean_sum: mean * trips, mean_occupancy: mean, readings: 999, max_occupancy: mean,
});

// ── route-segment demand heat ────────────────────────────────────────────────

test("heat comes from per-trip segment means, never from reading counts", () => {
  const a = segmentHeat([seg(0, 10), seg(1, 30)], 17);
  const b = segmentHeat([{ ...seg(0, 10), readings: 1 }, { ...seg(1, 30), readings: 100000 }], 17);
  assert.deepEqual(a, b);                                         // readings never enter the weight
  assert.ok(a.points[1][2] > a.points[0][2]);                     // more passengers, hotter
});

test("every heat point sits on a route segment (route-constrained)", () => {
  const segs = Array.from({ length: 40 }, (_, i) => seg(i, 10 + (i % 7)));
  for (const zoom of [12, 14, 16, 18]) {
    const { points } = segmentHeat(segs, zoom);
    for (const [lat, lon] of points) assert.ok(segs.some((s) => s.lat === lat && s.lon === lon), `zoom ${zoom}`);
  }
});

test("robust stretch: P5..P98 maps to the scale, extreme outliers do not flatten it", () => {
  const segs = Array.from({ length: 100 }, (_, i) => seg(i, 10 + (i % 10)));   // 10..19 passengers
  segs.push(seg(100, 500));                                                    // one absurd outlier
  const { points, low, high } = segmentHeat(segs, 18);                         // 1 segment per group
  assert.equal(low, percentile(points.map((_, i) => (i < 100 ? 10 + (i % 10) : 500)), 0.05));
  assert.ok(high < 500);                                          // the outlier is clipped, not the scale
  const w = (v) => points.find((_, i) => i < 100 && 10 + (i % 10) === v)[2];
  assert.ok(w(19) >= 0.9 && w(10) <= HEAT_FLOOR + 1e-9);          // full contrast across the real range
  assert.ok(w(15) > w(12) && w(17) > w(15));                       // monotone
});

test("low demand stays visible but weak; nothing is blank or above 1", () => {
  const { points } = segmentHeat([seg(0, 2), seg(1, 3), seg(2, 25), seg(3, 26)], 18);
  for (const [, , w] of points) assert.ok(w >= HEAT_FLOOR && w <= 1);
  assert.equal(points[0][2], HEAT_FLOOR);
});

test("grouping at a coarse zoom averages (trip, segment) pairs, not readings", () => {
  // two 50 m segments in one group: 3 trips at 10 and 1 trip at 30 -> (30+30)/4 = 15
  const { points } = segmentHeat([seg(0, 10, 3), seg(1, 30, 1), seg(40, 99, 2)], 10);
  assert.equal(points.length, 2);
  const g = segmentHeat([seg(0, 10, 3), seg(1, 30, 1)], 10);
  assert.equal(g.low, 15);
});

test("empty and invalid segments never break the layer; output is deterministic", () => {
  assert.deepEqual(segmentHeat(null, 14), { points: [], low: null, high: null });
  assert.deepEqual(segmentHeat([{ start_m: 0, lat: NaN, lon: 1, trips: 1, trip_mean_sum: 1 }], 14).points, []);
  const segs = Array.from({ length: 30 }, (_, i) => seg(i, (i * 7) % 23));
  assert.deepEqual(segmentHeat(segs, 15), segmentHeat(segs, 15));
});

test("heat stays on the corridor: small radius, no zoom attenuation, legend states the metric", () => {
  assert.ok(ROUTE_HEAT_OPTIONS.radius <= 12 && ROUTE_HEAT_OPTIONS.blur <= 10);
  assert.equal(ROUTE_HEAT_OPTIONS.max, 1);
  assert.equal(ROUTE_HEAT_OPTIONS.maxZoom, 1);
  assert.match(HEAT_LEGEND.route, /each trip counted once/i);
  assert.match(HEAT_LEGEND.route, /Not GPS reading density/);
});

test("legend gradient runs low to high (no integer-key reordering)", () => {
  const stops = HEAT_STOPS.map(([s]) => s);
  assert.deepEqual(stops, [...stops].sort((a, b) => a - b));
  assert.equal(stops.at(-1), 1);
});

test("cappedWeights still handles zero and invalid input", () => {
  assert.deepEqual(cappedWeights([0, -3, null, undefined, NaN, "x"]), [0, 0, 0, 0, 0, 0]);
});

// ── display positions ────────────────────────────────────────────────────────

test("markers use the display position when given, the analytical one otherwise", () => {
  const c = { centroid_lat: 14.7001, centroid_lon: 120.9601, display_latitude: 14.7002, display_longitude: 120.9599 };
  assert.deepEqual(markerPosition(c, "centroid_lat", "centroid_lon"), [14.7002, 120.9599]);
  assert.deepEqual(markerPosition({ ...c, display_latitude: null, display_longitude: null }, "centroid_lat", "centroid_lon"),
    [14.7001, 120.9601]);
  assert.equal(c.centroid_lat, 14.7001);                           // analytical value untouched
});

// ── marker kinds ─────────────────────────────────────────────────────────────

test("fallback hotspots never look like verified stops", () => {
  const verified = markerKind(hotspotLabel({ band: "NAMED", canonical_name: "Monumento", distance_m: 12 }));
  const near = markerKind(hotspotLabel({ band: "NEAR", canonical_name: "Monumento", distance_m: 110 }));
  const road = markerKind(hotspotLabel({ band: "UNNAMED", label_source: "ROAD", road_name: "MacArthur Highway",
    display_name: "Along MacArthur Highway" }));
  const generic = markerKind(hotspotLabel(null, { centroid_lat: 14.6, centroid_lon: 120.98 }));
  assert.deepEqual([verified.kind, near.kind, road.kind, generic.kind], ["verified", "near", "road", "generic"]);
  assert.equal(hotspotOutline("verified").dashArray, null);
  assert.ok(hotspotOutline("road").dashArray && hotspotOutline("generic").dashArray);
});

test("label budget grows with zoom; sampling keeps ends and caps the count", () => {
  assert.ok(labelBudget(12) < labelBudget(14) && labelBudget(14) < labelBudget(16));
  const pts = Array.from({ length: 35000 }, (_, i) => ({ i }));
  const s = samplePoints(pts, 2000);
  assert.equal(s.length, 2000);
  assert.equal(s[0].i, 0);
  assert.equal(s[1999].i, 34999);
});

// ── wiring: display vs analytical geometry on every map ──────────────────────

const tripMap = read("pages/TripMap.jsx");
const demand = read("pages/admin/AdminDemandHotspots.jsx");
const zones = read("pages/admin/AdminStopZones.jsx");
const preview = read("components/StopZonePublishPreview.jsx");

test("Trip / Day map: route-constrained path by default, raw GPS only as a diagnostic", () => {
  assert.match(tripMap, /getRouteDisplay\(list\.join\(","\), \{ signal \}\)/);
  assert.match(tripMap, /showTrace && displayPieces\.map/);
  assert.doesNotMatch(tripMap, /tracks\.map\(t => t\.points\.length > 1/);    // raw GPS never drawn as the line
  assert.match(tripMap, /const \[showDots, +setShowDots\] += useState\(false\)/);
  assert.match(tripMap, /samplePoints\(filteredLogs, GPS_DETAIL_LIMIT\)/);       // raw readings, sampled
  assert.match(tripMap, /<FitToData logs=\{fitPoints\}/);
  assert.doesNotMatch(tripMap, /snapToRoad|binnedDemandHeat|occupancyHeatPoints/);
});

test("one route line: Trip Map and Demand Hotspots both draw the backend display route", () => {
  const hook = read("components/map/useRouteLine.js");
  assert.match(hook, /getRouteGeometry\(\)/);
  assert.match(tripMap, /const routeLine = useRouteLine\(direction\);/);
  assert.match(tripMap, /showRoute && routeLine && \(\s*<Polyline positions=\{routeLine\}/);
  assert.match(demand, /const corridorPath {2}= useRouteLine\(direction\);/);
  assert.doesNotMatch(demand, /data\/corridor/);                                // no second geometry
});

test("Trip / Day map: heat from trip-aware segments; markers at display positions", () => {
  assert.match(tripMap, /segmentHeat\(routeDisplay\?\.segments, mapZoom\)/);
  assert.match(tripMap, /markerPosition\(c, "centroid_lat", "centroid_lon"\)/);
  assert.match(tripMap, /center=\{markerPosition\(st, "latitude", "longitude"\)\}/);
  assert.match(tripMap, /Analytical centroid \{c\.centroid_lat\.toFixed\(5\)\}/);   // the real coordinate stays visible
  assert.match(tripMap, /<Popup className="rs-hotspot-popup"/);
});

test("Demand Hotspots: heat and stop areas from ONE scope-wide response; display markers", () => {
  // Same request = same trips: every eligible trip of the direction in the scope.
  assert.match(demand, /const a = useStopAreas\(scope, direction, token\);/);
  assert.match(demand, /segmentHeat\(a\.segments, mapZoom\)/);
  assert.doesNotMatch(demand, /getRouteDisplay|sentIds|truncated/);          // no 50-trip sample
  assert.match(demand, /center=\{markerPosition\(c, "centroid_lat", "centroid_lon"\)\}/);
  assert.match(demand, /Stop area centre \(mean of the stop visits\)/);
  assert.match(demand, /hotspotLabel\(c\.canonical_stop_match, c\)/);
  assert.doesNotMatch(demand, /clusterHeatPoints/);
});

test("Stop Zones and publish preview keep the shared names", () => {
  assert.match(zones, /hotspotLabel\(c\.canonical_stop_match, c\)/);
  assert.doesNotMatch(zones, /value: "ALL"/);
  assert.match(preview, /hotspotLabel\(s\.canonical_stop_match/);
  assert.doesNotMatch(preview, /GT_STOPS/);
});

test("the admin sidebar is fixed and the main column scrolls on desktop", () => {
  const css = read("pages/AdminDashboard.css");
  const block = css.slice(css.indexOf("@media (min-width: 769px)"));
  assert.match(block, /\.admin-sidebar \{[^}]*position: sticky;[^}]*height: 100dvh;[^}]*overflow-y: auto;/);
  assert.match(block, /\.admin-main \{[^}]*height: 100dvh;[^}]*overflow-y: auto;/);
});
