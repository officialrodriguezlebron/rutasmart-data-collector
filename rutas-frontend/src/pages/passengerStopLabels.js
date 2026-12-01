/**
 * Passenger-facing wording for published stop zones (PassengerStopMap).
 *
 * A stop zone is where recorded jeepneys' GPS shows them dwelling. That is an
 * observed vehicle stop, not a measured boarding, alighting or passenger
 * demand, so nothing here says "crowded", "busy" or "demand".
 */
import { routeEnds } from "../data/routeGeometry.js";

const TERMINAL_NAMES = {
  "MALANDAY-RECTO": ["Malanday", "Recto LRT"],
  "RECTO-MALANDAY": ["Recto LRT", "Malanday"],
};

/** Terminal labels at the approved line's own start and end points. */
export function terminalsFor(direction) {
  const ends = routeEnds(direction);
  const [a, b] = TERMINAL_NAMES[direction] || TERMINAL_NAMES["MALANDAY-RECTO"];
  return ends ? [[...ends.start, a], [...ends.end, b]] : [];
}

/** What the observation says. Rank is by total stopped GPS readings, so the
 *  tiers describe how much stopping was recorded, never crowding or demand. */
export const OBSERVED_NOTE = "From the GPS of recorded trips: where jeepneys stopped, not counted boardings.";
export function getTier(rank, total) {
  const pct = rank / total;
  if (pct <= 0.15) return {
    badge: "Major stop area",
    desc:  "Recorded jeepneys spent the most time stopped here.",
    color: "#30d158", r: 13,
  };
  if (pct <= 0.45) return {
    badge: "Regular stop area",
    desc:  "Recorded jeepneys often stopped here.",
    color: "#ffd60a", r: 9,
  };
  return {
    badge: "Stop area",
    desc:  "Recorded jeepneys stopped here.",
    color: "#8e9ab0", r: 6,
  };
}

/** Verified stop, or inferred from GPS only (from the backend's canonical_stop_match). */
export function stopBasis(zone) {
  const m = zone?.canonical_stop_match || {};
  const name = typeof m.canonical_name === "string" ? m.canonical_name : "";
  const metres = Number.isFinite(m.distance_m) ? Math.round(m.distance_m) : null;
  if (m.label_source === "VERIFIED_STOP" && name) {
    return { verified: true, text: "Verified stop: " + name };
  }
  if (m.label_source === "NEAR_VERIFIED_STOP" && name && metres != null) {
    return { verified: false, text: "Inferred from GPS · " + metres + " m from verified stop " + name };
  }
  return { verified: false, text: "Inferred from GPS · no verified stop nearby" };
}

export function peakLabel(p) {
  return { "Morning Peak":"Most stopping seen 6–9 AM","Afternoon Peak":"Most stopping seen 4–7 PM",
           "Midday":"Most stopping seen midday","Off-Peak":"Most stopping seen off-peak" }[p] || "";
}
