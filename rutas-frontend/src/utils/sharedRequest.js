/**
 * One request shared by every caller, reused for a short time.
 *
 * A single-key view of utils/apiCache.js, kept for the admin trip list
 * (P0-7). Same behaviour as before: simultaneous callers share one request,
 * the result is reused for ttlMs, failures are not cached, and
 * invalidate() drops both the result and any request in flight.
 *
 *   const trips = createSharedRequest(() => API.get("/admin/trips"), { ttlMs: 30000 });
 *   trips.get()                 shared result (or the request already running)
 *   trips.get({ force: true })  always a new request (explicit Refresh)
 *   trips.invalidate()          after a write that changes the list
 */
import { createApiCache } from "./apiCache.js";

export function createSharedRequest(fetcher, { ttlMs, now = () => Date.now() }) {
  const cache = createApiCache({ now, maxKeys: 1 });
  return {
    get: ({ force = false } = {}) => cache.get("value", fetcher, { ttlMs, force }),
    invalidate: () => cache.invalidate(),
  };
}
