/**
 * Retry policy for GET requests (P1-5) and timeouts (P1-4).
 *
 * Pure functions; services/api.js applies them in its axios interceptors.
 *
 * Retried: GET only, on 408, 429, 502, 503, 504 or a network error (no
 * response), at most MAX_ATTEMPTS attempts in total. Waits honour
 * Retry-After; otherwise exponential backoff with equal jitter.
 *
 * Never retried:
 *   - POST, PUT, DELETE: not safe to repeat blindly. (The GPS batch upload
 *     is idempotent but has its own paced queue, services/gpsUploadQueue.js.)
 *   - any other 4xx: the request itself is wrong, repeating it cannot help.
 *   - a timeout: the server is already slow; repeating a 2-minute analytics
 *     call three times would keep the user waiting for six.
 *   - a cancelled request (page changed, newer request started).
 *   - a Retry-After longer than MAX_RETRY_WAIT_MS: better to show the error
 *     than to freeze the screen silently.
 */

export const RETRY_STATUSES = new Set([408, 429, 502, 503, 504]);
export const MAX_ATTEMPTS = 3;
export const RETRY_BASE_MS = 500;
export const RETRY_CAP_MS = 4000;
export const MAX_RETRY_WAIT_MS = 10000;

export const DEFAULT_TIMEOUT_MS = 30000;
export const HEAVY_TIMEOUT_MS = 120000;

// Endpoints that run clustering or a large aggregation server-side.
const HEAVY_URL = /^\/?(analytics\/|stop-zones\/recommendations|admin\/route\/[^/?]+\/(preview|publish)-stops|admin\/aggregate|admin\/action-items|admin\/import|api\/clusters\/ml-random-forest)/;

export function timeoutFor(url = "") {
  return HEAVY_URL.test(url) ? HEAVY_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

export function isTimeout(err) {
  return err?.code === "ECONNABORTED" || err?.code === "ETIMEDOUT";
}

export function isCancel(err) {
  return err?.code === "ERR_CANCELED" || err?.name === "CanceledError" || err?.name === "AbortError";
}

function header(err, name) {
  const h = err?.response?.headers;
  if (!h) return undefined;
  if (typeof h.get === "function") return h.get(name);
  return h[name] ?? h[name.toLowerCase()];
}

/** Retry-After in ms (seconds or HTTP date), or null when absent/invalid. */
export function retryAfterMs(value, nowMs = Date.now()) {
  if (value == null || value === "") return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  const at = Date.parse(s);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

/**
 * How long to wait before retrying, or null for "do not retry".
 * `attempt` is the number of retries already made (0 on the first failure).
 */
export function retryDelayMs(err, attempt, { now = Date.now(), random = Math.random } = {}) {
  const cfg = err?.config;
  if (!cfg || cfg.retry === false) return null;
  if ((cfg.method || "get").toLowerCase() !== "get") return null;
  if (attempt + 1 >= MAX_ATTEMPTS) return null;
  if (isCancel(err) || isTimeout(err)) return null;

  const status = err?.response?.status;
  if (status != null && !RETRY_STATUSES.has(status)) return null;

  const advised = retryAfterMs(header(err, "retry-after"), now);
  if (advised != null) return advised <= MAX_RETRY_WAIT_MS ? Math.max(advised, 250) : null;

  const exp = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt);
  return Math.round(exp / 2 + random() * (exp / 2));
}

/** A readable message for a timed-out request. */
export function timeoutMessage(err) {
  const s = Math.round((err?.config?.timeout || DEFAULT_TIMEOUT_MS) / 1000);
  return `The server did not respond within ${s} s. Please try again.`;
}
