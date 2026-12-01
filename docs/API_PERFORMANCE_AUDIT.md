# API performance audit

**Date:** 2026-11-28 · **Branch:** `feat/security-hardening` · **Scope:** read-only audit. No code was changed.

I traced every claim below from the code. File and line references are relative to the repo root. Measured numbers are in [API_PERFORMANCE_BASELINE.md](API_PERFORMANCE_BASELINE.md). This document has none of its own.

## 1. Architecture as it is

| Layer | What exists today |
|---|---|
| Frontend transport | One axios instance (`rutas-frontend/src/services/api.js`), plus raw `fetch` in 4 places. **No timeout** on axios. **No retry.** No AbortController except the health probe. |
| Frontend data layer | No React Query or SWR. Each page has its own `useEffect`. The **only shared cache** is `useCorridorAnalytics.fetchMerged`: an in-memory map, sessionStorage, a 120 s TTL and shared in-flight requests, for `/analytics/merged/run-all` only. |
| Backend | FastAPI, sync endpoints (run in the threadpool), SQLAlchemy 2.0 ORM, PostgreSQL. **PostGIS is not used.** All geometry is Haversine in Python. |
| DB pool | `pool_size=5, max_overflow=5` → at most **10 connections** (`app/database.py`). Default `pool_timeout` is 30 s. |
| Rate limiting | `slowapi` 0.1.10. There are **five separate `Limiter` instances** (main, analytics, auth, gps, trip), each with in-memory storage, keyed by `get_remote_address`. There are no default limits, so any endpoint without a decorator is unlimited. `headers_enabled` is off, so a 429 carries **no `Retry-After` header**. |
| Server cache | **None.** No `lru_cache`, no TTL cache, no Redis. |
| External APIs | **None at runtime.** `app/analytics/geocode_stops.py:217` (Nominatim, 15 s timeout) is an offline script and isn't imported by any route. `tools/geocoder` is offline too. |
| Deploy start | `uvicorn app.main:app --host 0.0.0.0 --port $PORT` (`nixpacks.toml`) runs **without `--proxy-headers`**. |

## 2. Endpoint inventory (42 endpoints)

The Frequency column lists what triggers each call. DB cost is Low (one small query), Med (aggregate over `gps_logs`), High (loads every GPS row for N trips, then runs DBSCAN) or **N+1** (one query per item).

