# API performance baseline

**Date:** 2026-11-28 · Status: **partial**. This file records only measured values.

## What could and could not be measured

| Item | Status |
|---|---|
| End-to-end endpoint latency, initial dashboard load, total transferred bytes, map render time | **Not measured.** `rutasmart-backend/.env` points at `localhost:5432/rutasmart_db`, and no PostgreSQL server is running or installed on this machine. I deliberately didn't use the production database. |
| CPU cost of the analytics pipeline | **Measured**, in process, with the real code (below) |
| Response payload sizes for the real response shapes | **Measured** for the cluster list and `/logs` (below) |
| Requests per page on mount | **Counted from the code** in [API_PERFORMANCE_AUDIT.md §3](API_PERFORMANCE_AUDIT.md). That is a static trace, not a network capture. |
| Backend test suite | **256 passed** (`.venv`, `pytest -q`, 10.4 s) |

## Compute-only measurements

**Method**
- **Script:** `bench_baseline.py`, run with `rutasmart-backend/.venv` and Python's isolated mode. It calls `app.analytics.algorithms` directly, with no database and no network.
- **Input:** the 35,326 real coordinates in `rutasmart-backend/data/labeled_gps_logs.csv`.
- **Substitutions:** that file has no occupancy, accuracy or timestamp columns, so I used occupancy 10, accuracy 10 m, and timestamps 3 s apart in file order.
- **Effect of the substitutions:** the velocity gate excluded 21,006 points and passed 14,320 to DBSCAN, which may differ from real trips. Treat these figures as order-of-magnitude CPU cost, not endpoint latency.
- **Repetition:** 3 runs each. I report the median.

| Operation (real RutaSmart function) | Points | Median |
|---|---:|---:|
| `run_dbscan` eps 50, min 5 (run-all default) | 35,326 | **223 ms** (first run 2,544 ms, one-off import and warm-up) |
| `run_dbscan` eps 30, min 20 (publish / preview) | 35,326 | 228 ms |
| `run_dbscan` eps 50, min 5, half the dataset (one direction) | 17,663 | 108 ms |
| `run_dbscan` eps 50, min 5, one trip | 1,700 | 24 ms |
| `gps_quality_summary` | 35,326 | 6 ms |
| load factor (overall + by period) | 35,326 | 89 ms |
| demand + time distributions | 35,326 | 53 ms |

Implications, read from these measurements:
- **CPU:** a merged run-all over the whole committed dataset needs about **0.37 s** (223 + 89 + 53 + 6 ms).
- **Sensitivity:** it runs 24 DBSCANs, which is roughly 24 × 24 ms ≈ 0.6 s CPU for one trip.
- **Where the remaining time goes:** whatever an endpoint takes beyond these figures is database fetch, ORM hydration and network. Measuring that needs a database.
- **Concurrency:** these are sync endpoints on a threadpool with a 10-connection pool, so 20 concurrent merged requests would queue on connections and CPU. That is the case plan item P1-3 addresses.

## Payload sizes (JSON, real response shapes)

| Payload | Records | Bytes |
|---|---:|---:|
| DBSCAN cluster list, eps 50 / min 5 | 36 clusters | 11,271 B (11 KB) |
| `/analytics/{id}/logs`, one trip | 1,700 | 193,386 B (189 KB) |
| `/analytics/{id}/logs` shape, hypothetically all records | 35,326 | 4,019,183 B (3.9 MB) |

No endpoint sends the whole dataset as raw logs. The last row shows what that would cost if one did.

## To complete this baseline (before any implementation)

1. Start a local PostgreSQL and restore a **copy** of the data. Never point at production.
2. Run the backend locally and open each admin page with DevTools → Network ("Disable cache"). Record request count, transferred KB, and the slowest request per page, using the pages listed in the audit §3.
3. Time each heavy endpoint 5 times with `curl -w "%{time_total} %{size_download}"`, using the same parameters every time.
4. Run `EXPLAIN (ANALYZE, BUFFERS)` for the three queries named in the database audit.
5. Record the results here. `API_PERFORMANCE_RESULTS.md` will repeat the same steps after the changes.
