// node --test   Historical occupancy display: bands, support, wording, denominators.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { occBand, occSentence, segmentPlace, segmentKm, fmtSeconds, OCC_BANDS, OCC_LOW, OCC_NONE } from "./occupancyView.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const seg = (o) => ({ index: 3, start_m: 750, end_m: 1000, from_name: "A", to_name: "B", support: "ok",
  at_capacity_pct: 42, trips_supported: 8, trips_mostly_at_capacity: 3, ...o });

test("unsupported segments are 'No observations' or 'Too few trips', never 0% full", () => {
  assert.equal(occBand(seg({ support: "none", at_capacity_pct: null })), OCC_NONE);
  assert.equal(occBand(seg({ support: "low", at_capacity_pct: 100 })), OCC_LOW);    // never shown as a red finding
  assert.equal(occBand(null), OCC_NONE);
  assert.match(occSentence(seg({ support: "none" })), /^No observations/);
  assert.match(occSentence(seg({ support: "low", trips_supported: 1 })), /Only 1 trip .* not ranked/);
});

test("bands are inclusive at their lower edge; weight rises with the band (readable without colour)", () => {
  assert.equal(occBand(seg({ at_capacity_pct: 50 })).key, "b50");
  assert.equal(occBand(seg({ at_capacity_pct: 49.9 })).key, "b25");
  assert.equal(occBand(seg({ at_capacity_pct: 10 })).key, "b10");
  assert.equal(occBand(seg({ at_capacity_pct: 0 })).key, "b0");
  const w = OCC_BANDS.map((b) => b.weight);
  assert.deepEqual(w, [...w].sort((a, b) => b - a));
  assert.ok(OCC_LOW.dash && OCC_NONE.dash);
});

test("the sentence carries its denominator and never claims 'full all the time' or demand", () => {
  const t = occSentence(seg({}));
  assert.equal(t, "At or above seated capacity during 42% of observed time, averaged over 8 trips; 3 of 8 were at or above their seats for most of their time here.");
  for (const f of ["utils/occupancyView.js", "pages/admin/OccupancyHeatmap.jsx"]) {
    const src = readFileSync(join(SRC, f), "utf8");
    assert.doesNotMatch(src, /full all the time|always full|passenger demand (is|was) (high|low)|boardings? (were|are) (high|counted)|standing passengers are/i, f);
  }
});

test("place, km and time formatting", () => {
  assert.equal(segmentPlace(seg({})), "A → B");
  assert.equal(segmentPlace(seg({ to_name: "A" })), "A");
  assert.equal(segmentKm(seg({})), "km 0.75–1.00");
  assert.equal(fmtSeconds(270), "4 min 30 s");
  assert.equal(fmtSeconds(45), "45 s");
  assert.equal(fmtSeconds(null), "—");
});

test("the occupancy view reads only aggregated segments, never raw readings, and is admin-only", () => {
  const view = readFileSync(join(SRC, "pages/admin/OccupancyHeatmap.jsx"), "utf8");
  assert.doesNotMatch(view, /getRawLogs|useTripReadings/);
  assert.match(readFileSync(join(SRC, "services/api.js"), "utf8"), /\/analytics\/occupancy-segments\?/);
  for (const f of ["pages/PassengerPage.jsx", "pages/PassengerStopMap.jsx", "pages/PassengerLiveMap.jsx"]) {
    assert.doesNotMatch(readFileSync(join(SRC, f), "utf8"), /occupancy-segments|OccupancyHeatmap/, f);
  }
});