| Endpoint | Method | Frontend caller | Frequency | DB cost | Ext. API | Cacheable | Duplicate risk | Pri |
|---|---|---|---|---|---|---|---|---|
| `/` | GET | `hooks/useBackendHealth.js:33` (Recording) | every 30 s while recording | none | no | n/a | low | – |
| `/public/route/{id}` | GET | `PassengerPage.jsx:77` | **every 5 s per open passenger tab**, also while the tab is hidden | **N+1**: 1 + one "last log" query per active trip (`main.py:221`) | no | yes, 2–5 s, shared by every viewer | **high**: identical for every viewer | **P0** |
| `/public/route/{id}/stop-zones` | GET | `PassengerStopMap.jsx:334` | on mount and on each direction toggle, no abort | Low | no | yes, until next publish | med: re-fetched on every toggle back | P1 |
| `/public/route/{id}/path` | GET | **none**; `PassengerStopMap.jsx:4` says it is no longer fetched | – | **N+1** `count()` per trip | no | yes | – | P2 (dead) |
| `/log/` | POST | `Recording.jsx:360` (live), `Recording.jsx:207` (queue flush) | **every 3 s per device**, plus an **unpaced flush of the whole queue every tick** | Low (trip lookup + insert) | no | no | **high: see §4.1** | **P0** |
| `/trip/start-trip` | POST | `TripSetup.jsx:58` | explicit | Low | no | no | low | – |
| `/trip/end-trip/{id}` | POST | `Recording.jsx:441` | explicit, 3 attempts (0/2/5 s) | Low | no | no | low | – |
| `/trip/export/{id}` | GET | AdminTrips, AdminExport, SavedTrips, TripSummary | explicit | Med (all logs of 1 trip) | no | yes | low | P2 |
| `/auth/login/admin`, `/auth/login/conductor` | POST | `Login.jsx:33,35` | explicit | Low + bcrypt | no | **never** | – | – |
| `/auth/create` | POST | AdminConductors, Signup | explicit | Low | no | never | – | – |
| `/auth/seed` | POST | `seedUsers` wrapper, **no caller** | – | Low | no | never | – | – |
| `/auth/conductors` | GET | `AdminConductors.jsx:17` | mount | Low | no | short | low | – |
| `/admin/trips` | GET | useCorridorAnalytics, AdminOverview, AdminTrips, AnalyticsEngine, Evaluate, Export, Overlap, Pipeline, Sensitivity | **on every admin page mount, never cached** | Low (100 rows) | no | yes, short TTL, invalidate on trip end/import/delete | **high: fetched on 10 pages, twice on `/admin/trips`** | P1 |
| `/admin/stats` | GET | only `AdminDashboard.jsx` (**unrouted**) | – | Med (5 counts + full SUM over `gps_logs`) | no | yes | – | P2 (dead) |
| `/admin/aggregate` | GET | AdminTrips, AdminResearch (+ unrouted AdminDashboard) | mount | Med (one grouped aggregate) | no | yes, until data changes | med | P1 |
| `/admin/trip/{id}` | DELETE | AdminTrips | explicit | Low | no | never | – | – |
| `/admin/import` | POST | AdminTrips | explicit | High (bulk insert) | no | never | – | – |
| `/admin/clean-stale-trips` | POST | **no caller** | – | Med | no | never | – | – |
| `/analytics/merged/run-all` | GET | `useCorridorAnalytics.js:125` (cached), **`AdminOverview.jsx:213` (uncached)**, AnalyticsEngine (via cache) | page mount and filter change | **High**: every log for up to 50 trips, plus DBSCAN and aggregates | no | **yes**: deterministic for (trip ids, eps, min_samples, data version) | **high: Overview skips the cache** | **P0** |
| `/analytics/merged/compare` | GET | AdminResearch, AnalyticsEngine | explicit button | **High ×3** (three DBSCAN variants + evaluation) | no | yes | low | P1 |
| `/analytics/{id}/run-all` | GET | AnalyticsEngine (button), **`TripMap.jsx:335`** | TripMap: **mount and every quality-filter toggle** | High (1 trip) | no | yes | **high: the filter doesn't affect this result** | **P0** |
| `/analytics/{id}/logs` | GET | `TripMap.jsx:343` | mount and every quality toggle | Med (1 trip, ~189 KB) | no | yes | med: the subsets could be filtered client-side | P1 |
| `/analytics/{id}/pipeline` | GET | AdminPipeline | **every trip-select change, no stale guard** | High | no | yes | med | P1 |
| `/analytics/{id}/sensitivity` | GET | AdminSensitivity (+ unused `runSensitivity` wrapper) | **every trip-select change, no stale guard**; limit 5/min | **High ×24** (6×4 DBSCAN grid) | no | yes | med | P1 |
| `/analytics/{id}/evaluate` | GET | AdminEvaluate, AnalyticsEngine compare | **every trip-select change, no stale guard**; limit 5/min | High | no | yes | med | P1 |
| `/analytics/{id}/dbscan`, `/dbscan-kalman`, `/wdbscan` | GET | AnalyticsEngine (button / re-run) | explicit | High | no | yes | low | P2 |
| `/analytics/{id}/quality`, `/load-factor`, `/demand`, `/time` | GET | **no caller** (run-all returns all four) | – | Med | no | yes | – | – |
| `/analytics/overlap/{a}/{b}` | GET | AdminOverlap | explicit | High (2 trips) | no | yes | low | P2 |
| `/admin/route/{r}/publish-stops` | POST | StopZonePublishPreview (both directions in parallel) | explicit | **High + N+1** (one log query per trip, `stop_zone_routes.py:115`) | no | never; it **invalidates** zones | low | P1 |
| `/admin/route/{r}/preview-stops` | GET | `StopZonePublishPreview.jsx:266` ×2 directions | each time the preview opens | **High + N+1** (`stop_zone_routes.py:255`) | no | yes, until data changes | med | P1 |
| `/admin/route/{r}/published-stops` | GET | `StopZonePublishPreview.jsx:265` ×2 | on preview open | Low | no | yes, until publish | low | – |
| `/stop-zones/recommendations` | GET | AdminOverview ×2 dirs (**mount**), AdminDemandHotspots (zones tab), StopZoneManagement ×2 | mount | High (already one bulk query, plus an O(zones × points) Python scan) | no | yes, until publish or new trips | **med: Overview fetches both directions just to show two counts** | P1 |
| `/admin/action-items` | GET | `StopZoneManagement.jsx:38` (`/admin/zones`) | mount | **N+1 nested**: one bbox query per (zone × day × trip) (`stop_zone_routes.py:687`) | no | yes | low | **P0 (DB)** |
| `/api/clusters/ml-status` | GET | AdminResearch | mount | none (file read) | no | yes | low | – |
| `/api/clusters/ml-random-forest` | POST | wrapper only, **no caller** | – | High | no | no | – | – |
| `/api/clusters/ml-optimized` | POST | **no caller** | – | High | no | no | – | – |

