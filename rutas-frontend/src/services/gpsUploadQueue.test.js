// node --test   (no dependencies; fake clock, fake transport)
import test from "node:test";
import assert from "node:assert/strict";
import {
  createGpsUploader, parseRetryAfter, backoffMs, classifyFailure, itemKey,
  BATCH_SIZE, MIN_BATCH_INTERVAL_MS, DEFAULT_RETRY_AFTER_MS,
} from "./gpsUploadQueue.js";

const point = (seq, over = {}) => ({
  trip_id: "T1", device_id: "RS-TEST0001", latitude: 14.7 + seq * 1e-4, longitude: 120.96,
  accuracy: 8, occupancy_count: seq % 30, gps_timestamp: 1_793_811_439_000 + seq * 3000,
  client_seq: seq, client_online_event_at: null, ...over,
});
const httpError = (status, headers = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, headers } });

function harness({ online = true, batch, single } = {}) {
  const env = { t: 1_000_000, queue: [], failed: [], batchCalls: [], singleCalls: [], online, stamp: null };
  const allOk = (items) => ({ results: items.map((_, index) => ({ index, status: "accepted" })) });
  const up = createGpsUploader({
    readQueue: () => env.queue.slice(),
    writeQueue: (q) => { env.queue = q.slice(); },
    readFailed: () => env.failed.slice(),
    writeFailed: (f) => { env.failed = f.slice(); },
    sendBatch: async (items) => { env.batchCalls.push(items); return (batch || allOk)(items, env); },
    sendSingle: async (item) => { env.singleCalls.push(item); if (single) return single(item, env); },
    isOnline: () => env.online,
    now: () => env.t,
    random: () => 0.5,
    takeOnlineStamp: () => { const s = env.stamp; env.stamp = null; return s; },
  });
  env.advance = (ms) => { env.t += ms; };
  return { up, env };
}

// ── successful batches and request count ─────────────────────────────────────

test("a 200-point backlog is uploaded in 2 requests, not 200", async () => {
  const { up, env } = harness();
  env.queue = Array.from({ length: 200 }, (_, i) => point(i + 1));
  const r1 = await up.flush();
  assert.equal(r1.sent, BATCH_SIZE);
  assert.equal(env.queue.length, 100);
  env.advance(MIN_BATCH_INTERVAL_MS);
  const r2 = await up.flush();
  assert.equal(r2.sent, 100);
  assert.equal(env.queue.length, 0);
  assert.equal(env.batchCalls.length, 2);
  assert.equal(env.singleCalls.length, 0);
});

test("batches are paced: a second flush inside the interval sends nothing", async () => {
  const { up, env } = harness();
  env.queue = Array.from({ length: 150 }, (_, i) => point(i + 1));
  await up.flush();
  const r = await up.flush();
  assert.equal(r.skipped, "interval");
  assert.equal(env.batchCalls.length, 1);
});

test("only confirmed records are removed; points queued meanwhile survive", async () => {
  const { up, env } = harness({
    batch: (items, e) => {
      e.queue.push(point(999));                       // live tick queued during the request
      return { results: items.map((_, index) => ({ index, status: index === 1 ? "retryable" : "accepted" })) };
    },
  });
  env.queue = [point(1), point(2), point(3)];
  await up.flush();
  assert.deepEqual(env.queue.map((p) => p.client_seq), [2, 999]);
});

test("duplicate counts as delivered", async () => {
  const { up, env } = harness({
    batch: (items) => ({ results: items.map((_, index) => ({ index, status: "duplicate" })) }),
  });
  env.queue = [point(1), point(2)];
  await up.flush();
  assert.equal(env.queue.length, 0);
  assert.equal(env.failed.length, 0);
});

// ── 429 and Retry-After ──────────────────────────────────────────────────────

