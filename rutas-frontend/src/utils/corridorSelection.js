/**
 * Which completed trips a corridor view sends to /analytics/merged/run-all.
 *
 * One definition, used by useCorridorAnalytics (and so by every admin page
 * that reads it, Overview included). The trip ids, their order and the
 * truncation are part of the merged request, so two pages that disagreed here
 * would compute different corridors from the same filters.
 */
export const MERGED_TRIP_LIMIT = 50;

function startMs(t) {
  return Date.parse(t.start_time + (t.start_time?.endsWith("Z") ? "" : "Z"));
}

/** range: "ALL" or a number of days as a string ("7", "30"). */
export function selectCorridorTrips(trips, { direction = "ALL", range = "ALL", nowMs }) {
  const completed = trips.filter((t) => t.status === "COMPLETED");
  const days = range === "ALL" ? null : Number(range);
  let selected = completed;
  if (direction !== "ALL") selected = selected.filter((t) => t.direction === direction);
  if (days) {
    const cutoff = nowMs - days * 86400000;
    selected = selected.filter((t) => {
      const ms = startMs(t);
      return Number.isFinite(ms) && ms >= cutoff;
    });
  }
  const sentTrips = selected.slice(0, MERGED_TRIP_LIMIT);
  return {
    completed,
    selected,
    sentTrips,
    truncated: selected.length > sentTrips.length,
    sentIds: sentTrips.map((t) => t.trip_id).join(","),
  };
}