Totals:
- **42 backend endpoints**, excluding `/docs` and `/openapi.json`.
- **9 have no frontend caller.** Four are the per-metric analytics endpoints that run-all already covers. The others are `seed`, `clean-stale-trips`, `ml-random-forest`, `ml-optimized`, and `public/path`; `/admin/stats` is reachable only from unrouted code.

## 3. Frontend call sites

There are **66 call sites in total**. **55** are in routed code, including three through aliased imports: `startTripAPI`, `endTripAPI`, and `fetchMergedCorridor` in AnalyticsEngine. **11** are in `pages/AdminDashboard.jsx`, which no route imports (dead code, along with its `.bak` copies).

What each routed page fires when it opens, before the user interacts (production build, no StrictMode):

| Page | Requests on mount | Notes |
|---|---|---|
| `/admin/overview` | `/admin/trips`, `recommendations` MR, `recommendations` RM, **`merged/run-all` (uncached)** | 4. The two most expensive calls in the app, only to show a count and the headline figures. |
| `/admin/map` | `/admin/trips`, `merged/run-all` (direction = MR, so its own cache key) | 2. The zones tab adds `recommendations` lazily. |
| `/admin/demand` | `/admin/trips`, `merged/run-all` (cached, ALL) | 2 |
| `/admin/trips` | `/admin/trips` **×2** (page + hook), `/admin/aggregate`, `merged/run-all` (cached) | 4 |
| `/admin/stop-zones` | `/admin/trips`, `merged/run-all` (cached) | 2. Opening the preview adds 4 more (2 `published-stops` + 2 `preview-stops`). |
| `/admin/zones` | `action-items`, `recommendations` ×2 | 3. All heavy. |
| `/admin/research` | `/admin/aggregate`, `ml-status`, `/admin/trips`, `merged/run-all` (cached) | 4 |
| `/admin/evaluate` · `/pipeline` · `/sensitivity` | `/admin/trips`, then the heavy call for the first trip automatically | 2 each |
| `/admin/export` · `/overlap` · `/conductors` | 1 | – |
| `/analytics` | `/admin/trips` | heavy calls only on a button |
| `/route/:id` (public) | `/public/route/{id}` every 5 s, `stop-zones` | polling never pauses |
| `/record` (conductor) | `POST /log/` every 3 s, health `GET /` every 30 s | – |

