/**
 * Filter and order stop-area findings for a list view. Findings arrive
 * ranked by distinct trips (stopAreaFindings); "load" re-orders by mean
 * occupancy, ties broken by trips. kind: "all" | "verified" | "inferred".
 */
export function viewStopAreas(findings, { kind = "all", sort = "trips" } = {}) {
  const rows = (findings ?? []).filter((f) =>
    kind === "all" || (kind === "verified" ? f.verified : !f.verified));
  if (sort !== "load") return rows;
  return [...rows].sort((a, b) =>
    (b.meanLoad ?? -1) - (a.meanLoad ?? -1) || (b.trips ?? 0) - (a.trips ?? 0));
}
