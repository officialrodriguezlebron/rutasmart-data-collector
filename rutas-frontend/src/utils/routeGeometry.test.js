// node --test   One approved route geometry: order, directions, bounds, demo alignment,
// public rendering, honest stop wording, and the publish flow's safeguards.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import doc, { ROUTE_GEOMETRY_FINGERPRINT } from "../data/routeGeometry.generated.js";
import {
  routeLine, ROUTE_LINES, ROUTE_BOUNDS, ROUTE_CENTER, GPS_ENVELOPE, ROUTE_GEOMETRY_VERSION, routeEnds,
} from "../data/routeGeometry.js";
import { haversineM, lineLengthM, nearestOnLine } from "./geo.js";
import { createDemoPath } from "./demoJeep.js";
import { terminalsFor, getTier, stopBasis, peakLabel, OBSERVED_NOTE } from "../pages/stopZoneLabels.js";
import { candidateStatus, snapshotFilename } from "./stopPublication.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(SRC, "..", "..");
const BACKEND_FILE = join(REPO, "rutasmart-backend", "app", "data", "routes", "MR-001.route.v1.geojson");
const code = (rel) => readFileSync(join(SRC, rel), "utf8");
const DIRS = ["MALANDAY-RECTO", "RECTO-MALANDAY"];

/** Python's json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False). */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

// ── the single source ───────────────────────────────────────────────────────
test("the generated module is the backend's GeoJSON, unchanged", () => {
  assert.equal(createHash("sha256").update(canonical(doc)).digest("hex"), ROUTE_GEOMETRY_FINGERPRINT);
  if (existsSync(BACKEND_FILE)) {
    assert.deepEqual(JSON.parse(readFileSync(BACKEND_FILE, "utf8")), doc);
  }
  assert.equal(ROUTE_GEOMETRY_VERSION, 1);
  assert.equal(doc.metadata.route_id, "MR-001");
});

test("GeoJSON [lon, lat] becomes [lat, lon] for every map", () => {
  for (const f of doc.features) {
    const line = routeLine(f.properties.direction);
    assert.equal(line.length, f.geometry.coordinates.length);
    f.geometry.coordinates.forEach(([lon, lat], i) => assert.deepEqual(line[i], [lat, lon]));
    for (const [lat, lon] of line) assert.ok(lat > 14.6 && lat < 14.73 && lon > 120.9 && lon < 121.0);
  }
});

test("both directions: right ends, plausible length, continuous, not one line reversed", () => {
  const out = routeLine("MALANDAY-RECTO");
  const back = routeLine("RECTO-MALANDAY");
  assert.deepEqual(Object.keys(ROUTE_LINES).sort(), DIRS);
  assert.ok(out[0][0] > 14.71 && out.at(-1)[0] < 14.61);      // Malanday (north) -> Recto (south)
  assert.ok(back[0][0] < 14.61 && back.at(-1)[0] > 14.71);
  for (const l of [out, back]) {
    assert.ok(lineLengthM(l) > 14000 && lineLengthM(l) < 16000);
    for (let i = 1; i < l.length; i += 1) assert.ok(haversineM(l[i - 1], l[i]) < 300);
  }
  assert.notDeepEqual(back, [...out].reverse());
  assert.ok(Math.max(...back.map((p) => nearestOnLine(p, out).distanceM)) > 200);
});

test("bounds, default centre and GPS envelope come from the line", () => {
  const [[a, b], [c, d]] = ROUTE_BOUNDS;
  const all = DIRS.flatMap(routeLine);
  assert.equal(a, Math.min(...all.map((p) => p[0])));
  assert.equal(d, Math.max(...all.map((p) => p[1])));
  assert.ok(ROUTE_CENTER[0] > a && ROUTE_CENTER[0] < c && ROUTE_CENTER[1] > b && ROUTE_CENTER[1] < d);
  assert.ok(GPS_ENVELOPE[0][0] < a && GPS_ENVELOPE[1][0] > c && GPS_ENVELOPE[0][1] < b && GPS_ENVELOPE[1][1] > d);
});

// ── demo alignment ──────────────────────────────────────────────────────────
test("the simulated jeepney stays on the drawn route line of its direction", () => {
  const p = createDemoPath();
  assert.equal(p.ok, true);
  for (let k = 0; k < 400; k += 1) {
    const { latlng, direction } = p.at((k * p.periodMs) / 400);
    assert.ok(nearestOnLine(latlng, routeLine(direction)).distanceM < 0.5, `step ${k}`);
  }
  assert.deepEqual(p.at(0).latlng, [...routeLine("MALANDAY-RECTO")[0]]);
});

// ── every public and admin map uses this geometry ───────────────────────────
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    return statSync(f).isDirectory() ? walk(f) : [f];
  });
}