test("429 pauses the queue for Retry-After and sends nothing meanwhile", async () => {
  let refuse = true;
  const { up, env } = harness({
    batch: (items) => {
      if (refuse) throw httpError(429, { "retry-after": "30" });
      return { results: items.map((_, index) => ({ index, status: "accepted" })) };
    },
  });
  env.queue = [point(1)];
  await up.flush();
  assert.equal(up.pauseReason(), "rate_limited");
  assert.equal(up.pausedForMs(), 30_000);
  for (let s = 0; s < 29; s++) {                       // 3 s live ticks for 29 s
    env.advance(1000);
    const r = await up.flush();
    if (r.skipped !== "paused") assert.fail(`sent while rate limited at +${s + 1}s`);
  }
  assert.equal(env.batchCalls.length, 1);
  refuse = false;
  env.advance(1000);
  const r = await up.flush();
  assert.equal(r.sent, 1);
  assert.equal(env.batchCalls.length, 2);
});

test("429 without Retry-After waits the default 60 s", async () => {
  const { up, env } = harness({ batch: () => { throw httpError(429); } });
  env.queue = [point(1)];
  await up.flush();
  assert.equal(up.pausedForMs(), DEFAULT_RETRY_AFTER_MS);
});

test("live-tick 429 pauses the queue too", () => {
  const { up } = harness();
  up.noteFailure(httpError(429, { "retry-after": "12" }));
  assert.equal(up.isPaused(), true);
  assert.equal(up.pausedForMs(), 12_000);
});

test("success does not cut a server rate-limit pause short", () => {
  const { up } = harness();
  up.noteFailure(httpError(429, { "retry-after": "20" }));
  up.noteSuccess();
  assert.equal(up.pausedForMs(), 20_000);
});

test("Retry-After parsing", () => {
  const now = Date.parse("2026-11-28T00:00:00Z");
  assert.equal(parseRetryAfter("7", now), 7000);
  assert.equal(parseRetryAfter("Sat, 28 Nov 2026 00:00:45 GMT", now), 45_000);
  assert.equal(parseRetryAfter("garbage", now), DEFAULT_RETRY_AFTER_MS);
  assert.equal(parseRetryAfter(undefined, now), DEFAULT_RETRY_AFTER_MS);
  assert.equal(parseRetryAfter("0", now), 1000);              // never zero
  assert.equal(parseRetryAfter("99999", now), 600_000);       // capped at 10 min
  assert.equal(classifyFailure(httpError(429, { get: () => "5" }), now).kind, "rate_limited");
});

// ── 5xx / network: exponential backoff ───────────────────────────────────────

test("backoff doubles with jitter and is capped", () => {
  assert.equal(backoffMs(0, () => 0), 1000);
  assert.equal(backoffMs(0, () => 1), 2000);
  assert.equal(backoffMs(1, () => 0), 2000);
  assert.equal(backoffMs(3, () => 1), 16_000);
  assert.equal(backoffMs(20, () => 1), 60_000);
  assert.equal(backoffMs(20, () => 0), 30_000);
});

test("repeated 503s back off exponentially and then recover", async () => {
  let fails = 3;
  const { up, env } = harness({
    batch: (items) => {
      if (fails-- > 0) throw httpError(503);
      return { results: items.map((_, index) => ({ index, status: "accepted" })) };
    },
  });
  env.queue = [point(1)];
  const waits = [];
  for (let i = 0; i < 3; i++) {
    await up.flush();
    waits.push(up.pausedForMs());
    env.advance(up.pausedForMs());
  }
  assert.deepEqual(waits, [1500, 3000, 6000]);              // random() = 0.5
  const r = await up.flush();
  assert.equal(r.sent, 1);
  assert.equal(up._state.attempt, 0);
});

test("network failure backs off; going online clears that backoff only", async () => {
  const { up, env } = harness({ batch: () => { throw new Error("Network Error"); } });
  env.queue = [point(1)];
  await up.flush();
  assert.equal(up.pauseReason(), "network");
  up.onOnline();
  assert.equal(up.isPaused(), false);
  up.noteFailure(httpError(429, { "retry-after": "40" }));
  up.onOnline();
  assert.equal(up.pauseReason(), "rate_limited");
});

// ── offline ──────────────────────────────────────────────────────────────────

test("offline: no request is made at all", async () => {
  const { up, env } = harness({ online: false });
  env.queue = [point(1), point(2)];
  for (let i = 0; i < 10; i++) { await up.flush(); env.advance(3000); }
  assert.equal(env.batchCalls.length, 0);
  assert.equal(env.queue.length, 2);
  env.online = true;
  await up.flush();
  assert.equal(env.queue.length, 0);
});