Walking the admin pages Overview → Map → Demand → Trips → Research:
- **`/admin/trips` is fetched 6 times.**
- **`merged/run-all` is fetched 2 times.** One comes from Overview, which bypasses the cache; the other is the MR-only key on Map. The ALL result is computed only once, but Overview recomputes it anyway.
- Under React StrictMode in dev, every mount effect runs twice. Overview's uncached call therefore fires **twice**, against a **5/min** limit.

## 4. Findings

### 4.1 GPS logging can produce a 429 storm (P0, affects data collection)

- **Load:** `Recording.jsx:330` posts every 3 s, which is 20 requests a minute per device. `/log/` is limited to **30/min per IP** (`gps_routes.py:22`).
- **Flush behaviour:** `flushQueue()` (`Recording.jsx:188`) sends **every queued log back to back, with no pacing**. It runs after every tick and treats a 429 like any other failure: the log goes back in the queue, and the whole queue is tried again 3 s later.
  - After a 10-minute signal loss (~200 queued logs), the flush hits the limit within seconds.
  - From then on every tick sends the whole queue and gets ~200 refusals. The queue drains at about 10 logs a minute while the server fields a constant stream of 429s.
- **Shared IP (suspected):** behind the hosting proxy, uvicorn runs without `--proxy-headers`, so `get_remote_address` is likely the proxy's address. That would put **all conductors in one 30/min bucket**: two jeepneys recording at the same time already exceed it. *Verify in the deploy logs before relying on this.* Mobile carrier NAT has the same effect even with proxy headers.

### 4.2 Duplicate and avoidable requests

1. **`AdminOverview.jsx:213`** re-implements `useCorridorAnalytics` and calls `runMergedAll` directly, skipping the cache and the in-flight sharing. This is the most expensive endpoint and it is limited to 5/min.
2. **`TripMap.jsx:335-403`**: the effect depends on `[tripId, qualFilter]`, so toggling all/good/poor re-runs **`/{id}/run-all` (DBSCAN)** even though that result doesn't depend on the filter. It also re-fetches `/logs`, but the good and poor sets are subsets of "all" and could be filtered client-side with identical results.
3. **`/admin/trips`** is fetched on 10 pages and never shared. The Trips page fetches it twice (page and hook).
4. **`recommendations`** for both directions fires on Overview mount just to display two zone counts.
5. **StrictMode** doubles every mount request in dev. Production isn't affected, but it eats the dev rate limits.

### 4.3 Stale-response races (no cancellation)

- `AdminEvaluate.jsx`, `AdminPipeline.jsx` and `AdminSensitivity.jsx` re-fetch on every trip-select change with **no `cancelled` flag and no abort**. Selecting trip A, then B, can show A's result under B.
  - These are 5–20/min endpoints, so stepping through trips also hits the 429s.
- `AnalyticsEngine.runAnalysis` has no request token either. Clicking Analyze for A, then B, can land A last.
- `PassengerStopMap.jsx` has a `dead` flag (safe) but doesn't abort, so the superseded request still runs on the server.
- The pages that use `let cancelled` (the corridor hook, Overview, Map, Export) are safe from stale writes but still let the superseded request finish on the server.

### 4.4 Debouncing

None of today's inputs needs a debounce:
- **Selects** (direction, range, trip, day) fire once per change.
- **Heavy runs** (Analyze, Compare, eps/minPts re-run) sit behind buttons.
- **The trip-ID text input** in AnalyticsEngine deliberately doesn't trigger a fetch (`AnalyticsEngine.jsx:508`).

The real problem is **cancellation, not debounce**: rapid select changes on Evaluate, Pipeline and Sensitivity each start an expensive call. Adding a 300 ms debounce there is still reasonable, because each change triggers DBSCAN.

### 4.5 Retry and timeout

