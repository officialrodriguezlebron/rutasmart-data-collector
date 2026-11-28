// node --test   P1: keyed request cache, GET retry policy, timeouts.
import test from "node:test";
import assert from "node:assert/strict";
import { createApiCache } from "./apiCache.js";
import {
  HEAVY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, MAX_ATTEMPTS, MAX_RETRY_WAIT_MS,
  retryDelayMs, retryAfterMs, timeoutFor, timeoutMessage,
} from "./httpRetry.js";

const defer = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; };

// ── apiCache ─────────────────────────────────────────────────────────────────

test("keys are independent; same key shares one request and reuses it", async () => {
  let t = 0; const calls = [];
  const cache = createApiCache({ now: () => t });
  const f = (k) => () => { calls.push(k); return Promise.resolve(k); };
  const [a, b] = await Promise.all([cache.get("recs:A", f("A")), cache.get("recs:A", f("A"))]);
  await cache.get("recs:B", f("B"));
  assert.deepEqual([a, b], ["A", "A"]);
  assert.deepEqual(calls, ["A", "B"]);
  t += 29999; await cache.get("recs:A", f("A"), { ttlMs: 30000 });
  assert.deepEqual(calls, ["A", "B"]);
  t += 2; await cache.get("recs:A", f("A"), { ttlMs: 30000 });
  assert.deepEqual(calls, ["A", "B", "A"]);
});

test("invalidate(prefix) drops only matching keys", async () => {
  let n = 0;
  const cache = createApiCache();
  const f = () => Promise.resolve(++n);
  await cache.get("recs:A", f); await cache.get("published:A", f); await cache.get("aggregate", f);
  cache.invalidate("recs:");
  assert.equal(cache.has("recs:A"), false);
  assert.equal(cache.has("published:A"), true);
  assert.equal(cache.has("aggregate"), true);
  cache.invalidate();
  assert.equal(cache.size(), 0);
});

test("a response that arrives after invalidate() is not stored", async () => {
  const cache = createApiCache();
  const d = defer();
  const p = cache.get("recs:A", () => d.p);
  cache.invalidate("recs:");          // e.g. publish finished meanwhile
  d.resolve("stale");
  assert.equal(await p, "stale");     // the caller that asked still gets it
  assert.equal(cache.has("recs:A"), false);
});

test("failures are not cached", async () => {
  let calls = 0;
  const cache = createApiCache();
  const f = () => { calls++; return Promise.reject(new Error("down")); };
  await assert.rejects(cache.get("k", f));
  await assert.rejects(cache.get("k", f));
  assert.equal(calls, 2);
});

test("force bypasses a fresh value; the key count is bounded", async () => {
  let n = 0;
  const cache = createApiCache({ maxKeys: 3 });
  await cache.get("a", () => Promise.resolve(++n));
  assert.equal(await cache.get("a", () => Promise.resolve(++n), { force: true }), 2);
  for (const k of ["b", "c", "d"]) await cache.get(k, () => Promise.resolve(k));
  assert.equal(cache.size(), 3);
  assert.equal(cache.has("a"), false);          // oldest dropped
});

// ── retry policy ─────────────────────────────────────────────────────────────

const err = (status, { method = "get", headers = {}, code, url = "/admin/trips" } = {}) => ({
  config: { method, url },
  code,
  response: status == null ? undefined : { status, headers },
});
const fixed = { random: () => 0.5, now: 0 };

test("GET is retried on 408/429/502/503/504 and network errors", () => {
  for (const s of [408, 429, 502, 503, 504]) assert.notEqual(retryDelayMs(err(s), 0, fixed), null, `status ${s}`);
  assert.notEqual(retryDelayMs(err(null), 0, fixed), null);
});

test("never retried: POST, other 4xx, 500, timeouts, cancels, opt-out", () => {
  assert.equal(retryDelayMs(err(503, { method: "post" }), 0, fixed), null);
  for (const s of [400, 401, 403, 404, 409, 422, 500]) assert.equal(retryDelayMs(err(s), 0, fixed), null, `status ${s}`);
  assert.equal(retryDelayMs(err(null, { code: "ECONNABORTED" }), 0, fixed), null);
  assert.equal(retryDelayMs(err(null, { code: "ERR_CANCELED" }), 0, fixed), null);
  const e = err(503); e.config.retry = false;
  assert.equal(retryDelayMs(e, 0, fixed), null);
});

test("at most MAX_ATTEMPTS attempts in total", () => {
  assert.equal(MAX_ATTEMPTS, 3);
  assert.notEqual(retryDelayMs(err(503), 0, fixed), null);
  assert.notEqual(retryDelayMs(err(503), 1, fixed), null);
  assert.equal(retryDelayMs(err(503), 2, fixed), null);
});

test("Retry-After is honoured, and a long one means fail now", () => {
  assert.equal(retryDelayMs(err(429, { headers: { "retry-after": "3" } }), 0, fixed), 3000);
  assert.equal(retryDelayMs(err(503, { headers: { "retry-after": String(MAX_RETRY_WAIT_MS / 1000 + 1) } }), 0, fixed), null);
  assert.equal(retryAfterMs("Thu, 01 Jan 1970 00:00:05 GMT", 0), 5000);
});

test("backoff grows with jitter and is capped", () => {
  const lo = (a) => retryDelayMs(err(502), a, { random: () => 0, now: 0 });
  const hi = (a) => retryDelayMs(err(502), a, { random: () => 0.999, now: 0 });
  assert.equal(lo(0), 250);  assert.ok(hi(0) <= 500);
  assert.equal(lo(1), 500);  assert.ok(hi(1) <= 1000);
});

// ── timeouts ─────────────────────────────────────────────────────────────────

test("heavy endpoints get the long timeout, everything else the default", () => {
  for (const u of ["/analytics/merged/run-all?x", "/analytics/T1/sensitivity", "/stop-zones/recommendations?r",
                   "/admin/route/MR-001/preview-stops?d", "/admin/route/MR-001/publish-stops?d",
                   "/admin/aggregate", "/admin/action-items", "/admin/import"]) {
    assert.equal(timeoutFor(u), HEAVY_TIMEOUT_MS, u);
  }
  for (const u of ["/admin/trips", "/log/", "/log/batch", "/auth/login/admin", "/admin/route/MR-001/published-stops"]) {
    assert.equal(timeoutFor(u), DEFAULT_TIMEOUT_MS, u);
  }
  assert.match(timeoutMessage({ config: { timeout: 120000 } }), /120 s/);
});