// ── permanent failures ───────────────────────────────────────────────────────

test("rejected and conflicting points are set aside, not retried", async () => {
  const { up, env } = harness({
    batch: (items) => ({ results: items.map((_, index) => ({
      index, status: ["accepted", "rejected", "conflict"][index] ?? "accepted",
      reason: index === 1 ? "invalid: accuracy" : null })) }),
  });
  env.queue = [point(1), point(2), point(3)];
  await up.flush();
  assert.equal(env.queue.length, 0);
  assert.deepEqual(env.failed.map((f) => [f.client_seq, f.failed_status]), [[2, "rejected"], [3, "conflict"]]);
  assert.equal(env.failed[0].failed_reason, "invalid: accuracy");
  env.advance(MIN_BATCH_INTERVAL_MS);
  await up.flush();
  assert.equal(env.batchCalls.length, 1);                      // nothing re-sent
});

test("a whole-batch 4xx keeps the points and backs off instead of spinning", async () => {
  const { up, env } = harness({ batch: () => { throw httpError(422); } });
  env.queue = [point(1)];
  await up.flush();
  assert.equal(env.queue.length, 1);
  assert.equal(up.isPaused(), true);
});

// ── compatibility ────────────────────────────────────────────────────────────

test("server without /log/batch: falls back to the single endpoint", async () => {
  const { up, env } = harness({ batch: () => { throw httpError(404); } });
  env.queue = [point(1), point(2)];
  await up.flush();
  env.advance(MIN_BATCH_INTERVAL_MS);
  await up.flush();
  assert.equal(env.singleCalls.length, 2);
  assert.equal(env.queue.length, 0);
});

test("points queued before client_seq existed use the single endpoint", async () => {
  const { up, env } = harness();
  env.queue = [point(1, { client_seq: undefined }), point(2)];
  await up.flush();
  assert.equal(env.singleCalls.length, 1);
  assert.equal(env.batchCalls.length, 0);
  env.advance(MIN_BATCH_INTERVAL_MS);
  await up.flush();
  assert.equal(env.batchCalls.length, 1);
  assert.equal(env.queue.length, 0);
});

test("the reconnect stamp goes on the first point only", async () => {
  const { up, env } = harness();
  env.queue = [point(1), point(2)];
  env.stamp = "2026-11-28T01:00:00.000Z";
  await up.flush();
  assert.equal(env.batchCalls[0][0].client_online_event_at, "2026-11-28T01:00:00.000Z");
  assert.equal(env.batchCalls[0][1].client_online_event_at, null);
});

test("concurrent flush calls do not double-send", async () => {
  let release;
  const { up, env } = harness({
    batch: (items) => new Promise((r) => { release = () => r({ results: items.map((_, index) => ({ index, status: "accepted" })) }); }),
  });
  env.queue = [point(1)];
  const a = up.flush();
  const b = await up.flush();
  assert.equal(b.skipped, "busy");
  release();
  await a;
  assert.equal(env.batchCalls.length, 1);
});

test("drain empties a 250-point backlog in 3 paced batches", async () => {
  const { up, env } = harness();
  env.queue = Array.from({ length: 250 }, (_, i) => point(i + 1));
  const slept = [];
  const r = await up.drain({ sleep: async (ms) => { slept.push(ms); env.advance(ms); } });
  assert.equal(r.remaining, 0);
  assert.equal(env.batchCalls.length, 3);
  assert.deepEqual(slept, [MIN_BATCH_INTERVAL_MS, MIN_BATCH_INTERVAL_MS]);
});

test("drain stops at a rate-limit pause and reports what is left", async () => {
  const { up, env } = harness({ batch: () => { throw httpError(429, { "retry-after": "90" }); } });
  env.queue = [point(1), point(2)];
  const r = await up.drain({ sleep: async () => assert.fail("must not sleep through a 429") });
  assert.equal(r.remaining, 2);
  assert.equal(r.skipped, "paused");
});

test("itemKey distinguishes two readings that share a client_seq", () => {
  assert.notEqual(itemKey(point(1)), itemKey(point(1, { latitude: 14.6 })));
});
