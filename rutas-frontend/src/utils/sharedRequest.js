/**
 * One request shared by every caller, reused for a short time.
 *
 * Deliberately small: one key, an in-flight promise and a TTL. Used for the
 * admin trip list, which ten admin pages read and which the Trips page used
 * to fetch twice on every mount. Not a general cache.
 *
 *   const trips = createSharedRequest(() => API.get("/admin/trips"), { ttlMs: 30000 });
 *   trips.get()                 shared result (or the request already running)
 *   trips.get({ force: true })  always a new request (explicit Refresh)
 *   trips.invalidate()          after a write that changes the list
 */
export function createSharedRequest(fetcher, { ttlMs, now = () => Date.now() }) {
  let value = null;        // { at, data }
  let inFlight = null;
  let generation = 0;

  return {
    get({ force = false } = {}) {
      if (!force && value && now() - value.at < ttlMs) return Promise.resolve(value.data);
      if (!force && inFlight) return inFlight;
      const gen = ++generation;
      const p = Promise.resolve()
        .then(fetcher)
        .then((data) => {
          if (gen === generation) value = { at: now(), data };
          return data;
        })
        .finally(() => { if (inFlight === p) inFlight = null; });
      inFlight = p;
      return p;
    },
    invalidate() {
      value = null;
      inFlight = null;
      generation += 1;
    },
  };
}
