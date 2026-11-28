# API performance results

**Phase P0 only** · 2026-11-28 · branch `feat/security-hardening` · not committed, not deployed.

P1 and P2 aren't started: no Redis, no React Query, no server-wide cache, no indexes, no statement timeout, no observability work, no dead-code removal. The canonical hotspot naming isn't wired into the app.

## Measurement status

| Item | Status |
|---|---|
| Endpoint latency, dashboard load time, transfer size | **NOT MEASURED.** No PostgreSQL is available locally, and production wasn't used. |
| SQL statements per GPS upload | **Measured on SQLite** (statement counter on the engine) |
| HTTP requests per GPS backlog | **Counted by test** (`gpsUploadQueue.test.js`) |
| Requests per page | **Counted from code.** Not a network capture. |

## Before → after

### GPS upload (P0-1, P0-5)

| Same 200-point offline backlog | Before | After |
|---|---|---|
| HTTP requests to upload it once | 200 × `POST /log/` | **2 × `POST /log/batch`** |
| Requests while the server returns 429 | the whole queue again **every 3 s** | **0** until Retry-After passes |
| Requests while the browser is offline | one attempt per queued point, every tick | **0** |
| SQL statements per 100 points (SQLite) | 400 (100 × trip lookup, dedupe check, insert, refresh) | **3** (trip lookup, dedupe check, one multi-row insert) |

Live points are still sent one at a time, once per 3 s, through the unchanged `POST /log/`. The reason is the methodology note below.

### Dashboard requests (P0-7, counted from code)

| Action | Before | After |
|---|---|---|
| Open Overview | `/admin/trips` + 2 × `/stop-zones/recommendations` + `/merged/run-all` **bypassing the cache** | `/admin/trips` (shared) + 1 × `published-stops` summary + `/merged/run-all` **through the shared cache** |
| Overview, then Demand/Trips/Research, within 120 s | merged corridor computed twice | **once** |
| Open Trips | `/admin/trips` ×2 | **×1** |
| Admin pages opened within 30 s | `/admin/trips` once per page | **one request shared**, reused for 30 s |
| TripMap: toggle all/good/poor once | `/run-all` (DBSCAN) + `/logs` re-requested | **0 requests** |
| Passenger tab in the background | 12 polls/min, indefinitely | **0 while hidden**; one immediate poll when shown again |
| `/public/route/{id}` per computation | 1 + one query per active trip | **2 queries**, whatever the number of jeepneys (test-verified) |
| `/public/route/{id}`, N viewers | N computations per poll | **1 per 3 s window** |

## What changed

### Backend
- **`POST /log/batch`** (new), in `app/routes/gps_routes.py`.
  - Up to `GPS_BATCH_MAX_SIZE` (100) points per request.
  - Each point is validated separately. One trip query, one dedupe query and one multi-row insert per batch.
  - Returns a status for every record: `accepted`, `duplicate`, `conflict`, `rejected` or `retryable`.
  - Each record is stamped with its own server time, never one shared stamp for the whole batch.
- **`POST /log/`** keeps the same contract and behaviour. Its classification code moved into helpers shared with the batch endpoint, so both endpoints store identical rows (test-verified field by field).
- **`app/rate_limit.py`** (new).
  - One shared limiter replaces five separate instances. Every limit value is unchanged.
  - GPS uploads are keyed by token user (plus `X-Device-Id`), then by device, then by IP.
  - 429 responses carry a `Retry-After` header computed from the real limiter window.
  - A second, per-user ceiling is keyed by the token user alone, so sending a new `X-Device-Id` on every request doesn't escape the limit. By default it's 3× the device limit (one conductor can run up to three phones at full rate).
  - Config through env: `GPS_RATE_LIMIT_ENABLED` (true), `GPS_RATE_LIMIT_PER_MINUTE` (30), `GPS_BATCH_RATE_LIMIT_PER_MINUTE` (12), `GPS_USER_RATE_LIMIT_PER_MINUTE` (90), `GPS_BATCH_USER_RATE_LIMIT_PER_MINUTE` (36), `GPS_BATCH_MAX_SIZE` (100).
- **`app/public_live.py`** (new). One grouped query for the latest log of every active trip, plus a shared cache. The TTL is `PUBLIC_ROUTE_CACHE_TTL_SECONDS` (default 3; 0 turns caching off), with one computation even under simultaneous misses.
  - The cache is bounded, because the route id is a public path parameter. Each store drops expired entries and idle locks, and at most 64 routes are cached at once. Beyond that a route is computed uncached, which is what every request cost before P0.
- **No database schema change.**

### Frontend
- **`services/gpsUploadQueue.js`** (new). Batched, paced uploader:
  - At most one batch per 5 s.
  - On 429, waits the Retry-After time (or 60 s when absent).
  - On 5xx, 408, network errors or 401, exponential backoff with jitter, from 2 s up to a 60 s cap.
  - Sends nothing while offline.
  - Rejected or conflicting points move to `gps_failed_<trip>` in local storage and are never retried.
  - Only points the server confirmed are removed from the queue.
  - Falls back to `POST /log/` against a backend that doesn't have `/log/batch` yet.
- **`utils/seqCounter.js`** (new). `client_seq` is persisted per trip, fixing the data-loss bug described below.
- **`Recording.jsx`** uses the uploader and the counter.
  - Live points go straight to the queue while uploads are paused or the browser is offline.
  - End Trip and the manual retry drain the queue in paced batches.
