/* Shared, pure helpers for the Single Trip and By Day (whole-day) maps.
 *
 * Both maps draw the same things the same way: the actual recorded GPS
 * positions (never snapped to the corridor), the DBSCAN centroids exactly as
 * returned (never moved to a stop), the verified canonical stops of the
 * selected direction, and hotspot names from hotspotLabel(). Naming lives in
 * the backend; these helpers only select and group data.
 */
export const MR = "MALANDAY-RECTO";
export const RM = "RECTO-MALANDAY";
export const DIRECTION_OPTIONS = [
  { value: MR, label: "Malanday → Recto" },
  { value: RM, label: "Recto → Malanday" },
];

/** The trip's direction: the explicit value when known, else parsed from its id. */
export function directionForTrip(tripId, explicit) {
  if (explicit === MR || explicit === RM) return explicit;
  if (!tripId) return MR;
  if (tripId.includes(RM)) return RM;            // "2026-05-28_JEEP-006_RECTO-MALANDAY_xxxx"
  if (tripId.startsWith("ALANDAY")) return RM;   // old shorthand for the return trip
  return MR;
}

/** PHT calendar date (YYYY-MM-DD) of a backend start_time stored as UTC
 *  ("2026-05-19 05:07:00", no zone), or null when it cannot be parsed. */
export function phtDateOf(startTime) {
  if (!startTime || startTime === "None" || startTime === "null") return null;
  const d = new Date(String(startTime).replace(" ", "T").replace(/(\.\d+)?$/, "Z"));
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 10);
}

/**
 * Trips for an aggregate run: COMPLETED, in ONE direction, and for "day" mode
 * started on `day` (PHT). One direction only, because merging Malanday → Recto
 * and Recto → Malanday GPS into one clustering run mixes both sides of the
 * corridor into one misleading set of hotspots.
 */
export function tripsForAggregate(tripList, { mode, day, direction }) {
  return (tripList || []).filter((t) =>
    t.status === "COMPLETED"
    && t.direction === direction
    && (mode !== "day" || phtDateOf(t.start_time) === day),
  ).map((t) => t.trip_id);
}

/** Logs grouped per trip, each in recorded order, so separate trips are never
 *  joined into one path. Coordinates are passed through untouched. */
export function tracksByTrip(logsByTrip) {
  return Object.entries(logsByTrip || {})
    .map(([tripId, logs]) => ({
      tripId,
      points: (logs || []).filter((l) => Number.isFinite(l?.lat) && Number.isFinite(l?.lon)),
    }))
    .filter((t) => t.points.length > 0);
}

/** Verified stops for the map: those serving `direction` (or BOTH), one marker per id. */
export function stopsForDirection(stops, direction) {
  const seen = new Set();
  return (stops || []).filter((s) => {
    if (!s || seen.has(s.canonical_stop_id)) return false;
    if (!(s.direction === "BOTH" || s.direction === direction)) return false;
    if (!Number.isFinite(s.latitude) || !Number.isFinite(s.longitude)) return false;
    seen.add(s.canonical_stop_id);
    return true;
  });
}
