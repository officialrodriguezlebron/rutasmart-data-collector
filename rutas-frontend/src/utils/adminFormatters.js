export const goodColor   = (v) => v >= 88 ? "#30d158" : v >= 78 ? "#ffd60a" : "#ff453a";
export const statusColor = (s) => s === "ACTIVE" ? "#30d158" : s === "COMPLETED" ? "#42a5f5" : "#8e9ab0";
export const dirLabel    = (d) => d === "MALANDAY-RECTO" ? "Malanday → Recto" : d === "RECTO-MALANDAY" ? "Recto → Malanday" : (d || "—");

export const periodColor = (p) => {
  if (!p) return { bg: "rgba(255,255,255,0.12)", text: "rgba(255,255,255,0.70)" };
  if (p.includes("Morning"))   return { bg: "rgba(255,214,10,0.18)",  text: "#ffd60a" };
  if (p.includes("Off"))       return { bg: "rgba(48,209,88,0.18)",   text: "#30d158" };
  if (p.includes("Afternoon")) return { bg: "rgba(66,165,245,0.18)",  text: "#42a5f5" };
  return { bg: "rgba(191,90,242,0.18)", text: "#bf5af2" };
};
export const periodColorCard = periodColor;

export const PERIOD_COLOR = { "Morning Peak": "#ffd60a", "Midday": "#42a5f5", "Afternoon Peak": "#ff453a", "Off-Peak": "#30d158" };
export const DEMAND_COLOR  = { Normal: "#30d158", Moderate: "#ffd60a", High: "#ff9f0a", Critical: "#ff453a" };

export const phtDateStr = (utcStr) => {
  if (!utcStr) return "—";
  const d = new Date(utcStr + (utcStr.endsWith("Z") ? "" : "Z"));
  d.setHours(d.getHours() + 8);
  return d.toISOString().slice(0, 10);
};

/**
 * Clock time of an instant in Philippine Standard Time.
 *
 * The previous implementation did `d.setHours(d.getHours() + 8)` and then
 * formatted with toLocaleTimeString(). getHours/setHours work in the
 * BROWSER's zone, so that moved the instant forward by eight hours, and
 * toLocaleTimeString then rendered the moved instant in the browser's zone
 * as well — a second +8 on a UTC+8 machine. A trip stored at 08:47 UTC
 * (4:47 PM PHT) rendered as 12:47 AM, which is how a trip could appear to
 * start just after midnight while its operating period said Afternoon Peak.
 * The stored data was correct throughout; only this formatter was wrong,
 * and only on a machine that is not already on UTC.
 *
 * Asking Intl for Asia/Manila directly is correct in every browser zone.
 */
export const phtTimeStr = (utcStr) => {
  if (!utcStr) return "—";
  const d = new Date(utcStr + (utcStr.endsWith("Z") ? "" : "Z"));
  return d.toLocaleTimeString("en-US", {
    hour: "2-digit", minute: "2-digit", timeZone: "Asia/Manila",
  });
};

/* ── Hotspot label from the verified canonical stops ─────────────────────────
 * The backend (app/analytics/canonical_stop_match.py) decides every hotspot
 * name and attaches it as `canonical_stop_match`. This only formats it; it
 * never matches or measures anything itself, so there is one matching
 * implementation, not two. Demand Hotspots, the Single Trip map, the By Day
 * map and the Analytics Engine tables all call this one function.
 *
 * Every hotspot gets a visible, non-empty label, and the wording says exactly
 * where it came from:
 *   NAMED            within 75 m of a verified stop      "Mercury Drug Store (Malanday)"
 *   NEAR             75–150 m, tied or contested         "Near Mercury Drug Store (Malanday)"
 *   UNNAMED · ROAD   no verified stop, but unmistakably   "Along MacArthur Highway"
 *                    on one named road of the route
 *   UNNAMED · BETWEEN on the route, between two verified   "Between Monumento and 5th Avenue"
 *                    stops (direction of travel)
 *   UNNAMED · GENERIC otherwise (off the route)           "Stop area at 14.6196, 120.9820"
 * Nothing is ever labelled "Unnamed" (user rule, 2026-12-01).
 *
 * ROAD and GENERIC are never presented as a verified stop. A missing,
 * malformed or obsolete payload (an older backend, a stale field_stop_match)
 * falls back to the GENERIC label computed from the cluster's own centroid,
 * never to a stale or borrowed name.
 */