- **Retry.** Only `end-trip` retries (0/2/5 s, and it skips 4xx correctly), plus the GPS queue's implicit retry every tick, which also retries 429 without backoff. Nothing reads `Retry-After`, and the backend doesn't send it.
- **Frontend timeout.** No timeout on axios. Only the health probe aborts, at 5 s. A hung request leaves a spinner forever.
- **Backend timeout.** No `statement_timeout` on the database. A request waiting for a pool connection fails after 30 s (pool default). There are no runtime external calls, so no external timeouts are needed.

### 4.6 Response size

- **No endpoint sends merged raw GPS to the browser.** `merged/run-all` returns summaries plus clusters, about 11 KB for the cluster list (measured).
- The largest raw payload is `/{id}/logs` for **one** trip: about **189 KB for 1,700 records** (measured). That's acceptable. Filtering client-side would stop it being re-downloaded on every toggle.
- `/public/route/{id}` is small, but each passenger re-downloads it every 5 s.

### 4.7 Frontend rendering

These come from reading the code, not from profiling:
- `TripMap` derives its stats with several `raw.filter` passes inside the fetch callback, which runs once per load (fine).
- `useCorridorAnalytics` memoises its derived values correctly.
- No hotspot naming or Haversine runs during render on the frontend. Field-stop matching is done server-side per request inside the analytics endpoints, before the response is sent.
- I found **no render-path problem worth changing** without a profiler trace.

## 5. Proposed optimisation plan (awaiting approval)

Principle: fix measured or traced bottlenecks only. **No new dependencies.** React Query isn't needed because one small fetch helper covers this app. Redis isn't needed for a single process.

### P0: correctness, data collection and duplicate heavy calls

| # | Change | Files | Why |
|---|---|---|---|
| P0-1 | **GPS queue: batch upload and pacing.** Add `POST /log/batch` (≤100 logs, same validation, same `(trip_id, client_seq)` idempotency). The flush then sends one request per chunk, stops on 429 and honours `Retry-After`. | `gps_routes.py`, `api.js`, `Recording.jsx`, tests | Removes the 429 storm. An outage then drains in a few requests instead of hundreds. |
| P0-2 | **Rate-limit key for GPS logging: authenticated user or device instead of IP.** Turn on slowapi `headers_enabled` so 429s carry `Retry-After`. Document `--proxy-headers` for the deploy step, without changing deployment now. | `gps_routes.py`, `main.py`, `security.py` (read token) | Stops conductors sharing one bucket. |
| P0-3 | **Overview uses `useCorridorAnalytics`** instead of its own `runMergedAll`. | `AdminOverview.jsx` | One merged computation shared across all pages. |
| P0-4 | **TripMap: run-all depends only on `tripId`.** Fetch `/logs?quality=all` once and filter in memory. | `TripMap.jsx` | Stops re-running DBSCAN on a display toggle. |
| P0-5 | **Stale guards and abort** on Evaluate, Pipeline, Sensitivity and AnalyticsEngine runs. | 4 pages, `api.js` (`signal` passthrough) | Fixes the wrong-result-shown race. |
| P0-6 | **`/admin/action-items`: load each trip's logs once** (the same bulk pattern `recommendations` already uses). | `stop_zone_routes.py` | Removes the zone × day × trip query explosion. The output must be identical; prove it with an equivalence test. |
| P0-7 | **`/public/route/{id}`: one query for the latest log of every active trip** (`DISTINCT ON` / window function), plus a 3 s shared in-process cache. Pause polling while the tab is hidden. | `main.py`, `PassengerPage.jsx` | Most frequent request in the system, and it is N+1. |

### P1: shared caching, consistency, timeouts

