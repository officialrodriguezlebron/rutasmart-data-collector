// node --test   Inspector scope, redirects, no-data rules, findings, exports, navigation.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as fsMod from "node:fs";
const require_fs = () => fsMod;
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseScope, scopeToParams, resolveScope, legacyRedirect, fmtPct, describeScope,
  attentionItems, stopAreaFindings, stopAreaSentence, summaryCsvRows, eligibleIdsFor,
  manilaTime, TIME_WINDOWS, scopedPath, defaultRange, addDays, MAX_DAYS, peakWindow, requestErrorText, stopAreaLabel, stretchPlaces, stretchFacts,
} from "./serviceScope.js";
import { capacityStatus } from "../components/admin/definitions.js";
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
    by_direction: { "MALANDAY-RECTO": { trips: 5 }, "RECTO-MALANDAY": { trips: 3 } },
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
  assert.match(items[0].title, /^Above seated capacity on average/);
  assert.doesNotMatch(JSON.stringify(items), /Crowded|counting error|standing/);
  assert.match(items[0].body, /112% of recorded seats/);
  assert.match(items[0].scope, /^4 of 5 eligible Malanday → Recto trips/);
  assert.match(items[0].scope, /not a franchise-wide rate/);
  assert.match(items[0].action, /^Consider/);
  assert.ok(!items.some((i) => /Midday/.test(i.title)));
  assert.ok(items.some((i) => /Low recorded occupancy: Morning Peak/.test(i.title)));
  assert.ok(items.some((i) => /weak GPS/.test(i.title)));
  assert.ok(!items.some((i) => /Off-Peak/.test(i.title)));
});

test("crowding items say where on the route, place to place, once stretches are known", () => {
  const s = {
    totals: { trips: 6 },
    by_direction: { "RECTO-MALANDAY": { trips: 6 } },
    windows: [win("RECTO-MALANDAY", "Afternoon Peak", { trips: 5, readings: 900, mean_load_factor_pct: 118, above_capacity_pct: 70 })],
    trips: [],
  };
  const st = (o) => ({ window: "Afternoon Peak", start_m: 0, end_m: 600, length_m: 600, mean_load_factor_pct: 121.4,
    trips: 5, from_name: "Recto LRT", to_name: "Near Blumentritt", ...o });
  const loading = attentionItems(s);                               // stretches not known yet
  assert.equal(loading[0].where, null);
  assert.equal(loading[0].title, "Above seated capacity on average: Afternoon Peak, Recto → Malanday");
  const known = attentionItems(s, { "RECTO-MALANDAY": [
    st({}), st({ start_m: 2000, end_m: 3400, length_m: 1400, from_name: "Monumento", to_name: "Malanday" }),
    st({ window: "Midday", from_name: "X", to_name: "Y" }),
  ] });
  assert.equal(known[0].title, "Above seated capacity on average: Afternoon Peak, Recto → Malanday: Monumento → Malanday");
  assert.deepEqual(known[0].where.map(stretchPlaces), ["Monumento → Malanday", "Recto LRT → Near Blumentritt"]);
  assert.equal(stretchFacts(known[0].where[0]), "1.4 km · mean 121% of seats · 5 trips");
  assert.equal(stretchFacts(known[0].where[1]), "600 m · mean 121% of seats · 5 trips");
  assert.deepEqual(attentionItems(s, { "RECTO-MALANDAY": [] })[0].where, []);   // known: spread out, no stretch
});

// ── stop areas ───────────────────────────────────────────────────────────────
const cl = (id, o) => ({ cluster_id: id, gps_readings: 100, mean_load_factor_pct: 50, cluster_type: "TRUE_STOP", ...o });
const named = () => ({ text: "Monumento", tone: "named" });
const road = () => ({ text: "Along Rizal Avenue", tone: "road" });