export const HOTSPOT_BAND = { NAMED: "NAMED", NEAR: "NEAR", UNNAMED: "UNNAMED" };
export const HOTSPOT_SOURCE = {
  STOP: "VERIFIED_STOP", NEAR: "NEAR_VERIFIED_STOP", ROAD: "ROAD", BETWEEN: "BETWEEN_VERIFIED_STOPS",
  GENERIC: "GENERIC",
};
export const GENERIC_HOTSPOT_PREFIX = "Stop area";
/** Wording a backend sent before 2026-12-01; displayed with the new prefix. */
const OLD_UNNAMED_PREFIX = "Unnamed stop area";
/** The generic wording before 2026-11-30. A vehicle stop does not show
 *  passenger demand, so it is never displayed; an older backend may still
 *  send it while deployments catch up. */
export const LEGACY_GENERIC_PREFIX = "Demand hotspot";

/** A zone / hotspot name as displayed: a legacy "Demand hotspot at …" or
 *  "Unnamed stop area at …" name reads "Stop area at …"; every other name
 *  is unchanged. */
export function zoneDisplayName(name) {
  if (typeof name !== "string") return name;
  for (const old of [LEGACY_GENERIC_PREFIX, OLD_UNNAMED_PREFIX]) {
    if (name.startsWith(old)) return GENERIC_HOTSPOT_PREFIX + name.slice(old.length);
  }
  return name;
}

/** Same text as the backend's generic_label(): stable, from the centroid alone. */
export function genericHotspotLabel(cluster) {
  const lat = Number(cluster?.centroid_lat), lon = Number(cluster?.centroid_lon);
  if (Number.isFinite(lat) && Number.isFinite(lon) && cluster?.centroid_lat != null && cluster?.centroid_lon != null) {
    return `${GENERIC_HOTSPOT_PREFIX} at ${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  }
  return cluster?.cluster_id != null ? `${GENERIC_HOTSPOT_PREFIX} ${cluster.cluster_id}` : GENERIC_HOTSPOT_PREFIX;
}

const NO_STOP = "No verified stop within 150 m";

export function hotspotLabel(match, cluster) {
  const band = match?.band;
  const name = typeof match?.canonical_name === "string" ? match.canonical_name.trim() : "";
  const shown = typeof match?.display_name === "string" ? zoneDisplayName(match.display_name.trim()) : "";
  const d = match?.distance_m;
  const metres = Number.isFinite(d) ? Math.round(d) : null;
  const base = { alternative: null, contested: false, physicalLocationId: null };

  if ((band === HOTSPOT_BAND.NAMED || band === HOTSPOT_BAND.NEAR) && name && metres != null) {
    const named = band === HOTSPOT_BAND.NAMED;
    return {
      band,
      source: named ? HOTSPOT_SOURCE.STOP : HOTSPOT_SOURCE.NEAR,
      text: named ? name : `Near ${name}`,
      detail: `${metres} m from verified stop`,
      alternative: match.alternative_stop_name || null,
      contested: Boolean(match.contested),
      tone: named ? "named" : "near",
      // Shared physical place across directions; the backend sets it for
      // NAMED only, and it is passed through, never inferred here.
      physicalLocationId: named ? (match.physical_location_id || null) : null,
    };
  }
  if (band === HOTSPOT_BAND.UNNAMED && match?.label_source === HOTSPOT_SOURCE.ROAD && shown
      && typeof match.road_name === "string" && match.road_name.trim()) {
    return { ...base, band, source: HOTSPOT_SOURCE.ROAD, text: shown, tone: "road",
             detail: `${NO_STOP}; on the route along ${match.road_name.trim()} (OpenStreetMap road name)` };
  }
  if (band === HOTSPOT_BAND.UNNAMED && match?.label_source === HOTSPOT_SOURCE.BETWEEN && shown) {
    const a = match.between_from, b = match.between_to;
    const span = a && b ? `between verified stops ${a} and ${b}` : a ? `past verified stop ${a}` : `before verified stop ${b}`;
    return { ...base, band, source: HOTSPOT_SOURCE.BETWEEN, text: shown, tone: "road",
             detail: `${NO_STOP}; on the route ${span}` };
  }
  if (band === HOTSPOT_BAND.UNNAMED && match?.label_source === HOTSPOT_SOURCE.GENERIC
      && shown.startsWith(GENERIC_HOTSPOT_PREFIX)) {
    return { ...base, band, source: HOTSPOT_SOURCE.GENERIC, text: shown, tone: "unnamed", detail: NO_STOP };
  }
  return { ...base, band: HOTSPOT_BAND.UNNAMED, source: HOTSPOT_SOURCE.GENERIC,
           text: genericHotspotLabel(cluster), tone: "unnamed",
           detail: match ? NO_STOP : "Not matched against the verified stops" };
}

/* Colour for each label tone. Deliberately NOT the demand-tier palette:
 * these say how a hotspot is named, not how busy it is. */
export const HOTSPOT_LABEL_TONE = {
  named:   "var(--rs-text)",
  near:    "var(--rs-text-2)",
  road:    "var(--rs-text-2)",
  unnamed: "var(--rs-text-3)",
};
