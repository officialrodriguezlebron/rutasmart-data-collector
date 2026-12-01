/**
 * Display rules for historical recorded occupancy per route segment
 * (GET /analytics/occupancy-segments). Pure, so it is unit-tested.
 *
 * Colour = share of observed time at or above recorded seated capacity,
 * averaged over supported trips (each trip once). Line weight rises with the
 * band too, and low support is dashed, so the map reads without colour.
 */

export const OCC_BANDS = [
  { key: "b50", min: 50, label: "50% or more", color: "#ef4444", weight: 9 },
  { key: "b25", min: 25, label: "25–49%",      color: "#fb923c", weight: 7 },
  { key: "b10", min: 10, label: "10–24%",      color: "#facc15", weight: 6 },
  { key: "b0",  min: 0,  label: "Under 10%",   color: "#38bdf8", weight: 5 },
];
export const OCC_LOW = { key: "low", label: "Too few trips (under 3)", color: "#9ca3af", weight: 4, dash: "6 7" };
export const OCC_NONE = { key: "none", label: "No observations", color: "#4b5563", weight: 2, dash: "2 7" };

/** Band for a segment: never "0%" for an unsupported one. */
export function occBand(seg) {
  if (!seg || seg.support === "none" || seg.at_capacity_pct == null) return OCC_NONE;
  if (seg.support === "low") return OCC_LOW;
  return OCC_BANDS.find((b) => seg.at_capacity_pct >= b.min) ?? OCC_BANDS.at(-1);
}

/** "Monumento → 5th Avenue", or one name when both ends carry it. */
export function segmentPlace(seg) {
  return seg.from_name === seg.to_name ? seg.from_name : `${seg.from_name} → ${seg.to_name}`;
}

/** "km 12.25–12.50" along the direction's own line. */
export const segmentKm = (seg) => `km ${(seg.start_m / 1000).toFixed(2)}–${(seg.end_m / 1000).toFixed(2)}`;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One honest sentence with its denominator. */
export function occSentence(seg, minTrips = 3) {
  if (!seg || seg.support === "none") return "No observations: no eligible trip recorded readings here.";
  if (seg.support === "low") {
    return `Only ${plural(seg.trips_supported, "trip")} with enough readings here (minimum ${minTrips}), so it is not ranked.`;
  }
  return `At or above seated capacity during ${Math.round(seg.at_capacity_pct)}% of observed time, `
    + `averaged over ${plural(seg.trips_supported, "trip")}; ${seg.trips_mostly_at_capacity} of ${seg.trips_supported} `
    + `were at or above their seats for most of their time here.`;
}

/** Observed time as "4 min 30 s" / "45 s". */
export function fmtSeconds(s) {
  if (s == null) return "—";
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return m ? `${m} min${r ? ` ${r} s` : ""}` : `${r} s`;
}
