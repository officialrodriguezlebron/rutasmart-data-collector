/**
 * Metric definitions and the one capacity colour scale for the inspector
 * pages. The wording is shared so a figure means the same thing wherever it
 * appears. Descriptive only: nothing here tells the reader what to do.
 */

/**
 * Capacity status for a load factor. Three bands, and the ONLY colour scale
 * used for load-factor figures:
 *     below 90%   within capacity
 *     90 - 100%   approaching capacity
 *     above 100%  above seated capacity
 *
 * Deliberately distinct from the four demand tiers. A load factor is a ratio
 * against the seats; a demand tier is a passenger-count band. Different
 * quantities, so they must not share a palette.
 */
export function capacityStatus(pct) {
  if (pct == null) {
    return { key: "unknown", fill: "var(--rs-text-3)", on: "var(--rs-text-3)",
             label: "No observations" };
  }
  if (pct > 100) {
    return { key: "over", fill: "var(--rs-fill-critical)", on: "var(--rs-on-critical)",
             label: "Above seated capacity" };
  }
  if (pct >= 90) {
    return { key: "near", fill: "var(--rs-fill-moderate)", on: "var(--rs-on-moderate)",
             label: "Approaching capacity" };
  }
  return { key: "within", fill: "var(--rs-fill-normal)", on: "var(--rs-on-normal)",
           label: "Within seated capacity" };
}

/** Plain-language definitions, shown once per page in a collapsible block. */
export const METRIC_TEXT = {
  reading:
    "A reading is one GPS log: the vehicle's position plus the passenger count the conductor had entered at that moment. Readings arrive every few seconds.",
  occupancy:
    "Occupancy is the recorded passenger count. The app records how many people are aboard, not who boarded or alighted, so readings are never added up into passenger totals.",
  loadFactor:
    "Load factor = recorded occupancy ÷ the seats recorded for that trip × 100. 100% means the recorded count equals the seats; above 100% means more passengers were recorded than seats.",
  aggregation:
    "Means are reading-weighted: every GPS reading counts once, whichever trip it came from. They are not weighted by trip, by passenger or by time, so a trip that logged more readings weighs more. No figure averages trip averages.",
  windows:
    "Time windows (Manila time, non-overlapping): Morning Peak 06:00–08:59, Midday 09:00–15:59, Afternoon Peak 16:00–18:59, Off-Peak 19:00–05:59.",
  stopArea:
    "A stop area is a place where vehicles of different trips stopped: each trip's stops are found from its own GPS readings (DBSCAN, 50 m, 5 readings; inaccurate and moving readings left out), and stops of different trips within 50 m form one area. It covers every eligible trip in the selection. It is not a confirmed official stop and not a passenger count. It is ranked by distinct trips, not GPS readings, because a parked vehicle logs a reading every few seconds.",
  eligibility:
    "Counted trips: completed, with recorded seats and at least 20 readings. The 20-reading floor is a dashboard rule to leave out stub recordings, not a validated data-quality threshold.",
  serviceDay:
    "A service day is the Manila calendar date a trip started on.",
};
