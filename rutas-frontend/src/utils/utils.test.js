// node --test   Pure helpers used by the P0 performance changes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLatestGate, isAbortError } from "./latestRequest.js";
import { createVisibilityPoller } from "./visibilityPoller.js";
import { filterLogsByQuality } from "./logQuality.js";
import { createSharedRequest } from "./sharedRequest.js";
import { createSeqCounter } from "./seqCounter.js";

const defer = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };

// ── stale responses ──────────────────────────────────────────────────────────

test("a slower earlier request cannot overwrite a newer one", async () => {
  const gate = createLatestGate();
  let screen = null;
  const A = defer(), B = defer();
  const run = async (req, value) => {
    const { isCurrent } = gate.begin();
    const res = await req.p;
    if (isCurrent()) screen = res ?? value;
  };
  const ra = run(A, "A");          // user picks trip A
  const rb = run(B, "B");          // then trip B
  B.resolve("B");                  // B finishes first
  await rb;
  A.resolve("A");                  // A finishes afterwards
  await ra;
  assert.equal(screen, "B");
});

test("starting a new request aborts the previous one", () => {
  const gate = createLatestGate();
  const first = gate.begin();
  gate.begin();
  assert.equal(first.signal.aborted, true);
  assert.equal(first.isCurrent(), false);
});

test("cancel() invalidates the request in flight (unmount)", () => {
  const gate = createLatestGate();
  const r = gate.begin();
  gate.cancel();
  assert.equal(r.isCurrent(), false);
  assert.equal(r.signal.aborted, true);
});

test("abort errors are recognised for axios and fetch", () => {
  assert.equal(isAbortError({ name: "CanceledError" }), true);
  assert.equal(isAbortError({ name: "AbortError" }), true);
  assert.equal(isAbortError({ code: "ERR_CANCELED" }), true);
  assert.equal(isAbortError(new Error("boom")), false);
});

// ── hidden-tab polling ───────────────────────────────────────────────────────

function fakeDoc(state = "visible") {
  const listeners = new Set();
  return {
    visibilityState: state,
    addEventListener: (_, fn) => listeners.add(fn),
    removeEventListener: (_, fn) => listeners.delete(fn),
    set(s) { this.visibilityState = s; listeners.forEach((fn) => fn()); },
  };
}
function fakeTimers() {
  const timers = new Map(); let id = 0;
  return {
    setIntervalFn: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
    clearIntervalFn: (i) => timers.delete(i),
    tick() { [...timers.values()].forEach((t) => t.fn()); },
    count: () => timers.size,
  };
}

test("hidden tab stops polling; visible again polls at once and resumes", () => {
  const doc = fakeDoc(), t = fakeTimers();
  let polls = 0;
  const p = createVisibilityPoller({ poll: () => polls++, intervalMs: 5000, doc, ...t });
  p.start();
  assert.equal(polls, 1);
  t.tick(); t.tick();
  assert.equal(polls, 3);
  doc.set("hidden");
  assert.equal(t.count(), 0);
  for (let i = 0; i < 10; i++) t.tick();
  assert.equal(polls, 3);                       // no requests while hidden
  doc.set("visible");
  assert.equal(polls, 4);                       // immediate refresh
  assert.equal(t.count(), 1);
  p.stop();
  assert.equal(t.count(), 0);
});

test("a page opened in the background does not poll until shown", () => {
  const doc = fakeDoc("hidden"), t = fakeTimers();
  let polls = 0;
  createVisibilityPoller({ poll: () => polls++, intervalMs: 5000, doc, ...t }).start();
  assert.equal(polls, 0);
  doc.set("visible");
  assert.equal(polls, 1);
});

// ── TripMap quality filter: equals the endpoint's own filtering ──────────────

test("browser quality filter reproduces the server responses exactly", () => {
  const fixture = JSON.parse(readFileSync(new URL("./__fixtures__/raw_logs_by_quality.json", import.meta.url)));
  assert.deepEqual(filterLogsByQuality(fixture.all, "all"), fixture.all);
  assert.deepEqual(filterLogsByQuality(fixture.all, "good"), fixture.good);
  assert.deepEqual(filterLogsByQuality(fixture.all, "poor"), fixture.poor);
  assert.ok(fixture.good.length > 0 && fixture.poor.length > 0);
});

// ── shared admin trip list ───────────────────────────────────────────────────

test("simultaneous callers share one request; TTL reuse; force and invalidate", async () => {
  let t = 0, calls = 0;
  const d = defer();
  const shared = createSharedRequest(() => { calls++; return d.p; }, { ttlMs: 30000, now: () => t });
  const a = shared.get(), b = shared.get();      // Trips page + its corridor hook
  d.resolve(["trip"]);
  assert.deepEqual(await a, ["trip"]);
  assert.deepEqual(await b, ["trip"]);
  assert.equal(calls, 1);
  t += 29999;
  await shared.get();
  assert.equal(calls, 1);
  t += 2;
  await shared.get();
  assert.equal(calls, 2);
  await shared.get({ force: true });
  assert.equal(calls, 3);
  shared.invalidate();
  await shared.get();
  assert.equal(calls, 4);
});

test("a failed shared request is not cached", async () => {
  let calls = 0;
  const shared = createSharedRequest(() => { calls++; return Promise.reject(new Error("down")); }, { ttlMs: 30000 });
  await assert.rejects(shared.get());
  await assert.rejects(shared.get());
  assert.equal(calls, 2);
});

// ── persisted client_seq ─────────────────────────────────────────────────────

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
}

test("client_seq continues after a reload instead of restarting at 1", () => {
  const storage = memoryStorage();
  const before = createSeqCounter("T1", storage);
  [1, 2, 3].forEach((n) => assert.equal(before.next(), n));
  const afterReload = createSeqCounter("T1", storage);
  assert.equal(afterReload.next(), 4);
});

test("client_seq moves past anything still queued", () => {
  const c = createSeqCounter("T1", memoryStorage(), [{ client_seq: 41 }, { client_seq: 7 }, {}]);
  assert.equal(c.next(), 42);
});

test("client_seq counters are per trip", () => {
  const storage = memoryStorage();
  createSeqCounter("T1", storage).next();
  assert.equal(createSeqCounter("T2", storage).next(), 1);
});
