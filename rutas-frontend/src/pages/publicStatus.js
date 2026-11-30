/**
 * Passenger-facing vocabulary for the public route page.
 *
 * One definition shared by the map markers, the popups and the vehicle
 * list, so a jeepney cannot read "Near capacity" in one place and
 * "Filling Up" in another.
 *
 * Everything here is deliberately plain language. The backend's internal
 * tier names (AVAILABLE / MODERATE / FULL / OVERCAP) and its GPS-quality
 * flag are not shown to passengers; neither is trip_id, which is an
 * internal key and is used only as a React/Leaflet identity.
 */

/** Colour carries capacity status only — never location or data quality. */
export const STATUS = {
  AVAILABLE: { key: "available", label: "Available seats", color: "#30d158" },
  NEAR:      { key: "near",      label: "Near capacity",   color: "#ffd60a" },
  FULL:      { key: "full",      label: "Full",            color: "#ff453a" },
  OVER:      { key: "over",      label: "Over capacity",   color: "#ff453a" },
  UNKNOWN:   { key: "unknown",   label: "Status unknown",  color: "#8e9ab0" },
};

/**
 * Backend tier -> passenger status.
 *
 * The endpoint bands on percentage of official capacity:
 *   AVAILABLE <= 40%, MODERATE 41-75%, FULL 76-100%, OVERCAP > capacity.
 * Those boundaries are the backend's; this only renames them for readers
 * and collapses FULL and OVERCAP onto the same red, as the two both mean
 * "do not expect to sit".
 */
export function statusFor(j) {
  if (!j) return STATUS.UNKNOWN;
  if (j.occupancy > j.capacity || j.tier === "OVERCAP") return STATUS.OVER;
  if (j.tier === "FULL") return STATUS.FULL;
  if (j.tier === "MODERATE") return STATUS.NEAR;
  if (j.tier === "AVAILABLE") return STATUS.AVAILABLE;
  // Fall back to the percentage if a tier ever arrives unset.
  const pct = Number(j.occupancy_pct);
  if (!Number.isFinite(pct)) return STATUS.UNKNOWN;
  if (pct > 100) return STATUS.OVER;
  if (pct > 75) return STATUS.FULL;
  if (pct > 40) return STATUS.NEAR;
  return STATUS.AVAILABLE;
}

export const DIR_LABEL = {
  "MALANDAY-RECTO": "Malanday to Recto",
  "RECTO-MALANDAY": "Recto to Malanday",
};

/**
 * Freshness: how old a jeepney's position is, and what the page may claim.
 *
 * The server measures each position's age from when the reading was TAKEN
 * (GPS fix time, else receipt) against ITS OWN clock, and classifies it
 * (app/public_live.py):
 *   live     <= 90 s    shown as the current position
 *   stale    <= 10 min  shown at its last known place, marked "last seen"
 *   offline  older      an active trip that stopped reporting; listed as
 *                       "not reporting", never drawn as a position
 * Between polls the page ages that server value by the time elapsed on THIS
 * device since the response arrived, so a wrong phone clock cannot make an
 * old position look current. Older backends without `age_s` fall back to
 * the timestamp.
 */
export const LIVE_MAX_AGE_S = 90;
export const STALE_MAX_AGE_S = 600;
export const STALE_AFTER_MS = LIVE_MAX_AGE_S * 1000;

function parseStamp(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso.endsWith("Z") ? iso : iso + "Z");
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Age in ms now. `receivedAt` is when this device got the poll that
 * carried `j` (performance-independent: Date.now() differences only).
 */
export function ageMs(j, now = Date.now(), receivedAt = null) {
  if (Number.isFinite(j?.age_s) && Number.isFinite(receivedAt)) {
    return j.age_s * 1000 + Math.max(0, now - receivedAt);
  }
  const ms = parseStamp(j?.last_updated);
  return ms == null ? null : Math.max(0, now - ms);
}

/** "live" | "stale" | "offline" for a jeepney right now. */
export function freshnessOf(j, now = Date.now(), receivedAt = null, rule = null) {
  const liveS = rule?.live_max_age_s ?? LIVE_MAX_AGE_S;
  const staleS = rule?.stale_max_age_s ?? STALE_MAX_AGE_S;
  const age = ageMs(j, now, receivedAt);
  if (age == null) return "offline";
  if (age <= liveS * 1000) return "live";
  if (age <= staleS * 1000) return "stale";
  return "offline";
}

export function isStale(j, now = Date.now(), receivedAt = null) {
  return freshnessOf(j, now, receivedAt) !== "live";
}

/** Text safe to place inside HTML built for Leaflet popups and pins. */
export function escapeHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/**
 * Is there a fix worth putting on a map?
 *
 * Rejects null, non-numeric and the 0,0 null-island pair. A trip that has
 * started but not yet logged a position must appear in the list as
 * "Waiting for location", never as a marker in the Atlantic.
 */
export function hasPosition(j) {
  const lat = Number(j?.last_lat);
  const lon = Number(j?.last_lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat === 0 && lon === 0) return false;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
  return true;
}

/** "12 seconds ago" from an age in ms (see ageMs). */
export function agoText(age) {
  if (age == null) return "—";
  const s = Math.floor(age / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s} seconds ago`;
  if (s < 3600) return `${Math.floor(s / 60)} minute${Math.floor(s / 60) === 1 ? "" : "s"} ago`;
  return `${Math.floor(s / 3600)} hour${Math.floor(s / 3600) === 1 ? "" : "s"} ago`;
}

export function timeAgo(iso, now = Date.now()) {
  const ms = parseStamp(iso);
  if (ms == null) return "—";
  const s = Math.floor((now - ms) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s} seconds ago`;
  if (s < 3600) return `${Math.floor(s / 60)} minutes ago`;
  return `${Math.floor(s / 3600)} hours ago`;
}
