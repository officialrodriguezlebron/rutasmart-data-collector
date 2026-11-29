# API hardening results: R1–R9

**2026-11-29** · branch `feat/api-performance-p1` (on top of `d2c22a7`) · **not committed, not pushed, not deployed.**

R10 (dropping coordinates from the out-of-corridor warning) is not done. These are also out of scope:
- the `(trip_id, timestamp)` index, a statement timeout and public rate limits
- schema or data changes
- any change to DBSCAN, the models, GPS timestamps or canonical stops

## What changed

| # | Change | Where |
|---|---|---|
| R1 | CORS exposes `Retry-After`, `X-Request-ID` and `X-Cache`, so the Vercel frontend can read them from Railway | `app/main.py` |
| R2 | `publish-stops`: 5/min per signed-in user, runs under the 2-slot analytics cap. The publish logic itself is unchanged; it moved to `_publish_stop_zones` | `app/routes/stop_zone_routes.py` |
| R3 | `ml-random-forest`: 5/min per user, runs under the cap | `app/routes/ml_random_forest.py` |
| R4 | `/admin/import`: 5/min per user. CSV handling unchanged | `app/main.py` |
| R5 | `start-trip` and `end-trip`: still 10/min, now keyed by **user** instead of IP. Still always on, still role-protected | `app/routes/trip_routes.py` |
| R6 | Request ID plus a structured log line; `X-Cache: HIT/MISS` on the cached admin analytics endpoints | `app/main.py`, `app/analytics_cache.py` |
| R7 | 10 s timeout on the public dashboard poll and the public stop-zone fetch; `protectedFetch` (unused) gets the 30 s default | `src/utils/httpRetry.js`, `src/pages/PublicDashboard.jsx`, `src/services/api.js` |
| R8 | Pool comment corrected: 5 + 5 = 10 connections, not 15 | `app/database.py` |
| R9 | ML endpoint: one bulk log query instead of one per trip, and the request's session instead of its own `SessionLocal` | `app/routes/ml_random_forest.py` |

All new limits reuse `HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE` (default 5) and the existing 429 handler, which sends a JSON body plus `Retry-After`. The new rate-limit, cache and proxy settings are now documented in `rutasmart-backend/.env.example`, using the approved text.

### Request log (R6)

```
request_id=<32 hex> method=POST route=/trip/end-trip/{trip_id} status=404 duration_ms=3.1 cache=-
```

- **`route` is the route template**, so trip ids aren't logged. When no route matched, it's the raw path, limited to printable ASCII and 200 characters.
- **`cache`** is `HIT`, `MISS` or `BYPASS` on the cached analytics endpoints, and `-` everywhere else.
- **Never logged:** query strings, headers, the API key, tokens, request bodies and GPS payloads.
- **Incoming `X-Request-ID`:** kept only if it matches `[A-Za-z0-9._-]{8,64}`; otherwise a new ID is generated.
- **Also carrying the request ID:** the API-key rejection warning (otherwise unchanged) and the unhandled-exception log.
- **No `X-Cache` on public endpoints.**

## R9: ML endpoint, old vs new

Measured on SQLite, built from the **35,326 real coordinates** in their 11 sessions, using the real trained model (`models/rf_model.pkl`). Reference: `tests/_legacy_ml_rf.py`, the old function **copied verbatim from git**.

| | Old | New |
|---|---:|---:|
| SQL statements per request (11 trips) | 12 (1 + one per trip) | **2** |
| Full request time (SQLite, median of 10, interleaved) | 828 ms | 909 ms |
| Log loading alone (SQLite, median of 7) | 419 ms | 459 ms |
| Production (PostgreSQL on Railway) | NOT MEASURED | NOT MEASURED |

**Equivalence: exact, no tolerance.**

What was compared, for every request shape (all trips, each direction, an invalid direction, the first trip, the last trip, a missing trip):
- the DBSCAN input: every field of every point, in order
- the full response, field by field
- the error status and message

All identical, and no floating-point differences arose. The comparison is sensitive to order: reversing the bulk query's order fails 6 of the 8 tests.

