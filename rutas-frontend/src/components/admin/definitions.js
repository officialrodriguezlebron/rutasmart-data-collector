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
