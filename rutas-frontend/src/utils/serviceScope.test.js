// node --test   Inspector scope, redirects, no-data rules, findings, exports, navigation.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseScope, scopeToParams, resolveScope, legacyRedirect, fmtPct, describeScope,
  attentionItems, stopAreaFindings, stopAreaSentence, summaryCsvRows, eligibleIdsFor,
  manilaTime, TIME_WINDOWS, scopedPath,
} from "./serviceScope.js";
import { toCsv, csvCell } from "./csv.js";
import { loadSeries } from "./tripSeries.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(SRC, rel), "utf8");
/** Source without comments, so a doc comment naming a removed thing is not a hit. */
const code = (rel) => read(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const P = (q) => new URLSearchParams(q);

// ── scope in the URL ─────────────────────────────────────────────────────────
test("scope round-trips through the URL: one day, a range, a direction", () => {
  const day = parseScope(P("date=2026-11-05&dir=RECTO-MALANDAY"));
  assert.deepEqual([day.dateFrom, day.dateTo, day.direction], ["2026-11-05", "2026-11-05", "RECTO-MALANDAY"]);
  assert.equal(scopeToParams(day).toString(), "date=2026-11-05&dir=RECTO-MALANDAY");
  const range = parseScope(P("from=2026-11-09&to=2026-11-03"));         // swapped on purpose
  assert.deepEqual([range.dateFrom, range.dateTo], ["2026-11-03", "2026-11-09"]);
  assert.equal(scopeToParams(range).toString(), "from=2026-11-03&to=2026-11-09");
});

test("invalid params fall back; per-direction pages never get Both directions", () => {
  const s = parseScope(P("date=yesterday&dir=SIDEWAYS"), { allowAll: false });
  assert.equal(s.dateFrom, null);
  assert.equal(s.direction, "MALANDAY-RECTO");
  assert.equal(parseScope(P("dir=ALL"), { allowAll: false }).direction, "MALANDAY-RECTO");
});

test("no date means the latest service day with trips, not an arbitrary trip", () => {
  const s = resolveScope(parseScope(P("")), [{ date: "2026-11-12", trips: 4 }, { date: "2026-11-05", trips: 9 }]);
  assert.deepEqual([s.dateFrom, s.dateTo], ["2026-11-12", "2026-11-12"]);
  assert.match(describeScope(s), /^12 Nov 2026 · Both directions$/);
});

test("Manila times: a UTC instant shows in Manila; naive strings are UTC", () => {
  assert.equal(manilaTime("2026-11-04T16:30:00Z"), "12:30 AM");
  assert.equal(manilaTime("2026-11-04 16:30:00"), "12:30 AM");
  assert.equal(manilaTime(null), "—");
});

test("time windows are the four documented, non-overlapping Manila windows", () => {
  assert.deepEqual(TIME_WINDOWS.map((w) => w.range), ["06:00–08:59", "09:00–15:59", "16:00–18:59", "19:00–05:59"]);
});

// ── old URLs ─────────────────────────────────────────────────────────────────
test("obsolete research URLs redirect to the operational page, keeping filters", () => {
  assert.equal(legacyRedirect("/analytics", "?tab=time&date=2026-11-05&direction=RECTO-MALANDAY"),
    "/admin/map?date=2026-11-05&dir=RECTO-MALANDAY");
  assert.equal(legacyRedirect("/analytics", "?trip=TRIP-9"), "/admin/trips?trip=TRIP-9");
  assert.equal(legacyRedirect("/analytics", "?tab=dbscan"), "/admin/stop-zones");
  assert.equal(legacyRedirect("/analytics", ""), "/admin/overview");
  assert.equal(legacyRedirect("/admin/demand", "?from=2026-11-01&to=2026-11-07"), "/admin/map?from=2026-11-01&to=2026-11-07");
  assert.equal(legacyRedirect("/admin/corridors"), "/admin/map");
  for (const p of ["/admin/evaluate", "/admin/sensitivity", "/admin/overlap", "/admin/zones"]) {
    assert.equal(legacyRedirect(p), "/admin/stop-zones");
  }
  assert.equal(legacyRedirect("/admin/pipeline", "?trip=T1"), "/admin/trips?trip=T1");
  assert.equal(legacyRedirect("/admin/research"), "/admin/overview");
  assert.equal(legacyRedirect("/admin/research", "?dir=BOGUS"), "/admin/overview");
});

test("App routes every obsolete path through the redirect, inside the admin guard", () => {
  const app = read("App.jsx");
  assert.match(app, /\["demand", "corridors", "zones", "research", "pipeline", "sensitivity", "evaluate", "overlap"\]/);
  assert.match(app, /<Route path="\/analytics" element=\{<LegacyRedirect \/>\} \/>/);
  const guard = app.indexOf("<RequireAdmin><AdminShell /></RequireAdmin>");
  assert.ok(guard > 0 && guard < app.indexOf('path="/analytics"'));
  assert.doesNotMatch(app, /import (AnalyticsEngine|AdminResearch|AdminPipeline|AdminSensitivity|AdminEvaluate|AdminOverlap|AdminCorridors)/);
});

test("the sidebar has exactly the six inspector destinations", () => {
  const shell = code("pages/admin/AdminShell.jsx");
  const labels = [...shell.matchAll(/label: "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(labels, ["Overview", "Demand Hotspots", "Trips", "Stop Zones", "Conductors", "Export Data"]);
  assert.doesNotMatch(shell, /Research tools|Analytics Engine|Pipeline Inspector|Sensitivity|Route Overlap|Evaluation/);
});

// ── no-data honesty ──────────────────────────────────────────────────────────
test("a missing value is 'No observations', never 0%", () => {
  assert.equal(fmtPct(null), "No observations");
  assert.equal(fmtPct(undefined), "No observations");
  assert.equal(fmtPct(0), "0%");
  assert.equal(fmtPct(107.19, 1), "107.2%");
});

const win = (direction, window, o) => ({ direction, window, range: "", trips: 0, vehicles: 0, readings: 0,
  mean_load_factor_pct: null, above_capacity_pct: null, max_occupancy: null, ...o });

test("attention items: thin evidence raises no service prompts", () => {
  const s = { totals: { trips: 2 }, windows: [win("MALANDAY-RECTO", "Midday", { trips: 2, readings: 900, mean_load_factor_pct: 140, above_capacity_pct: 90 })], trips: [] };
  const items = attentionItems(s);
  assert.equal(items.length, 1);
  assert.match(items[0].title, /Only 2 trips observed/);
  assert.doesNotMatch(JSON.stringify(items), /departure spacing/);
});

test("attention items: crowding needs 3+ trips, cites its number and scope, follow-up is conditional", () => {
  const s = {
    totals: { trips: 8 },
    windows: [
      win("MALANDAY-RECTO", "Afternoon Peak", { trips: 4, vehicles: 3, readings: 2000, mean_load_factor_pct: 112.4, above_capacity_pct: 61 }),
      win("MALANDAY-RECTO", "Midday", { trips: 2, readings: 300, mean_load_factor_pct: 130, above_capacity_pct: 80 }),  // too few trips
      win("RECTO-MALANDAY", "Morning Peak", { trips: 4, readings: 900, mean_load_factor_pct: 21, above_capacity_pct: 0 }),
      win("ALL", "Afternoon Peak", { trips: 9, readings: 4000, mean_load_factor_pct: 150, above_capacity_pct: 70 }), // combined row ignored
      win("RECTO-MALANDAY", "Off-Peak", {}),                                                                        // empty window
    ],
    trips: [{ eligible: true, quality_status: "Weak GPS" }],
  };
  const items = attentionItems(s);
  assert.equal(items[0].tone, "attention");
  assert.match(items[0].title, /Afternoon Peak, Malanday → Recto/);
  assert.match(items[0].body, /112% of seats/);
  assert.match(items[0].scope, /4 trips/);
  assert.match(items[0].action, /^Consider/);
  assert.ok(!items.some((i) => /Midday/.test(i.title)));
  assert.ok(items.some((i) => /Light loads: Morning Peak/.test(i.title)));
  assert.ok(items.some((i) => /weak GPS/.test(i.title)));
  assert.ok(!items.some((i) => /Off-Peak/.test(i.title)));
});

// ── stop areas ───────────────────────────────────────────────────────────────
const cl = (id, o) => ({ cluster_id: id, point_count: 100, load_factor_pct: 50, cluster_type: "TRUE_STOP", ...o });
const named = () => ({ text: "Monumento", tone: "named" });
const road = () => ({ text: "Along Rizal Avenue", tone: "road" });

test("stop areas rank by distinct trips, never by GPS points", () => {
  const f = stopAreaFindings([
    cl(1, { point_count: 5000, trip_count: 1, visit_count: 1 }),   // one long dwell
    cl(2, { point_count: 80, trip_count: 6, visit_count: 6, trips_by_period: { Midday: 4, "Morning Peak": 2 } }),
    cl(3, { cluster_type: "MOVING", trip_count: 9 }),               // traffic, dropped
  ], { directionTrips: 8, labelOf: (c) => (c.cluster_id === 2 ? named() : road()) });
  assert.deepEqual(f.map((x) => x.cluster.cluster_id), [2, 1]);
  assert.equal(f[0].share, 75);
  assert.deepEqual(f[0].topWindow, { name: "Midday", trips: 4 });
  assert.equal(stopAreaSentence(f[0], 8), "Vehicles stopped near Monumento on 6 of 8 trips, most often in the Midday (09:00–15:59) window.");
  assert.ok(f[1].caveats.some((c) => /only 1 trip/.test(c)));
  assert.ok(f[1].caveats.some((c) => /Inferred location/.test(c)));
  assert.equal(f[1].strong, false);
});

test("eligible trips per direction come from the summary, in its order", () => {
  const s = { trips: [
    { trip_id: "C", eligible: true, direction: "RECTO-MALANDAY" },
    { trip_id: "B", eligible: false, direction: "MALANDAY-RECTO" },
    { trip_id: "A", eligible: true, direction: "MALANDAY-RECTO" },
  ] };
  assert.deepEqual(eligibleIdsFor(s, "MALANDAY-RECTO"), ["A"]);
  assert.deepEqual(eligibleIdsFor(s, "ALL"), ["C", "A"]);
});

// ── exports ──────────────────────────────────────────────────────────────────
test("route summary CSV carries the UI's labels, scope, time zone and empty values", () => {
  const summary = {
    eligibility: { rule: "Completed trips with at least 20 recorded readings.", excluded: { Cancelled: 1 } },
    aggregation: "Reading-weighted",
    totals: { trips: 1, vehicles: 1, readings: 30, mean_load_factor_pct: 50, above_capacity_pct: 0, max_occupancy: 13 },
    by_direction: { "MALANDAY-RECTO": { trips: 1, vehicles: 1, readings: 30, mean_load_factor_pct: 50, above_capacity_pct: 0, max_occupancy: 13 } },
    windows: [win("MALANDAY-RECTO", "Off-Peak", { range: "19:00–05:59" })],
    days: [{ date: "2026-11-05", trips: 1, vehicles: 1, readings: 30, mean_load_factor_pct: 50, above_capacity_pct: 0 }],
    trips: [{ trip_id: "T1", service_day: "2026-11-05", start_time: "2026-11-05T01:00:00Z", direction: "MALANDAY-RECTO",
      vehicle: "J1", status: "COMPLETED", eligible: true, exclusion_reason: null, duration_min: 40, readings: 30,
      gps: { good: 30, acceptable: 0, poor: 0 }, quality_status: "Good", mean_load_factor_pct: 50, capacity: 26, max_occupancy: 13 }],
  };
  const csv = toCsv(summaryCsvRows(summary, "5 Nov 2026 · Malanday → Recto"));
  assert.match(csv, /Scope,5 Nov 2026 · Malanday → Recto/);
  assert.match(csv, /Asia\/Manila/);
  assert.match(csv, /Malanday → Recto,Off-Peak,19:00–05:59,0,0,0,No observations,No observations,/);
  assert.match(csv, /T1,2026-11-05,9:00 AM,Malanday → Recto,J1,COMPLETED,yes/);
  assert.match(csv, /Cancelled: 1/);
});

test("CSV cells are quoted and formula-safe", () => {
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(csvCell(-5), "-5");
  assert.equal(csvCell(null), "");
});

// ── load factor chart ───────────────────────────────────────────────────────
test("trip load-factor series: per-minute mean and max, untimed readings skipped", () => {
  const s = loadSeries([
    { timestamp: "2026-11-05T01:00:05Z", occupancy: 13 },
    { timestamp: "2026-11-05T01:00:35Z", occupancy: 26 },
    { timestamp: "2026-11-05T01:01:10Z", occupancy: 39 },
    { timestamp: null, occupancy: 99 },
  ], 26);
  assert.deepEqual(s.map((p) => [p.mean, p.max, p.n]), [[75, 100, 2], [150, 150, 1]]);
  assert.deepEqual(loadSeries([{ timestamp: "2026-11-05T01:00:05Z", occupancy: 1 }], 0), []);
});

test("the 100% line is drawn only on the plotted load-factor chart, and labelled", () => {
  const chart = read("components/admin/LoadFactorChart.jsx");
  assert.match(chart, /100% = every seat taken/);
  assert.match(chart, /if \(series\.length < 2\)/);            // no series, no line
  for (const f of ["pages/admin/AdminTrips.jsx", "pages/admin/AdminOverview.jsx", "pages/admin/AdminMap.jsx", "pages/admin/AdminStopZones.jsx"]) {
    assert.doesNotMatch(read(f), /rs-bar-ref|trips-load-ref/, f);
  }
});

test("occupancy is never labelled as passenger demand on the inspector pages", () => {
  for (const f of ["pages/admin/AdminOverview.jsx", "pages/admin/AdminMap.jsx", "pages/admin/AdminStopZones.jsx", "pages/admin/AdminTrips.jsx"]) {
    const src = code(f);
    assert.doesNotMatch(src, /High \+ Critical demand|Critical demand|demand tier|DemandTierLegend|DemandDistribution/i, f);
    assert.doesNotMatch(src, /silhouette|davies|precision|recall|minPts|eps_m/i, f);
  }
});

test("scoped links carry date and direction", () => {
  assert.equal(scopedPath("/admin/map", { dateFrom: "2026-11-05", dateTo: "2026-11-05", direction: "RECTO-MALANDAY" }),
    "/admin/map?date=2026-11-05&dir=RECTO-MALANDAY");
});