**Why it isn't faster here:**
- SQLite runs in-process, so the 10 removed round trips cost almost nothing to begin with.
- Meanwhile `ORDER BY id` sorts the 35k rows (SQLite builds a temporary B-tree), and bucketing by trip adds a little Python work.
- On PostgreSQL over the network, the saving is 10 round trips per request at today's 11 trips, growing with trip count. That benefit is **unmeasured**.
- The `ORDER BY` stays because it makes the point order deterministic. P1-7 made the same decision for publish and preview.
- The old per-trip query had no `ORDER BY` and relied on the database's natural order. That is insertion order for an append-only table, but PostgreSQL doesn't guarantee it once deleted rows' space is reused.

## Tests

| Suite | Before | After |
|---|---:|---:|
| Backend (`pytest`) | 324 | **363 passed** |
| Frontend (`node --test`) | 46 | **56 passed** |
| Frontend production build | passes | passes |
| ESLint on changed frontend files | – | clean |

**New tests:**
- **`tests/test_hardening.py` (31):** through the real app (middleware, CORS, auth, slowapi, handlers) via `tests/_asgi.py`. That is a minimal ASGI client; `httpx` isn't a dependency and none was added. It covers:
  - CORS: exposed headers, unknown origins, a readable 429
  - request IDs: generated, kept, replaced, present on the 401
  - the log line: format, no leaks, route template, forged-line protection
  - `X-Cache` MISS then HIT, and none on errors, on bypass or on public endpoints
  - each new or re-keyed limit: allows N calls, refuses N+1 with `Retry-After`, and a second user at the same address is unaffected
  - trip routes still require a role
  - publish and ML wait for a heavy slot (503 with `Retry-After: 10`)
  - an unhandled 500 carries the same `X-Request-ID` as its log lines (generated or caller-supplied), with the generic body and no exception text; handled errors keep their own responses
- **`tests/test_hardening_ml_equivalence.py` (8):** R9 old vs new (above).
- **`src/utils/hardening.test.js` (10):**
  - timeout on no answer and on a stalled body
  - the caller's own abort and HTTP errors are not reported as timeouts
  - options are passed through unchanged
  - the dashboard's one-poll-at-a-time guard recovers after a timeout
  - POST, PUT, PATCH and DELETE are never retried, even with `Retry-After`
  - a readable `Retry-After` is honoured

**Mutation checks**, run with a backup and then restored:
- the old IP-keyed trip limit fails both trip tests
- removing `expose_headers` fails 4 CORS tests

**Existing tests changed (call sites only, no assertions):**
- `test_p1_equivalence.py` and `test_analytics_cache.py` called `publish_stop_zones` directly. Now that it carries a slowapi limit (which requires a `Request`), they call the endpoint below the limiter via `inspect.unwrap`, as the GPS tests already did.

## Still required in production (not done here)

- **`FORWARDED_ALLOW_IPS` on Railway**, once Railway's proxy address range is confirmed from the logs. Until then, the login limits are one bucket shared by everyone.
  - Never `*`: uvicorn would then trust a forged left-most `X-Forwarded-For`.
  - The `100.64.0.0/10` in `.env.example` is a commented-out example, not a verified value.
- Deploy only when no trip is active, as before.

## Risks

1. **R9 on production latency is unmeasured.** On SQLite the new code is about 10% slower; on PostgreSQL it removes 10 round trips. Results are identical either way.
2. **Publish and ML now share the 2 analytics slots.** While two heavy computations run, a publish or ML request waits up to 120 s, then gets a 503 with `Retry-After`. Neither is retried automatically (both are POSTs).
3. **Unhandled 500s now carry `X-Request-ID`:** the same ID as both log lines, with the response body unchanged. They still carry **no CORS headers**, because Starlette's error middleware sits outside CORS, so browser JavaScript can't read a 500 cross-origin. This predates this work; the ID is visible in the network tab and in the logs.
4. **Pre-existing, unchanged; a separate reproducibility task, deliberately not fixed here:** `rf_model.pkl` was pickled with scikit-learn 1.8.0, but `requirements.txt` pins 1.9.1 (sklearn warns `InconsistentVersionWarning`). Old and new code load the same model, so the equivalence holds, but the model should be retrained or re-pickled under 1.9.1.
