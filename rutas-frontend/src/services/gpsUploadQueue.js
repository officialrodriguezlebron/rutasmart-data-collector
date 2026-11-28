/**
 * Offline GPS queue uploader: batches, pacing and failure handling.
 *
 * Pure module: no React, no axios, no localStorage. Storage, transport, clock
 * and randomness are injected, so the behaviour can be tested with node --test
 * (see gpsUploadQueue.test.js) and the Recording screen supplies the real ones.
 *
 * What it changes compared with the previous flush loop
 * -----------------------------------------------------
 *   before  one POST /log/ per queued point, every queued point on every 3 s
 *           tick, and a 429 was retried on the next tick like any failure
 *   after   one POST /log/batch per <= BATCH_SIZE points, at most one batch per
 *           MIN_BATCH_INTERVAL_MS, and the queue pauses on failure:
 *
 *   429                 pause for Retry-After (or 60 s when absent)
 *   5xx / 408 / network exponential backoff with jitter, 2 s doubling to 60 s
 *   401                 same backoff; the app shows the signed-out state
 *   offline             no request at all until the browser is back online
 *   per-record rejected or conflict -> moved to a separate "failed" store,
 *                       never retried, kept for review
 *   accepted / duplicate -> removed from the queue; nothing else is removed
 *
 * Live points are still posted one at a time by the Recording screen: the
 * backend stamps each record with its receive time, which the analytics use
 * as the observation time, so batching live points would change that data.
 * Only the backlog, which already carries upload-time stamps, is batched.
 */

export const BATCH_SIZE = 100;
export const MIN_BATCH_INTERVAL_MS = 5000;   // backend default: 12 batches/min
export const BACKOFF_BASE_MS = 2000;
export const BACKOFF_CAP_MS = 60000;
export const DEFAULT_RETRY_AFTER_MS = 60000;
export const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;
export const LEGACY_PER_FLUSH = 5;           // points without client_seq, single endpoint

/** Retry-After as delay in ms: seconds or an HTTP date. Missing -> 60 s. */
export function parseRetryAfter(value, nowMs) {
  if (value == null || value === "") return DEFAULT_RETRY_AFTER_MS;
  const s = String(value).trim();
  let ms;
  if (/^\d+(\.\d+)?$/.test(s)) ms = Number(s) * 1000;
  else {
    const at = Date.parse(s);
    ms = Number.isFinite(at) ? at - nowMs : NaN;
  }
  if (!Number.isFinite(ms)) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(Math.max(ms, 1000), MAX_RETRY_AFTER_MS);
}

/** Exponential backoff with "equal jitter": half fixed, half random. */
export function backoffMs(attempt, random = Math.random) {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.round(exp / 2 + random() * (exp / 2));
}

function header(err, name) {
  const h = err?.response?.headers;
  if (!h) return undefined;
  if (typeof h.get === "function") return h.get(name);
  return h[name] ?? h[name.toLowerCase()];
}

/** What a failed request means for the queue. */
export function classifyFailure(err, nowMs) {
  const status = err?.response?.status;
  if (!status) return { kind: "network" };
  if (status === 429) {
    return { kind: "rate_limited", retryAfterMs: parseRetryAfter(header(err, "retry-after"), nowMs) };
  }
  if (status === 408 || status >= 500) return { kind: "transient", status };
  if (status === 401) return { kind: "auth", status };
  return { kind: "permanent", status };
}

/** Identity of one queued reading. client_seq alone is not enough: a reused
 *  sequence number must not let one reading's success delete another. */
export function itemKey(item) {
  return [item.trip_id, item.client_seq, item.gps_timestamp, item.latitude, item.longitude].join("|");
}

const hasSeq = (item) => Number.isInteger(item?.client_seq);

