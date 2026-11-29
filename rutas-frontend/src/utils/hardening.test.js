// node --test   API hardening R7: fetch timeouts for the public dashboard,
// plus the rule that mutations are never retried automatically.
import test from "node:test";
import assert from "node:assert/strict";
import {
  PUBLIC_FETCH_TIMEOUT_MS, fetchWithTimeout, isTimeout, retryDelayMs,
} from "./httpRetry.js";

/** A fetch that never answers until its signal aborts. */
const hangingFetch = (url, { signal }) => new Promise((_, reject) => {
  signal.addEventListener("abort", () => {
    const e = new Error("aborted"); e.name = "AbortError"; reject(e);
  });
});

/** A fetch whose headers arrive but whose body stalls until aborted. */
const stalledBodyFetch = (url, { signal }) => Promise.resolve({
  ok: true, status: 200,
  json: () => new Promise((_, reject) => signal.addEventListener("abort", () => {
    const e = new Error("aborted"); e.name = "AbortError"; reject(e);
  })),
});

const okFetch = (payload) => () => Promise.resolve({ ok: true, status: 200, json: async () => payload });

test("the public timeout is 10 s", () => {
  assert.equal(PUBLIC_FETCH_TIMEOUT_MS, 10000);
});

test("a response within the deadline is returned, read included", async () => {
  const got = await fetchWithTimeout("/public/route/MR-001", {
    fetchImpl: okFetch({ active_count: 2 }), read: (r) => r.json(), timeoutMs: 50,
  });
  assert.deepEqual(got, { active_count: 2 });
});

test("no answer: rejects as a timeout after the deadline", async () => {
  const t0 = Date.now();
  await assert.rejects(
    fetchWithTimeout("/x", { fetchImpl: hangingFetch, timeoutMs: 30 }),
    (e) => isTimeout(e) && /did not respond within/.test(e.message),
  );
  assert.ok(Date.now() - t0 < 1000);
});

test("a stalled body is covered by the same deadline", async () => {
  await assert.rejects(
    fetchWithTimeout("/x", { fetchImpl: stalledBodyFetch, read: (r) => r.json(), timeoutMs: 30 }),
    (e) => isTimeout(e),
  );
});

test("the caller's own abort is passed through, not reported as a timeout", async () => {
  const ctl = new AbortController();
  const p = fetchWithTimeout("/x", { fetchImpl: hangingFetch, signal: ctl.signal, timeoutMs: 5000 });
  ctl.abort();
  await assert.rejects(p, (e) => e.name === "AbortError" && !isTimeout(e));
});

test("HTTP errors from read() are not turned into timeouts", async () => {
  const bad = () => Promise.resolve({ ok: false, status: 503 });
  await assert.rejects(
    fetchWithTimeout("/x", { fetchImpl: bad, read: (r) => { if (!r.ok) throw new Error(`Server error ${r.status}`); }, timeoutMs: 50 }),
    (e) => e.message === "Server error 503" && !isTimeout(e),
  );
});

test("the request options and URL reach fetch unchanged, with a signal", async () => {
  let seen;
  await fetchWithTimeout("/u", { fetchImpl: (u, o) => { seen = { u, o }; return Promise.resolve({}); }, method: "GET", headers: { a: "1" } });
  assert.equal(seen.u, "/u");
  assert.equal(seen.o.method, "GET");
  assert.deepEqual(seen.o.headers, { a: "1" });
  assert.ok(seen.o.signal instanceof AbortSignal);
  assert.equal("timeoutMs" in seen.o || "read" in seen.o || "fetchImpl" in seen.o, false);
});

// The PublicDashboard guard: one poll at a time, cleared in finally{}.
test("after a timed-out poll the next poll runs normally", async () => {
  let inFlight = false, data = null, error = null;
  const responses = [hangingFetch, okFetch({ polled_at: "t2" })];
  const poll = async () => {
    if (inFlight) return "skipped";
    inFlight = true;
    try {
      data = await fetchWithTimeout("/public/route/MR-001", {
        fetchImpl: responses.shift(), read: (r) => r.json(), timeoutMs: 20,
      });
      error = null;
    } catch (e) { error = e.message; } finally { inFlight = false; }
    return "ran";
  };
  const first = poll();
  assert.equal(await poll(), "skipped");     // the guard still holds during a slow poll
  await first;
  assert.match(error, /did not respond/);
  assert.equal(inFlight, false);             // cleared: polling is not stuck
  assert.equal(await poll(), "ran");
  assert.deepEqual(data, { polled_at: "t2" });
  assert.equal(error, null);
});

// ── mutations are never retried automatically ───────────────────────────────

test("POST, PUT, PATCH and DELETE are never retried, even with Retry-After", () => {
  for (const method of ["post", "put", "patch", "delete"]) {
    for (const status of [429, 502, 503, 504, null]) {
      const err = {
        config: { method, url: "/log/batch" },
        response: status == null ? undefined : { status, headers: { "retry-after": "1" } },
      };
      assert.equal(retryDelayMs(err, 0, { random: () => 0.5, now: 0 }), null, `${method} ${status}`);
    }
  }
});

test("a readable Retry-After on a GET 429 is the wait used", () => {
  const err = { config: { method: "get", url: "/admin/trips" }, response: { status: 429, headers: { "retry-after": "7" } } };
  assert.equal(retryDelayMs(err, 0, { random: () => 0.5, now: 0 }), 7000);
});
