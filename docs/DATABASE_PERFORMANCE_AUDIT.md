# Database performance audit

**Date:** 2026-11-28 · Read-only. No schema, index or query was changed.

**Stack:** PostgreSQL through SQLAlchemy 2.0 ORM (psycopg2), with a pool of 5 + 5 overflow. **No PostGIS.** Coordinates are plain `Float` columns and every distance is a Python Haversine. I couldn't run `EXPLAIN` because no database was reachable during the audit (see the baseline document), so the costs below are reasoned from the query shapes, not measured.

## Tables and indexes (from the models)

| Table | Indexes today |
|---|---|
| `gps_logs` | PK `id`; unique `log_id`; `idx_trip_id (trip_id)`; `idx_device_id (device_id)`. The unique `(trip_id, client_seq)` index exists as a migration script that is **local only and not applied in production**. |
| `trips` | PK `trip_id`; `idx_status (status)` |
| `published_stop_zones` | PK; `route_id`; `direction` |
| `users` | PK; `role`; unique `email`; unique `employee_id` |

## Query patterns, endpoint by endpoint

| Endpoint | Query shape | Problem | Proposed fix (implementation only) |
|---|---|---|---|
| `GET /public/route/{id}` (polled every 5 s per viewer) | 1 query for active trips, then **1 `ORDER BY timestamp DESC LIMIT 1` per active trip** | N+1. Each per-trip query uses `idx_trip_id` but then sorts that trip's rows. | One query: `SELECT DISTINCT ON (trip_id) … ORDER BY trip_id, timestamp DESC`, or a window function. A `(trip_id, timestamp)` index turns each lookup into an index seek. |
| `GET /admin/action-items` | For every zone × trip-day × trip: a bounding-box query `LIMIT 50` (`stop_zone_routes.py:687`) | **Nested N+1.** About Z·D·T round trips; the comments on `recommendations` (the same pattern before it was fixed) put it at ~146 round trips. | The bulk load `recommendations` already uses: one query for (trip_id, lat, lon) over the trips in scope, then the same bounding box and Haversine in memory. The existing comment explains why dropping the `LIMIT 50` can't change the result. |
| `POST publish-stops`, `GET preview-stops` | For every completed trip in the direction: a full ORM `SELECT gps_logs WHERE trip_id = ?` | N+1 over trips, and full ORM row hydration | One `trip_id IN (…) ORDER BY trip_id, timestamp` query, the same as `_fetch_points_bulk`. Select only the columns `GPSPoint` needs. |
| `GET /public/route/{id}/path` (no caller) | `count()` per trip, then one fetch | N+1 | Remove (needs approval), or a single `GROUP BY trip_id`. |
| `GET /analytics/merged/run-all`, `/merged/compare` | 2 queries (already bulk), but **full ORM entities** for every log of up to 50 trips | Hydrating tens of thousands of ORM objects with every column, when `_to_point` uses 8 | Select only those 8 columns (`db.query(GPSLog.log_id, GPSLog.latitude, …)`). The rows are identical, so the analytics don't change. |
| `GET /analytics/{id}/*` (per-trip) | `_get_completed_trip` + `_fetch_points` (full ORM, `ORDER BY timestamp`) | Sort per call; the same trip is reloaded by each endpoint | Same column projection. A `(trip_id, timestamp)` index makes the sort free. Server cache (plan P1-2) avoids reloading. |
| `GET /analytics/{id}/logs` | Full ORM select of one trip | Fine at ~1,700 rows | Column projection. The frontend filters quality itself (plan P0-4). |
| `GET /stop-zones/recommendations` | Already bulk (1 zones + 1 trips + 1 logs query) | CPU: O(zones × days × points) Python scan with a bounding-box check first | Server cache keyed by data version. The scan itself stays the same. |
| `GET /admin/aggregate` | One grouped aggregate over `gps_logs` for completed trips | Reads the whole table on each call | Server cache keyed by data version. |
| `GET /admin/stats` (unrouted caller) | 5 `COUNT`s + `SUM(occupancy_count)` over all of `gps_logs` | Full scans | Cache it or leave it. Not reachable from the routed UI. |
| `GET /admin/trips` | `ORDER BY start_time DESC LIMIT 100` | No `start_time` index, but `trips` is small | Nothing needed now. |
| `POST /log/` | Trip lookup by PK, then insert | Fine | The batch endpoint (plan P0-1) does one trip lookup per batch. |

## Things checked and found fine

- **`SELECT *`**: only through ORM entity loads. Covered by the column-projection item above.
- **Repeated geographic calculations**: `_attach_field_stops` computes cluster × field-stop Haversines (a few dozen × 150). That's negligible.
- **No PostGIS operations exist**, so there are no spatial indexes to tune.
- **No N+1 in the merged and per-trip analytics loaders.** `_fetch_points_bulk` already fixed that.

## Index proposal (documented only, not created)

| Index | Helps | Evidence | Risk |
|---|---|---|---|
| `CREATE INDEX CONCURRENTLY idx_gps_trip_ts ON gps_logs (trip_id, timestamp)` | every per-trip load (`ORDER BY timestamp`), the bulk loads (`ORDER BY trip_id, timestamp`), and the latest log per trip on the public endpoint | Every analytics loader filters on `trip_id` and sorts by `timestamp`. Today only `trip_id` is indexed. | Low. `CONCURRENTLY` avoids locking. It would make the single-column `idx_trip_id` redundant, but that should **stay** until the new index is proven. |

**Run `EXPLAIN (ANALYZE, BUFFERS)` on a local copy first** for the three heaviest queries:
- the `merged/run-all` bulk load
- the action-items bounding-box query
- the public latest-log query

Create the index only if those plans show a sort or scan cost worth removing. Production stays untouched until then.

## Pathological-query protection

There is no `statement_timeout` today. The proposal is `SET LOCAL statement_timeout` per analytics request, from an env var with a 60 s default. That's generous for these sizes: in-process compute for 35k points measured about 0.4 s. Cheap endpoints stay on the server default.