/**
 * @param {object} io
 *   readQueue() / writeQueue(items)    the pending queue
 *   readFailed() / writeFailed(items)  permanently failed readings
 *   sendBatch(items) -> {results:[{index,status,reason}]}   POST /log/batch
 *   sendSingle(item)                    POST /log/ (legacy points, old backends)
 *   isOnline() now() random() log(msg)
 *   takeOnlineStamp() -> ISO string or null, attached to the first point sent
 */
export function createGpsUploader(io) {
  const now = io.now || (() => Date.now());
  const random = io.random || Math.random;
  const log = io.log || (() => {});
  const isOnline = io.isOnline || (() => true);

  const state = {
    pausedUntil: 0,
    pauseReason: null,
    attempt: 0,
    nextBatchAt: 0,
    batchSupported: true,
    flushing: false,
  };

  function pause(ms, reason) {
    state.pausedUntil = Math.max(state.pausedUntil, now() + ms);
    state.pauseReason = reason;
  }

  /** Apply a failure from any request (batch, single, or the live tick). */
  function noteFailure(err) {
    const c = classifyFailure(err, now());
    if (c.kind === "rate_limited") {
      pause(c.retryAfterMs, "rate_limited");
      log(`Server rate limit: uploads paused ${Math.round(c.retryAfterMs / 1000)} s`);
    } else if (c.kind === "transient" || c.kind === "network" || c.kind === "auth") {
      const ms = backoffMs(state.attempt, random);
      state.attempt += 1;
      pause(ms, c.kind);
      log(`Upload ${c.kind === "network" ? "network error" : c.kind}: retry in ${Math.round(ms / 1000)} s`);
    }
    return c;
  }

  function noteSuccess() {
    state.attempt = 0;
    if (state.pauseReason !== "rate_limited") {
      state.pausedUntil = 0;
      state.pauseReason = null;
    }
  }

  /** Browser came back online: drop network backoff, keep a server 429 pause. */
  function onOnline() {
    if (state.pauseReason === "network") {
      state.pausedUntil = 0;
      state.pauseReason = null;
      state.attempt = 0;
    }
  }

  const isPaused = () => now() < state.pausedUntil;

  function removeFromQueue(keys) {
    if (!keys.size) return;
    const left = [];
    for (const item of io.readQueue()) {
      const k = itemKey(item);
      if (keys.has(k)) keys.delete(k);         // remove one occurrence per key
      else left.push(item);
    }
    io.writeQueue(left);
  }

  function deadLetter(entries) {
    if (!entries.length) return;
    io.writeFailed([...(io.readFailed() || []), ...entries]);
  }

  function withOnlineStamp(items) {
    const stamp = io.takeOnlineStamp ? io.takeOnlineStamp() : null;
    if (!stamp || !items.length) return items;
    return [{ ...items[0], client_online_event_at: stamp }, ...items.slice(1)];
  }

  async function sendSingles(items) {
    let sent = 0;
    for (const item of items) {
      try {
        await io.sendSingle(item);
        sent += 1;
        removeFromQueue(new Set([itemKey(item)]));
        noteSuccess();
      } catch (err) {
        const c = noteFailure(err);
        if (c.kind === "permanent") {
          removeFromQueue(new Set([itemKey(item)]));
          deadLetter([{ ...item, failed_status: c.status, failed_at: new Date(now()).toISOString() }]);
          continue;
        }
        break;
      }
    }
    return sent;
  }

  /**
   * Upload at most one batch. Returns
   *   { remaining, sent, failed, skipped }   skipped: busy | paused | offline | interval | empty
   */
  async function flush({ force = false } = {}) {
    const remainingNow = () => io.readQueue().length;
    if (state.flushing) return { remaining: remainingNow(), sent: 0, failed: 0, skipped: "busy" };
    if (isPaused()) return { remaining: remainingNow(), sent: 0, failed: 0, skipped: "paused" };
    if (!force && !isOnline()) return { remaining: remainingNow(), sent: 0, failed: 0, skipped: "offline" };
    if (now() < state.nextBatchAt) {
      return { remaining: remainingNow(), sent: 0, failed: 0, skipped: "interval" };
    }

    const queue = io.readQueue();
    if (!queue.length) return { remaining: 0, sent: 0, failed: 0, skipped: "empty" };

    state.flushing = true;
    try {
      // Readings queued before client_seq existed cannot be deduplicated in a
      // batch, so they keep using the single endpoint, a few per flush.
      const legacy = queue.filter((i) => !hasSeq(i));
      if (legacy.length || !state.batchSupported) {
        const chunk = (legacy.length ? legacy : queue).slice(0, LEGACY_PER_FLUSH);
        const sent = await sendSingles(withOnlineStamp(chunk));
        state.nextBatchAt = now() + MIN_BATCH_INTERVAL_MS;
        return { remaining: remainingNow(), sent, failed: 0 };
      }

      const chunk = queue.filter(hasSeq).slice(0, BATCH_SIZE);
      const payload = withOnlineStamp(chunk);
      let res;
      try {
        res = await io.sendBatch(payload);
      } catch (err) {
        const status = err?.response?.status;
        if (status === 404 || status === 405) {
          // Backend without /log/batch yet: fall back to single uploads.
          state.batchSupported = false;
          log("Batch upload not available on this server; using single uploads");
          return { remaining: remainingNow(), sent: 0, failed: 0, skipped: "interval" };
        }
        noteFailure(err);
        if (classifyFailure(err, now()).kind === "permanent") {
          // The whole batch was refused as malformed: keep it, back off, so a
          // client bug cannot spin. Per-record problems never take this path.
          pause(backoffMs(state.attempt++, random), "permanent");
        }
        return { remaining: remainingNow(), sent: 0, failed: 0 };
      }

      state.nextBatchAt = now() + MIN_BATCH_INTERVAL_MS;
      const done = new Set();
      const failed = [];
      let retryable = 0;
      for (const r of res?.results || []) {
        const item = chunk[r.index];
        if (!item) continue;
        if (r.status === "accepted" || r.status === "duplicate") done.add(itemKey(item));
        else if (r.status === "rejected" || r.status === "conflict") {
          done.add(itemKey(item));
          failed.push({ ...item, failed_status: r.status, failed_reason: r.reason || null,
                        failed_at: new Date(now()).toISOString() });
        } else retryable += 1;
      }
      const sent = done.size - failed.length;
      removeFromQueue(done);
      deadLetter(failed);
      if (retryable) {
        const ms = backoffMs(state.attempt, random);
        state.attempt += 1;
        pause(ms, "transient");
        log(`${retryable} point(s) not stored yet; retry in ${Math.round(ms / 1000)} s`);
      } else {
        noteSuccess();
      }
      if (failed.length) log(`${failed.length} point(s) refused by the server and set aside`);
      return { remaining: remainingNow(), sent, failed: failed.length };
    } finally {
      state.flushing = false;
    }
  }

  /**
   * Keep flushing until the queue is empty or uploads are paused.
   * Used by End Trip and the manual retry button. Waits out the batch
   * interval, never a rate-limit or backoff pause.
   */
  async function drain({ sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxBatches = 50 } = {}) {
    let total = 0;
    for (let i = 0; i < maxBatches; i++) {
      const r = await flush({ force: true });
      total += r.sent;
      if (r.remaining === 0 || r.skipped === "paused" || r.skipped === "busy") {
        return { ...r, sent: total };
      }
      if (r.skipped === "interval") {
        await sleep(Math.max(0, state.nextBatchAt - now()));
        continue;
      }
      if (isPaused()) return { ...r, sent: total, skipped: "paused" };
    }
    return { remaining: io.readQueue().length, sent: total, failed: 0 };
  }

  return {
    flush, drain, noteFailure, noteSuccess, onOnline, isPaused,
    pausedForMs: () => Math.max(0, state.pausedUntil - now()),
    pauseReason: () => (isPaused() ? state.pauseReason : null),
    _state: state,
  };
}