test("no second route geometry in the frontend", () => {
  assert.equal(existsSync(join(SRC, "data", "corridor.js")), false);
  const pair = String.raw`\[\s*14\.\d{4,}\s*,\s*120\.\d{4,}\s*\]`;
  const longRun = new RegExp(`(?:${pair}\\s*,\\s*){20,}`);
  for (const f of walk(SRC)) {
    if (!/\.(js|jsx)$/.test(f) || f.endsWith(".test.js") || f.includes("__fixtures__") || f.endsWith("routeGeometry.generated.js")) continue;
    const t = readFileSync(f, "utf8");
    assert.doesNotMatch(t, /data\/corridor/, f);
    assert.doesNotMatch(t, longRun, f);
  }
  for (const rel of ["pages/LiveRouteMap.jsx", "pages/StopZoneMap.jsx", "pages/TripMap.jsx", "components/StopZonePublishPreview.jsx", "utils/demoJeep.js"]) {
    assert.match(code(rel), /data\/routeGeometry/, rel);
  }
  assert.match(code("pages/LiveRouteMap.jsx"), /routeLine\("MALANDAY-RECTO"\)/);
  assert.match(code("components/StopZonePublishPreview.jsx"), /<Polyline positions=\{routeLine\(direction\)\}/);
});

// ── honest public stop wording, verified vs inferred ────────────────────────
test("public stop-zone text describes observed vehicle stops, never crowding or demand", () => {
  const texts = [...[1, 5, 10].flatMap((r) => Object.values(getTier(r, 10)).filter((v) => typeof v === "string")),
    ...["Morning Peak", "Afternoon Peak", "Midday", "Off-Peak"].map(peakLabel)];
  for (const t of texts) assert.doesNotMatch(t, /crowd|demand|busy|busiest|has space|board/i, t);
  assert.match(OBSERVED_NOTE, /not counted boardings/);
  const page = code("pages/StopZoneMap.jsx");
  assert.doesNotMatch(page, /Board &amp; Alight|High demand|Crowded \(|Busiest on route/);
  assert.match(code("pages/PublicDashboard.jsx"), /Where jeepneys stop/);
});

test("each zone says whether it is a verified stop or inferred from GPS", () => {
  assert.deepEqual(stopBasis({ canonical_stop_match: { label_source: "VERIFIED_STOP", canonical_name: "Monumento" } }),
    { verified: true, text: "Verified stop: Monumento" });
  assert.match(stopBasis({ canonical_stop_match: { label_source: "NEAR_VERIFIED_STOP", canonical_name: "X", distance_m: 101.5 } }).text,
    /^Inferred from GPS · 102 m from verified stop X$/);
  assert.equal(stopBasis({ canonical_stop_match: { label_source: "ROAD" } }).verified, false);
  assert.equal(stopBasis({}).text, "Inferred from GPS · no verified stop nearby");
  assert.match(code("pages/StopZoneMap.jsx"), /dashArray: zone\.basis\.verified \? null : "3 3"/);
});

test("terminal labels sit on the line's own end points", () => {
  for (const d of DIRS) {
    const [[aLat, aLon], [bLat, bLon]] = terminalsFor(d);
    const { start, end } = routeEnds(d);
    assert.deepEqual([aLat, aLon], [...start]);
    assert.deepEqual([bLat, bLon], [...end]);
  }
  assert.deepEqual(terminalsFor("MALANDAY-RECTO").map((t) => t[2]), ["Malanday", "Recto LRT"]);
});

// ── the publish flow's safeguards ───────────────────────────────────────────
test("publish sends the reviewed fingerprint, saves a rollback file first, one direction at a time", () => {
  const api = code("services/api.js");
  assert.match(api, /publish-stops\?direction=.*\r?\n\s*\+ `&expected_fingerprint=/);
  assert.match(api, /stop-zones\/restore\?direction=/);
  const ui = code("components/StopZonePublishPreview.jsx");
  const body = ui.slice(ui.indexOf("const publish = useCallback"), ui.indexOf("const restoreFromFile"));
  assert.ok(body.indexOf("getStopZoneSnapshot") > 0 && body.indexOf("getStopZoneSnapshot") < body.indexOf("publishStopZones("));
  assert.match(body, /nothing was published/);
  assert.match(body, /publishStopZones\(routeId, dir, prev\.fingerprint\)/);
  assert.doesNotMatch(ui, /Publish Both|Promise\.all\(dirs\.map/);
  assert.match(ui, /disabled=\{busy \|\| cur\.loading \|\| !prev\?\.publishable \|\| !prev\?\.fingerprint\}/);
  assert.equal(candidateStatus({ blocking: ["x"], warnings: ["y"] }), "block");
  assert.equal(candidateStatus({ blocking: [], warnings: ["y"] }), "warn");
  assert.equal(candidateStatus({ blocking: [], warnings: [] }), "ok");
  assert.equal(snapshotFilename("MR-001", "RECTO-MALANDAY", { zones: [{ published_at: "2026-06-16T04:33:07.961690Z" }] }),
    "stop-zones-MR-001-RECTO-MALANDAY-published-2026-06-16-04-33-07.json");
});

test("the simulated jeepney never reaches the backend", () => {
  const demo = code("utils/demoJeep.js");
  assert.doesNotMatch(demo, /services\/api|fetch\(|axios|XMLHttpRequest/);
});
