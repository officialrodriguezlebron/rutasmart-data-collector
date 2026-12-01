// node --test   Public passenger map: freshness, escaping, simulated jeepney, resume polling.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { freshnessOf, ageMs, agoText, escapeHtml, hasPosition } from "../pages/publicStatus.js";
import { createDemoPath, validateLine, demoEnabled, DEMO_LABEL, DEMO_SPEED_MS } from "./demoJeep.js";
import { createVisibilityPoller } from "./visibilityPoller.js";
import { routeLine } from "../data/routeGeometry.js";
const CORRIDOR = routeLine("MALANDAY-RECTO");
const RETURN_CORRIDOR = routeLine("RECTO-MALANDAY");

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const code = (rel) => readFileSync(join(SRC, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// ── freshness ────────────────────────────────────────────────────────────────
test("freshness comes from the server age plus time elapsed on this device", () => {
  const received = 1_000_000;
  const j = { age_s: 30, last_updated: "2020-01-01T00:00:00Z" };       // timestamp ignored when age_s exists
  assert.equal(freshnessOf(j, received, received), "live");
  assert.equal(freshnessOf(j, received + 59_000, received), "live");     // 89 s
  assert.equal(freshnessOf(j, received + 61_000, received), "stale");    // 91 s
  assert.equal(freshnessOf(j, received + 571_000, received), "offline"); // 601 s
  assert.equal(ageMs(j, received + 5000, received), 35_000);
});

test("a wrong phone clock cannot make an old position look current", () => {
  const received = Date.parse("2026-12-01T04:00:00Z");
  const j = { age_s: 7200, last_updated: "2026-12-01T02:00:00Z" };     // server says 2 h old
  const phoneEightHoursBehind = received - 8 * 3600_000;
  assert.equal(freshnessOf(j, phoneEightHoursBehind, phoneEightHoursBehind), "offline");
});

test("older backends without age_s fall back to the timestamp; missing time is offline", () => {
  const now = Date.parse("2026-12-01T04:00:00Z");
  assert.equal(freshnessOf({ last_updated: "2026-12-01T03:59:30" }, now), "live");
  assert.equal(freshnessOf({ last_updated: "2026-12-01T03:55:00Z" }, now), "stale");
  assert.equal(freshnessOf({}, now), "offline");
  assert.equal(freshnessOf({ age_s: 100 }, now, now, { live_max_age_s: 120, stale_max_age_s: 300 }), "live");
  assert.equal(agoText(65_000), "1 minute ago");
  assert.equal(hasPosition({ last_lat: 0, last_lon: 0 }), false);
});

test("conductor-entered text is escaped before it goes into popup or pin HTML", () => {
  assert.equal(escapeHtml(`<img src=x onerror="alert(1)">&'`), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;");
  const map = code("pages/LiveRouteMap.jsx");
  assert.match(map, /escapeHtml\(j\.jeep_code \?\? "Jeepney"\)/);
  assert.match(map, /const label = escapeHtml\(/);
  // the two HTML builders never interpolate raw conductor text
  const html = map.slice(map.indexOf("function popupHtml"), map.indexOf("const DEMO_ICON"));
  assert.doesNotMatch(html, /\$\{j\.jeep_code/);
});

// ── simulated jeepney ───────────────────────────────────────────────────────
test("the demo follows the approved corridor, deterministically, in both directions", () => {
  const p = createDemoPath();
  assert.equal(p.ok, true);
  const t = Date.parse("2026-12-01T04:00:00Z");
  assert.deepEqual(p.at(t), p.at(t));                         // reload / second tab: same place
  const a = p.at(t), b = p.at(t + p.periodMs);                // loops (to float precision)
  assert.equal(a.direction, b.direction);
  assert.ok(Math.abs(a.latlng[0] - b.latlng[0]) < 1e-9 && Math.abs(a.latlng[1] - b.latlng[1]) < 1e-9);
  assert.deepEqual(p.at(0).latlng, CORRIDOR[0]);              // starts at Malanday
  const dirs = new Set();
  for (let k = 0; k < 40; k += 1) dirs.add(p.at(k * p.periodMs / 40).direction);
  assert.deepEqual([...dirs].sort(), ["MALANDAY-RECTO", "RECTO-MALANDAY"]);
  // every sampled position lies within the corridor's bounding box
  const pts = [...CORRIDOR, ...RETURN_CORRIDOR];
  const [minLat, maxLat] = [Math.min(...pts.map((q) => q[0])), Math.max(...pts.map((q) => q[0]))];
  for (let k = 0; k < 200; k += 1) {
    const { latlng } = p.at(k * p.periodMs / 200);
    assert.ok(latlng[0] >= minLat - 1e-9 && latlng[0] <= maxLat + 1e-9);
  }
  assert.ok(DEMO_SPEED_MS > 0 && p.periodMs > 10 * 60_000);    // a sensible pace, not a blur
});

test("an invalid route line gives a demo-unavailable state, never invented coordinates", () => {
  assert.equal(createDemoPath([], RETURN_CORRIDOR).ok, false);
  assert.match(createDemoPath([[14.6, 120.98], [Number.NaN, 120.9]], RETURN_CORRIDOR).reason, /non-numeric/);
  assert.match(createDemoPath([[0, 0], [0.1, 0.1]], RETURN_CORRIDOR).reason, /outside Metro Manila/);
  assert.match(createDemoPath(CORRIDOR, [[14.6, 120.98], [14.61, 120.98]]).reason, /shorter than 5 km/);
  assert.equal(validateLine(CORRIDOR).ok, true);
});

test("the demo can be switched off without touching real vehicles", () => {
  assert.equal(demoEnabled({ env: undefined, search: "", stored: null }), true);
  assert.equal(demoEnabled({ env: "off", search: "?demo=on", stored: "on" }), false);   // build switch wins
  assert.equal(demoEnabled({ env: undefined, search: "?demo=off", stored: "on" }), false);
  assert.equal(demoEnabled({ env: undefined, search: "", stored: "off" }), false);
  assert.equal(demoEnabled({ env: undefined, search: "?demo=on", stored: "off" }), true);
});

test("the demo is labelled, never counted, never framed and cleaned up", () => {
  assert.equal(DEMO_LABEL, "Simulated jeepney — demonstration only");
  const map = code("pages/LiveRouteMap.jsx");
  assert.match(map, /alt: DEMO_LABEL, title: DEMO_LABEL/);
  assert.match(map, /el\.setAttribute\("aria-label", DEMO_LABEL\)/);
  // fitBounds only ever sees real vehicles
  assert.match(map, /L\.latLngBounds\(plottable\.map/);
  // cleanup: interval cleared, visibility listener removed, marker removed
  assert.match(map, /return \(\) => \{\s*stop\(\);\s*document\.removeEventListener\("visibilitychange", onVis\);\s*map\.removeLayer\(marker\);/);
  assert.match(map, /if \(timer == null && !prefersReducedMotion\(\)\) timer = setInterval\(tick, DEMO_TICK_MS\)/);
  const page = code("pages/PublicDashboard.jsx");
  assert.match(page, /const jeepneys {2}= useMemo\(\(\) => all\.filter/);      // counts come from real data only
  assert.match(page, /const total {5}= jeepneys\.length;/);
  assert.match(page, /liveCount === 0 \? \{ key: "idle"/);                     // never "Live" because of the demo
  assert.match(page, /const current {3}= jeepneys\.filter\(j => j\._fresh === "live"\);/);   // seats only from current data
  assert.match(page, /const current {3}= jeepneys\.filter\(j => j\._fresh === "live"\);/);  // seats only from current data
});

test("not-reporting trips are listed but never drawn; stale ones are drawn as last seen", () => {
  const map = code("pages/LiveRouteMap.jsx");
  assert.match(map, /hasPosition\(j\) && \(j\._fresh === "live" \|\| j\._fresh === "stale"\)/);
  assert.match(map, /Last seen/);
  const page = code("pages/PublicDashboard.jsx");
  assert.match(page, /const offlineList = useMemo\(\(\) => all\.filter\(\(j\) => j\._fresh === "offline"\)/);
});

test("markers are keyed by trip: a completed trip's marker is removed, others move in place", () => {
  const map = code("pages/LiveRouteMap.jsx");
  assert.match(map, /markersRef\.current\.get\(j\.trip_id\)/);
  assert.match(map, /if \(!seen\.has\(id\)\) \{\s*map\.removeLayer\(m\);\s*markersRef\.current\.delete\(id\);/);
});

// ── resume polling (WebView / back-forward cache / reconnect) ───────────────
function fakeTarget() {
  const l = {};
  return {
    l,
    addEventListener: (t, f) => { (l[t] ||= new Set()).add(f); },
    removeEventListener: (t, f) => { l[t]?.delete(f); },
    fire: (t) => l[t]?.forEach((f) => f()),
  };
}

test("polling resumes at once on pageshow and online, and stops cleanly", () => {
  const doc = { ...fakeTarget(), visibilityState: "visible" };
  const win = fakeTarget();
  let polls = 0, timers = 0;
  const p = createVisibilityPoller({
    poll: () => { polls += 1; }, intervalMs: 5000, doc, win,
    setIntervalFn: () => ++timers, clearIntervalFn: () => {},
  });
  p.start();
  assert.equal(polls, 1);
  win.fire("pageshow"); win.fire("online");
  assert.equal(polls, 3);
  doc.visibilityState = "hidden";
  win.fire("online");
  assert.equal(polls, 3);                       // hidden: no request
  p.stop();
  assert.equal(win.l.pageshow.size + win.l.online.size + doc.l.visibilitychange.size, 0);
});

test("admin remove-access asks for the typed employee ID and sends the jeep code", () => {
  const src = code("pages/admin/AdminConductors.jsx");
  assert.match(src, /window\.prompt\(/);
  assert.match(src, /deactivateConductor\(c\.employee_id, typed\.trim\(\), c\.jeep_code\)/);
  assert.match(src, /const active = conductors\.filter\(\(c\) => c\.is_active !== false\)/);
});
