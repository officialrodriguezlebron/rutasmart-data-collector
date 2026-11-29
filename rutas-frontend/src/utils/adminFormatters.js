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
 * implementation, not two.
 *
 * Three bands, and the wording says exactly which one it is:
 *   NAMED     within 75 m of a verified stop      "Mercury Drug Store (Malanday)"
 *   NEAR      75–150 m, or two stops equally close "Near Mercury Drug Store (Malanday)"
 *   UNNAMED   no verified stop within 150 m        "Unnamed demand hotspot"
 *
 * An unnamed hotspot is still a valid detected hotspot; it simply has no
 * verified stop to borrow a name from, and none is invented. A missing or
 * unrecognised payload (e.g. an older backend) renders as UNNAMED rather
 * than showing a stale name.
 */
export const HOTSPOT_BAND = { NAMED: "NAMED", NEAR: "NEAR", UNNAMED: "UNNAMED" };
export const UNNAMED_HOTSPOT_LABEL = "Unnamed demand hotspot";

export function hotspotLabel(match) {
  const band = match?.band;
  const name = typeof match?.canonical_name === "string" ? match.canonical_name.trim() : "";
  const d = match?.distance_m;
  const metres = Number.isFinite(d) ? Math.round(d) : null;

  if ((band === HOTSPOT_BAND.NAMED || band === HOTSPOT_BAND.NEAR) && name && metres != null) {
    const named = band === HOTSPOT_BAND.NAMED;
    return {
      band,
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
  return { band: HOTSPOT_BAND.UNNAMED, text: UNNAMED_HOTSPOT_LABEL, detail: null,
           alternative: null, contested: false, tone: "unnamed", physicalLocationId: null };
}

/* Colour for the three bands. Deliberately NOT the demand-tier palette:
 * these say how a hotspot is named, not how busy it is. */
export const HOTSPOT_LABEL_TONE = {
  named:   "var(--rs-text)",
  near:    "var(--rs-text-2)",
  unnamed: "var(--rs-text-3)",
};
