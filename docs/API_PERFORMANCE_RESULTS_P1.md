# API performance results: P1

**Phase P1 only** · 2026-11-28 · branch `feat/api-performance-p1` (from `main` at `897c542`) · committed, not pushed, not deployed.

P2 hasn't started: no request logging, statement timeout, indexes, dead-code removal or progressive loading. No new dependency (no Redis, no React Query). The canonical hotspot naming still isn't wired into the app.

## Measurement status

| Item | Status |
|---|---|
| Endpoint latency in production | **NOT MEASURED.** There's no local PostgreSQL and production wasn't load-tested. |
| Cache miss vs hit time | **Measured in process on SQLite**, real coordinates (below) |
| SQL statements per request | **Measured on SQLite** (statement counter on the engine) |

### Cache: first request vs repeat (SQLite, in process, median of 3)

| Request | First (miss) | Repeat (hit) | Queries on a hit |
|---|---:|---:|---:|
| `merged/run-all`, 11 trips, 35,326 logs | 1,055 ms | **7.9 ms** | 2 (data version) |
| per-trip `run-all`, largest trip | 61 ms | **1.6 ms** | 2 |
| `preview-stops`, one direction | 380 ms | **5.2 ms** | 3 |

A miss costs the same as before plus the 2–3 version queries. These are SQLite timings in one process. On Railway the database round trips add to the miss, so the hit's saving should be at least as large.

### Statements per request (SQLite, real-coordinate fixture)

| Endpoint | Before | After |
|---|---:|---:|
| `preview-stops` (one direction) | 7 (1 + one per trip) | **2** |
| `publish-stops` | 1 + one per trip + writes | **2** + writes |
| `/admin/action-items` | 12 here; grows with zones × days × trips | **5**, fixed |

## What changed

### Backend

**P1-2: server-side analytics cache.** New `app/analytics_cache.py`, applied as a decorator to:
- `merged/run-all` and `merged/compare`
- per-trip `run-all`, `evaluate`, `sensitivity` and `pipeline`
- `stop-zones/recommendations` and `preview-stops`

How it works:
- **Key:** endpoint name, every request parameter, and a **data version** read from the database on every request.
- **What the data version covers:**
  - every column of the trips in scope
  - per trip, the GPS log count and highest log id. Log rows are only inserted, never updated in place.
  - for recommendations, every column of the published zones
- **When the key changes:** any new log, ended or edited trip, import, delete or publish. **A stale result can't be served.**
- **TTL:** limits memory only, not freshness. Defaults are 600 s and 128 keys, oldest evicted first.
- **Errors (404, 409, 422) are never cached.**
- **On a miss**, the endpoint's own, unchanged function runs. Its return value is what gets stored.

**P1-3: coalescing and a concurrency cap.**
- **Coalescing:** identical simultaneous misses wait for one computation.
- **Cap:** at most `ANALYTICS_MAX_CONCURRENT` (2) heavy computations run at once.
- **While waiting**, a request gives its database connection back to the pool.
- **After `ANALYTICS_QUEUE_TIMEOUT_SECONDS` (120)** the request gets **503 with `Retry-After: 10`** instead of hanging.

**P1-6: configurable limits, keyed by signed-in user.**

| Env var | Default (= old value) | Applies to |
|---|---|---|
| `ANALYTICS_RATE_LIMIT_PER_MINUTE` | 20 | per-trip reads |
| `ANALYTICS_RUN_ALL_RATE_LIMIT_PER_MINUTE` | 10 | per-trip run-all, overlap |
| `HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE` | 5 | merged, sensitivity, evaluate |
| `ADMIN_HEAVY_RATE_LIMIT_PER_MINUTE` | 20 (**new**; these were unlimited) | recommendations, action-items, preview-stops, aggregate |
| `API_RATE_LIMIT_ENABLED` | true | switch for all of the above |