test("stop areas rank by distinct trips, never by GPS points", () => {
  const f = stopAreaFindings([
    cl(1, { gps_readings: 5000, trip_count: 1, visit_count: 1 }),   // one long dwell
    cl(2, { gps_readings: 80, trip_count: 6, visit_count: 6, trips_by_window: { Midday: 4, "Morning Peak": 2 } }),
    cl(3, { cluster_type: "MOVING", trip_count: 9 }),               // traffic, dropped
  ], { directionTrips: 8, labelOf: (c) => (c.cluster_id === 2 ? named() : road()) });
  assert.deepEqual(f.map((x) => x.cluster.cluster_id), [2, 1]);
  assert.equal(f[0].share, 75);
  assert.deepEqual(f[0].topWindow, { name: "Midday", trips: 4 });
  assert.equal(stopAreaSentence(f[0], 8), "Vehicles stopped near Monumento on 6 of 8 trips; 4 of those trips stopped there in the Midday (09:00–15:59) window.");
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


// ── 92-day bound everywhere ─────────────────────────────────────────────────
test("ranges longer than 92 days are clamped to the most recent 92 (URL, redirects)", () => {
  const s = parseScope(P("from=2026-01-01&to=2026-12-31"));
  assert.deepEqual([s.dateFrom, s.dateTo, s.clamped], ["2026-10-01", "2026-12-31", true]);
  assert.equal(addDays("2026-10-01", 91), "2026-12-31");
  const ok = parseScope(P("from=2026-01-01&to=2026-04-02"));                      // exactly 92 days
  assert.deepEqual([ok.dateFrom, ok.dateTo, ok.clamped], ["2026-01-01", "2026-04-02", undefined]);
  assert.equal(parseScope(P("date=2026-02-30")).dateFrom, null);                   // impossible date
  const via = parseScope(new URLSearchParams(legacyRedirect("/admin/demand", "?from=2025-01-01&to=2026-12-31").split("?")[1]));
  assert.equal(via.dateFrom, "2026-10-01");
});

test("default windows end on the latest service day and never exceed 92 days", () => {
  assert.deepEqual(defaultRange("2026-11-05"), { dateFrom: "2026-11-05", dateTo: "2026-11-05" });
  assert.deepEqual(defaultRange("2026-11-05", 92), { dateFrom: "2026-08-06", dateTo: "2026-11-05" });
  assert.deepEqual(defaultRange("2026-11-05", 500), defaultRange("2026-11-05", MAX_DAYS));
  assert.deepEqual(resolveScope(parseScope(P("")), [{ date: "2026-11-05" }], 92).dateFrom, "2026-08-06");
});

test("the filter bar has no unbounded 'All days' mode and clamps typed ranges", () => {
  const bar = code("components/admin/ScopeBar.jsx");
  assert.doesNotMatch(bar, /All days|allowAllDays/);
  assert.match(bar, /daysBetween\(v, to\) > MAX_DAYS/);
  assert.match(bar, /daysBetween\(from, v\) > MAX_DAYS/);
  const hook = code("components/admin/useServiceScope.js");
  assert.match(hook, /const ready = Boolean\(scope\.dateFrom && scope\.dateTo\);/);   // never an open-ended request
});

test("a missing load factor reads 'No observations', never a colour band or 0%", () => {
  assert.equal(capacityStatus(null).label, "No observations");
  assert.equal(capacityStatus(100).label, "Approaching capacity");
  assert.equal(capacityStatus(100.01).label, "Above seated capacity");
});

// ── one scope for stop areas ────────────────────────────────────────────────
test("stop-area pages use every eligible trip, with that run's own denominator", () => {
  for (const f of ["pages/admin/AdminMap.jsx", "pages/admin/AdminStopZones.jsx", "pages/admin/AdminOverview.jsx"]) {
    const src = code(f);
    assert.match(src, /useStopAreas\(scope, direction, token\)/, f);
    assert.match(src, /coverage\?\.eligible_trips/, f);
    assert.doesNotMatch(src, /most recent 50|MERGED_TRIP_LIMIT|fetchMergedCorridor/, f);
  }
});

// ── dead code stays gone ────────────────────────────────────────────────────
test("no current source imports a removed page or shows an obsolete admin label", () => {
  const { readdirSync, statSync } = require_fs();
  const files = [];
  (function walk(d) { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : /\.(jsx?|css)$/.test(f) && !f.endsWith(".test.js") && files.push(p); } })(SRC);
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /AnalyticsEngine|AdminResearch|AdminPipeline|AdminSensitivity|AdminEvaluate|AdminOverlap|AdminCorridors|StopZoneManagement|useCorridorAnalytics|corridorSelection/, f);
    assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""), />\s*(Analytics Engine|Research tools|Research Tools|Stop Cluster Analysis|Time Period Analysis)\s*</, f);
  }
});

test("busiest window prefers windows with 3+ trips over one busy trip", () => {
  const s = { windows: [
    win("RECTO-MALANDAY", "Off-Peak", { trips: 1, readings: 500, mean_load_factor_pct: 95 }),
    win("RECTO-MALANDAY", "Midday", { trips: 4, readings: 3000, mean_load_factor_pct: 60 }),
    win("RECTO-MALANDAY", "Morning Peak", { trips: 3, readings: 2000, mean_load_factor_pct: 70 }),
  ] };
  assert.equal(peakWindow(s, "RECTO-MALANDAY").window, "Morning Peak");
  const thin = { windows: [win("MALANDAY-RECTO", "Off-Peak", { trips: 1, readings: 50, mean_load_factor_pct: 40 })] };
  assert.equal(peakWindow(thin, "MALANDAY-RECTO").window, "Off-Peak");          // fallback, labelled "few trips"
  assert.equal(peakWindow({ windows: [win("MALANDAY-RECTO", "Midday", {})] }, "MALANDAY-RECTO"), null);
});

