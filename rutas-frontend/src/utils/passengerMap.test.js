// node --test   Public passenger map: freshness, escaping, real vehicles only, resume polling.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { freshnessOf, ageMs, agoText, escapeHtml, hasPosition } from "../pages/passengerStatus.js";
import { createVisibilityPoller } from "./visibilityPoller.js";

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
  const map = code("pages/PassengerLiveMap.jsx");
  assert.match(map, /escapeHtml\(j\.jeep_code \?\? "Jeepney"\)/);
  assert.match(map, /const label = escapeHtml\(/);
  // the two HTML builders never interpolate raw conductor text
  const html = map.slice(map.indexOf("function popupHtml"), map.indexOf("export default function PassengerLiveMap"));
  assert.doesNotMatch(html, /\$\{j\.jeep_code/);
});

// ── real vehicles only (the demo jeepney was removed on 2026-12-02) ─────────
test("no simulated or demo jeepney anywhere in the frontend", () => {
  assert.equal(existsSync(join(SRC, "utils", "demoJeep.js")), false);
  const walk = (d) => readdirSync(d).flatMap((n) => {
    const f = join(d, n);
    return statSync(f).isDirectory() ? walk(f) : [f];
  });
  for (const f of walk(SRC)) {
    if (!/\.(js|jsx|css)$/.test(f) || f.endsWith(".test.js")) continue;
    assert.doesNotMatch(readFileSync(f, "utf8"), /demoJeep|DEMO_LABEL|lrm-demo|Simulated jeepney/, f);
  }
});

test("counts, the Live label and seats come from real, current data only", () => {
  const map = code("pages/PassengerLiveMap.jsx");
  assert.match(map, /L\.latLngBounds\(plottable\.map/);                   // framing sees vehicles only
  const page = code("pages/PassengerPage.jsx");
  assert.match(page, /const jeepneys {2}= useMemo\(\(\) => all\.filter/);
  assert.match(page, /const total {5}= jeepneys\.length;/);
  assert.match(page, /liveCount === 0 \? \{ key: "idle"/);
  assert.match(page, /const current {3}= jeepneys\.filter\(j => j\._fresh === "live"\);/);
});

test("the passenger page has a back button that never leaves a dead end", () => {
  const page = code("pages/PassengerPage.jsx");
  assert.match(page, /aria-label="Go back"/);
  assert.match(page, /location\.key !== "default" \? navigate\(-1\) : navigate\("\/"\)/);
});

test("not-reporting trips are listed but never drawn; stale ones are drawn as last seen", () => {
  const map = code("pages/PassengerLiveMap.jsx");
  assert.match(map, /hasPosition\(j\) && \(j\._fresh === "live" \|\| j\._fresh === "stale"\)/);
  assert.match(map, /Last seen/);
  const page = code("pages/PassengerPage.jsx");
  assert.match(page, /const offlineList = useMemo\(\(\) => all\.filter\(\(j\) => j\._fresh === "offline"\)/);
});

test("markers are keyed by trip: a completed trip's marker is removed, others move in place", () => {
  const map = code("pages/PassengerLiveMap.jsx");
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
