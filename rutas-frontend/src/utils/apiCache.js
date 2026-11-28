/**
 * Keyed request cache for cheap, shared admin reads (P1-1).
 *
 * Deliberately small, with no dependency: per key, an in-flight promise
 * (callers that ask at the same moment share one request) and the last good
 * result, reused for ttlMs. Failures are never cached. `invalidate(prefix)`
 * drops every key that starts with the prefix, including requests still in
 * flight, so a write (delete, import, publish) is never followed by a stale
 * read.
 *
 *   const cache = createApiCache();
 *   cache.get("recs:MR-001:MALANDAY-RECTO", () => API.get(...), { ttlMs: 30000 })
 *   cache.get(key, fetcher, { ttlMs, force: true })   explicit Refresh
 *   cache.invalidate("recs:")                           after publish
 *   cache.invalidate()                                  everything
 *
 * Keys are bounded (maxKeys); past it the oldest result is dropped.
 */
export function createApiCache({ now = () => Date.now(), maxKeys = 50 } = {}) {
  const values = new Map();      // key -> { at, data }
  const inFlight = new Map();    // key -> { p, gen }
  let generation = 0;

  function store(key, data) {
    values.delete(key);
    values.set(key, { at: now(), data });
    while (values.size > maxKeys) values.delete(values.keys().next().value);
  }

  return {
    get(key, fetcher, { ttlMs = 30000, force = false } = {}) {
      const hit = values.get(key);
      if (!force && hit && now() - hit.at < ttlMs) return Promise.resolve(hit.data);
      const running = inFlight.get(key);
      if (!force && running) return running.p;
      const gen = generation;
      const p = Promise.resolve()
        .then(fetcher)
        .then((data) => {
          if (gen === generation) store(key, data);   // not if invalidated meanwhile
          return data;
        })
        .finally(() => {
          if (inFlight.get(key)?.p === p) inFlight.delete(key);
        });
      inFlight.set(key, { p, gen });
      return p;
    },
    invalidate(prefix = "") {
      for (const k of [...values.keys()]) if (k.startsWith(prefix)) values.delete(k);
      for (const k of [...inFlight.keys()]) if (k.startsWith(prefix)) inFlight.delete(k);
      generation += 1;
    },
    has: (key) => values.has(key),
    size: () => values.size,
  };
}