- **Stale responses (P0-6):** `utils/latestRequest.js` aborts the previous request and makes sure only the latest one updates the screen. Used in Evaluate, Pipeline, Sensitivity, AnalyticsEngine (Analyze, DBSCAN re-run, aggregate, compare) and TripMap.
- **Overview** reads the shared `useCorridorAnalytics` hook. Trip selection moved to `utils/corridorSelection.js`, and the hook and Overview now use that single definition.
- **`/admin/trips`** is shared through `utils/sharedRequest.js`, with 30 s reuse. Explicit Refresh forces a re-read, and delete or import drops the shared copy.
- **TripMap** fetches `quality=all` once per trip and filters in the browser (`utils/logQuality.js`).
- **PublicDashboard** polls through `utils/visibilityPoller.js`.
- **`package.json`** gained `"test": "node --test \"src/**/*.test.js\""`. No dependency was added.

## Behaviour questions you asked

- **Duplicate GPS records on retry.** Not possible for batch uploads: each record is checked against stored `(trip_id, client_seq)` and against earlier records in the same batch. A concurrent race falls back to per-row commits, and the unique rule turns a second insert into `duplicate`. A reused sequence number with *different* readings returns `conflict` and is never merged silently. *Caveat:* production may not have the unique index (see concerns), so a truly simultaneous double upload is guarded only by the application-level check there.
- **After a 429.** The client reads `Retry-After` (seconds or HTTP date, at least 1 s and at most 10 min, 60 s when missing) and makes no GPS request until then. That includes live ticks, which go straight to the queue. A later success doesn't cut the pause short.
- **Multiple clients behind one IP.** Yes, each is limited independently for GPS. Separate users get separate buckets, and so do two devices on the same account, up to the per-user ceiling (test-verified). The other endpoints (analytics, login) are still keyed by IP.

## Analytical equivalence

| Check | Result |
|---|---|
| DBSCAN, demand tiers, load factor, time periods, clusters, hotspot coordinates, field-stop association, canonical stops | **No code change.** `git diff` on `app/analytics/`, `app/models/`, `stop_zone_routes.py` and `ml_random_forest.py` is empty. In `analytics_routes.py` only the limiter import line changed, and every limit string is identical. |
| Corridor request from Overview | Same trip ids, order and parameters as the old Overview code, across 9 direction × range combinations (`utils.test.js`, which keeps the old Overview logic verbatim as a reference) |
| TripMap clusters | Same `GET /run-all?eps_m=50&min_samples=5` as before, now issued once per trip |
| TripMap quality filter | The browser filter applied to the real `quality=all` response equals the real `good` and `poor` responses exactly, in set and order (shared fixture; backend test plus frontend test) |
| TripMap stats | Same formulas, still computed from the logs on screen |
| Public live route | Grouped-query output equals a verbatim copy of the old per-trip implementation across 5 route-id spellings. Ties on an identical latest timestamp now pick the highest row id; before, the database chose arbitrarily. |
| Batch vs single storage | Every stored field is identical for 16 payloads covering GOOD, ACCEPTABLE, POOR, out-of-corridor, over-capacity and reconnect-stamp cases |

## Tests

| Suite | Before | After |
|---|---:|---:|
| Backend (`pytest`) | 256 | **298 passed** (+42) |
| Frontend (`node --test`) | 0 | **35 passed** |
| Frontend production build | – | passes |
| ESLint on changed files | – | no new problems. The 9 remaining were all present at HEAD. |

**New backend tests (42):**
- `test_gps_batch.py` (13): valid, invalid, partial, oversized, duplicate batch, lost response, partial failure retry, no double insert, in-batch repeat, conflict, concurrent race.
- `test_rate_limit.py` (13): identity order, forged token, under and over the limit, 429 with Retry-After, shared IP, two devices, window reset, countdown, disable switch, fallback, per-user ceiling against device-header rotation, ceiling identity.
- `test_public_live.py` (14): equivalence ×5, constant query count, TTL hit and expiry, per-route keys, TTL 0, coalescing, no DB session on a hit, bounded under 1,000 made-up route ids, expired entries freed, full cache still answers.
- `test_logs_quality_filter.py` (2).

**New frontend tests (35):**
- `gpsUploadQueue.test.js` (22): batching, pacing, 429 and Retry-After, backoff, offline, permanent failures, fallback, drain.
- `utils.test.js` (13): stale responses, abort, hidden tab, quality filter, Overview selection, shared request, sequence counter.

## Unresolved concerns

1. **Methodology: queued points carry their upload time as `timestamp`.** This was already true before P0. The analytics (DBSCAN velocity gate, time periods) use the server receive time, so any point that waited in the offline queue is timed at its upload, not at its capture. `gps_timestamp` holds the capture time.
   - P0 keeps the existing behaviour: per-record receive time, microseconds apart in a batch, where the old serial flush left milliseconds apart.
   - It also keeps live points unbatched for this reason.
   - Whether queued points should use `gps_timestamp` is a methodology decision for you.
2. **Data loss before this fix.** Reloading the recording screen mid-trip used to restart `client_seq` at 1. `POST /log/` then returned the stored row for each reused number, and the new reading was dropped. Past trips may be affected. Gaps between `gps_timestamp` and the sequence numbers would show it. Not investigated: that needs the database.
3. **The unique `(trip_id, client_seq)` index exists only as a local migration** and isn't applied in production. Applying it is a database change, so it needs your approval.
4. **Rate-limit counters are in memory, per process.** That's fine for one uvicorn process. Several workers would each count separately.
5. **The IP fallback still needs `--proxy-headers`** at deploy time to see the real client IP. GPS no longer depends on it; the other endpoints still do.
6. **Points that fail for good** are kept on the device in `gps_failed_<trip>`. They're visible in the debug log only, with no admin view yet.
7. **No component-level or browser tests.** The logic modules are tested; the pages weren't run against a live backend.
8. **`/admin/action-items` N+1** (a P0 item in the audit) isn't done yet, because your P0 list made it optional. It's still pending, with its equivalence test.