// ── stop-area refusal / failure is never shown as "no stop areas" ────────────
test("a 413 refusal is described with its counts, never as an empty result", () => {
  const e = { response: { status: 413, data: { detail: { message: "x", eligible_trips: 212, max_trips: 150 } } } };
  const t = requestErrorText(e, "stop areas");
  assert.match(t, /212 eligible trips/);
  assert.match(t, /at most 150/);
  assert.match(t, /Nothing was sampled/);
  assert.doesNotMatch(t, /No (repeated )?stop areas/i);
  assert.match(requestErrorText({ response: { status: 400, data: { detail: "At most 92 service days per request." } } }), /92/);
});

test("pages show a stop-area error in place of the list, findings and CSV", () => {
  const map = code("pages/admin/AdminMap.jsx");
  // the error branch comes before any empty-state text
  for (const empty of ["No repeated stop areas were found for these trips."]) {
    const firstError = map.indexOf("{a.error ? (");
    assert.ok(firstError > 0 && firstError < map.indexOf(empty), "list: error before empty text");
  }
  assert.equal((map.match(/\{a\.error \? \(/g) || []).length, 2);        // list and findings
  assert.match(map, /disabled=\{!a\.data\}/);                              // no CSV without stop areas
  assert.match(map, /The Time windows tab is unaffected/);
  const zones = code("pages/admin/AdminStopZones.jsx");
  assert.match(zones, /\{a\.error && <ErrorState title="Stop areas unavailable"/);
  assert.match(zones, /\{a\.data && \(/);                                  // tables only with data
  const ov = code("pages/admin/AdminOverview.jsx");
  assert.match(ov, /!s\.loading && !s\.error && findings\.length === 0/);
});

test("Refresh bypasses the client copy of stop areas", () => {
  const hook = code("components/admin/useServiceScope.js");
  assert.match(hook, /const force = seenToken\.current !== token;/);
  assert.match(code("services/api.js"), /getStopAreas = \(scope, \{ force = false \} = \{\}\)/);
});

test("CSV formula guard also covers a leading tab or carriage return", () => {
  assert.equal(csvCell("\t=1+1"), "'\t=1+1");
  assert.equal(csvCell("\rcmd"), "\"'\rcmd\"");
  assert.equal(csvCell("+63 912"), "'+63 912");
  assert.equal(csvCell("-12.5"), "-12.5");
});

test("inspector pages never name a stop area a 'demand hotspot' or the heat 'demand'", async () => {
  const { hotspotLabel } = await import("./adminFormatters.js");
  const { HEAT_LEGEND, markerKind } = await import("./mapPresentation.js");
  const generic = stopAreaLabel(hotspotLabel({ band: "UNNAMED", label_source: "GENERIC", display_name: "Demand hotspot at 14.6196, 120.9820" }, {}));
  assert.equal(generic.text, "Unnamed stop area at 14.6196, 120.9820");
  assert.equal(stopAreaLabel(hotspotLabel(null, { cluster_id: 3 })).text, "Unnamed stop area 3");
  const named = hotspotLabel({ band: "NAMED", canonical_name: "Monumento", display_name: "Monumento", distance_m: 12 }, {});
  assert.equal(stopAreaLabel(named), named);                                       // verified names untouched
  assert.doesNotMatch(HEAT_LEGEND.title, /demand/i);
  assert.doesNotMatch(markerKind({ source: "GENERIC" }).type + markerKind({ source: "ROAD" }).type, /demand|hotspot/i);
  for (const f of ["pages/admin/AdminMap.jsx", "pages/admin/AdminStopZones.jsx", "pages/admin/AdminOverview.jsx"]) {
    assert.match(code(f), /stopAreaLabel\(hotspotLabel\(c\.canonical_stop_match, c\)\)/, f);
  }
});

test("frontend CSV guard matches the backend rule (leading spaces / apostrophes before a formula)", () => {
  for (const v of ["  =1+1", " \t@x", "'=already", "''+x"]) assert.equal(csvCell(v), v.includes(",") || /["\r\n]/.test(v) ? csvCell(v) : `'${v}`, v);
  for (const v of ["a=b", "x-1", "O'Neil", "'quoted", "  -5"]) assert.equal(csvCell(v), v, v);
});

// ── lint fixes keep behaviour: no setState inside effect bodies ──────────────
test("public stop map: a direction change shows loading and no stale stops until its own stops arrive", () => {
  const src = code("pages/StopZoneMap.jsx");
  assert.match(src, /const key = `\$\{routeId\}\|\$\{direction\}`;/);
  assert.match(src, /const loading = result\.key !== key;/);
  assert.match(src, /const zones {3}= loading \? \[\] : result\.zones;/);
  assert.match(src, /\.catch\(\(\) => \{ if \(!dead\) setResult\(\{ key, zones: \[\], meta: null \}\); \}\)/);   // error: empty, not stuck loading
  assert.doesNotMatch(src, /setLoading\(|setZones\(/);
});

test("backend health starts 'down' when no API URL is configured", () => {
  const src = code("hooks/useBackendHealth.js");
  assert.match(src, /useState\(API \? "checking" : "down"\)/);
  assert.match(src, /if \(!API\) return undefined;/);
});