- **Keying changed from IP to user** (IP only when there's no token).
  - Without `--proxy-headers`, every admin behind Railway's proxy shared one IP bucket.
  - **The login and auth limits stay per IP** and can't be switched off.
- **`/public/route/{id}` deliberately has no limit.**
  - Behind the proxy, a per-IP limit would be one bucket for every passenger.
  - The endpoint is already cheap (P0: 2 queries plus a 3 s shared cache).

**P1-7: bulk log loading.**
- `publish-stops` and `preview-stops` load all logs in one query instead of one per trip.
- **Order is preserved:** trips in the same order, logs in insertion order. DBSCAN depends on input order, so the order is explicit.

**Leftover from P0: `/admin/action-items` N+1.**
- It now reuses the in-memory trip-day coverage loop that recommendations already used. The loop is shared through `_days_covered`.
- **The old per-query `LIMIT 50` is dropped, the same decision recommendations already made.** Coverage only asks whether *any* point is close enough, so the limit could only hide a qualifying point, never add one. It made no difference on the equivalence data.

**`app/ttl_cache.py`:** the P0 public-route cache class, moved and given an "evict oldest" mode. The public route keeps its "skip when full" behaviour.

### Frontend

**P1-1: keyed request cache.** `utils/apiCache.js` provides in-flight sharing plus a 30 s TTL.

| Key | Read | Dropped by |
|---|---|---|
| `aggregate` | `/admin/aggregate` | delete, import, Refresh (force) |
| `recs:<route>:<dir>` | recommendations | publish, delete, import |
| `published:<route>:<dir \| *>` | published stops (+ summary) | publish, delete, import |
| `stopzones:<route>:<dir>` | public stop-zone map (60 s) | publish |
| `ml-status` | ML status | running the random forest |

- **A response that arrives after an invalidation isn't stored.**
- **`utils/sharedRequest.js` (P0's trip list) is now a one-key view of the same cache.** Its behaviour and tests are unchanged.

**P1-4: timeouts.**
- 30 s by default; 120 s for analytics, recommendations, preview/publish, aggregate, action-items, import and random forest.
- A timeout shows "The server did not respond within N s. Please try again."

**P1-5: GET retry** (`utils/httpRetry.js`, applied in the axios interceptor).
- **Which requests:** GET only, on 408, 429, 502, 503, 504 or a network error.
- **How many and how long:** 3 attempts in total, with jittered backoff from 0.5 s up to a 4 s cap, honouring `Retry-After`.
- **Never retried:**
  - POST, PUT and DELETE
  - any other 4xx, and 500
  - timeouts
  - cancelled requests (the wait is aborted too)
  - a `Retry-After` over 10 s: the page shows the error rather than freezing
- **GPS uploads are untouched.** They're POSTs with their own paced queue.

**P1-8 (Overview zone counts from `published-stops`)** was already done in P0.

## Analytical equivalence

All comparisons ran on SQLite built from the **35,326 real coordinates**, split into their 11 recording sessions (`tests/_real_fixture.py`). The reference is `tests/_legacy_stop_zones.py`: the pre-P1 functions, **extracted verbatim** from the old file.

| Check | Result |
|---|---|
| `preview-stops`, both directions | **Identical** responses (18 and 21 clusters) |
| `publish-stops`, both directions | **Identical** responses and identical stored zone rows (ignoring row id and publish time) |
| `stop-zones/recommendations`, both directions | **Identical** |
| `/admin/action-items` | **Identical**, including a non-empty "formalize" item (ignoring `generated_at`) |
| Cached result vs a fresh computation | **Equal** |
| DBSCAN, demand tiers, load factor, clusters, hotspot and canonical stops | **No code change** in `app/analytics/` or `app/models/` |

## Tests

| Suite | Before P1 | After |
|---|---:|---:|
| Backend (`pytest`) | 298 | **324 passed** (+26) |
| Frontend (`node --test`) | 35 | **46 passed** (+11) |
| Frontend production build | passes | passes |
| ESLint on changed files | – | no new problems (`PassengerStopMap.jsx`'s one error and one warning are identical at HEAD) |

**New backend tests (26):**
- `test_p1_equivalence.py` (6): old vs new for preview ×2, publish, recommendations and action-items, plus fixed query counts.
- `test_analytics_cache.py` (20):
  - cache behaviour: hit, equal to fresh, per-parameter keys, a new log or trip change changes the key, errors not cached, merged order, over-cap bypass, publish visible immediately, zero TTL
  - concurrency: coalescing, no DB connection held while waiting, the cap, the 503 timeout, eviction
  - limits: default values unchanged, user-keyed, two admins behind one IP, the off switch

**New frontend tests (11)** (`utils/p1.test.js`):
- cache: keys, prefix invalidation, late response after invalidation, failures, force and the key bound
- retry: which statuses, never-retried cases, attempt cap, `Retry-After`, backoff
- timeout mapping

## Unresolved concerns

1. **The cache is per process.** That's fine for the single uvicorn process on Railway. With several workers, each would compute and hold its own copy. That stays correct, it just shares less.
2. **Every cached request now runs 2–3 small version queries.** That's cheap next to a miss, and it's what makes staleness impossible. A hit is still a database round trip, just a tiny one.
3. **Cached results are held in memory:** up to 128 entries; the merged run-all is the largest, at roughly 100–200 KB. No measurement on Railway's memory limit.
4. **Frontend reads can be up to 30 s old when another browser changed the data** (for example a conductor ending a trip). Writes made in the same browser drop the cache immediately, and Refresh forces a re-read. The server side is never stale.
5. **No retry button was added to the pages.** Timeouts and failed retries reach the pages' existing error displays with a clearer message.
6. **`--proxy-headers` is still not set at deploy.** Analytics and admin limits no longer depend on it, but the login limits still count per proxy IP.
7. **Not documented in `.env.example`.** New env vars: the five in the limits table, plus `ANALYTICS_CACHE_TTL_SECONDS`, `ANALYTICS_CACHE_MAX_KEYS`, `ANALYTICS_MAX_CONCURRENT` and `ANALYTICS_QUEUE_TIMEOUT_SECONDS`. Your rules say to ask before editing .env files.
