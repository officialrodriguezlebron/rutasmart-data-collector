// node --test   Stop-area list views: filter by verified/inferred, order by trips or load.
import test from "node:test";
import assert from "node:assert/strict";
import { viewStopAreas } from "./stopAreaView.js";

const f = (id, verified, trips, meanLoad) => ({ id, verified, trips, meanLoad });
const all = [f("a", true, 9, 40), f("b", false, 7, 95), f("c", true, 5, null), f("d", false, 5, 60)];

test("kind filters verified and inferred; all keeps the trip ranking", () => {
  assert.deepEqual(viewStopAreas(all).map((x) => x.id), ["a", "b", "c", "d"]);
  assert.deepEqual(viewStopAreas(all, { kind: "verified" }).map((x) => x.id), ["a", "c"]);
  assert.deepEqual(viewStopAreas(all, { kind: "inferred" }).map((x) => x.id), ["b", "d"]);
});

test("load order puts the fullest first and missing load last, without mutating the input", () => {
  assert.deepEqual(viewStopAreas(all, { sort: "load" }).map((x) => x.id), ["b", "d", "a", "c"]);
  assert.deepEqual(all.map((x) => x.id), ["a", "b", "c", "d"]);
  assert.deepEqual(viewStopAreas(null), []);
});
