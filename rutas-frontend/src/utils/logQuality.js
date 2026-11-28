/**
 * Quality filter for raw trip logs, applied in the browser.
 *
 * Mirrors GET /analytics/{trip_id}/logs?quality=… exactly:
 *   all   every log
 *   good  GOOD and ACCEPTABLE
 *   poor  POOR
 * The endpoint orders by timestamp before filtering, so filtering the "all"
 * response preserves that order. logQuality.test.js checks this against real
 * endpoint output captured by rutasmart-backend/tests/test_logs_quality_filter.py.
 */
export const QUALITY_FILTERS = {
  all: null,
  good: new Set(["GOOD", "ACCEPTABLE"]),
  poor: new Set(["POOR"]),
};

export function filterLogsByQuality(logs, quality = "all") {
  const allowed = QUALITY_FILTERS[quality];
  if (!allowed) return logs;
  return logs.filter((l) => allowed.has(l.quality));
}