| # | Change | Why |
|---|---|---|
| P1-1 | Small `apiCache` helper in `api.js`: in-flight dedupe plus TTL by stable string key (e.g. `trips:list`, `recs:MR-001:MALANDAY-RECTO`). Use it for `/admin/trips`, `aggregate`, `recommendations`, `ml-status`, `published-stops`, `stop-zones`. Invalidate on trip delete, import and publish. | Removes the 10× trips refetch. No dependency. |
| P1-2 | Server-side TTL cache (dictionary + lock, in process) for `merged/run-all`, `merged/compare`, per-trip run-all/evaluate/sensitivity/pipeline, `recommendations`, `preview-stops`. The **key includes every parameter plus a data version**: `max(gps_logs.id)`, trip count and `max(trips.end_time)`, so any new log, trip end, import or delete changes the key. TTL comes from an env var. Publish clears the zone keys. | Identical requests skip DB and CPU. Stale results are impossible once the data changes. |
| P1-3 | Request coalescing: concurrent identical cache misses wait on a single computation. Plus a **small semaphore (env, default 2) around DBSCAN-heavy work only.** | The 10-connection pool and threadpool can't run 20 heavy merges at once. Cheap endpoints are untouched. |
| P1-4 | Axios default timeout: 30 s generally, 120 s for analytics. Clear error and retry UI. | No request hangs forever. |
| P1-5 | Retry wrapper for **GET only** on 408/429/502/503/504 and network errors: 3 attempts, exponential backoff with jitter, honours `Retry-After`. Never retries 4xx or POSTs, except P0-1's idempotent batch. | Matches the retry policy you specified. |
| P1-6 | Rate limits from env (`API_RATE_LIMIT_ENABLED`, `API_RATE_LIMIT_PER_MINUTE`, `ANALYTICS_RATE_LIMIT_PER_MINUTE`, `HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE`). Today's values stay as the defaults. Add limits to the currently unlimited heavy endpoints (`recommendations`, `action-items`, `preview-stops`, `aggregate`, `public/route`). | Configurable, and protects the gaps. |
| P1-7 | `publish-stops` and `preview-stops`: bulk log load instead of per trip. | N+1 removal. Same points, same order. |
| P1-8 | Overview zone counts from `published-stops` (cheap) instead of `recommendations` ×2. | Avoids two heavy calls for two numbers. |

### P2: observability, cleanup, documented-only

- **P2-1 Request logging.** Middleware writing `method path status duration_ms cache=HIT|MISS req_id`, with no query strings for auth routes, no headers and no bodies. Add an `X-Request-ID` response header.
- **P2-2 Database protection.** `statement_timeout` per session (env, default 60 s), applied to analytics sessions only.
- **P2-3 Indexes, documented first and not created.** Composite `gps_logs(trip_id, timestamp)` (see [DATABASE_PERFORMANCE_AUDIT.md](DATABASE_PERFORMANCE_AUDIT.md)).
- **P2-4 Dead code.** Remove or mark the unrouted `AdminDashboard.jsx` and the `.bak` files, and the uncalled `/public/route/{id}/path`. Each removal **needs your approval**.
- **P2-5 Progressive loading.** Overview currently waits on `run-all` for its headline block. With P0-3 and P1-8 every card already loads independently. Add per-card error and retry where a card currently fails silently.

### Not proposed

- **React Query.** It would add a dependency, and the helper in P1-1 covers about 10 keys.
- **Redis.** The app runs as one process at thesis scale.
- **Debouncing selects.** They fire once per change. Cancellation (P0-5) addresses the real problem.
- **PostGIS migration.** Not needed: the spatial work is a few thousand Haversine evaluations.
- **Any change to DBSCAN parameters, demand tiers, load factor or canonical stops.**

### Safety net for every change

- **Before and after:** an equivalence test captures responses from `merged/run-all`, run-all, `recommendations`, `action-items`, `preview-stops` and `public/route` on a fixture database, and asserts byte-identical analytical fields after the change.
- **Existing tests:** all 256 backend tests must keep passing (they pass today).
- **New tests:** the rate-limit, cache, dedupe, cancellation, retry and hotspot tests listed in the request.
