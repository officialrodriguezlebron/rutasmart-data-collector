/* Shared map presentation: heat weights, marker kinds, label budget.
 *
 * Presentation only. Names come from the backend matcher through
 * hotspotLabel(); coordinates, clusters, occupancy and tiers are read, never
 * changed. Used by the Trip / Day map, Demand Hotspots and Stop Zones.
 *
 * Demand intensity
 * ----------------
 * The heat is drawn from the backend's trip-aware route segments
 * (GET /analytics/route-display, app/analytics/route_display.py):
 *
 *   per trip, per 50 m of ITS direction's route: mean occupancy of that trip's
 *   readings there (one value per trip, however many readings it logged);
 *   per segment: those per-trip means, summed with the number of trips.
 *
 * Occupancy (passengers on board) is the quantity the load factor and the
 * demand tiers are built from. The previous heat summed occupancy over every
 * GPS reading, so it measured how many readings were taken at a place (dwell
 * time and logging frequency): on the real fixture that sum correlated 1.00
 * with the reading count. The segment value does not depend on it (|r| < 0.05).
 *
 * Heat points sit on the route itself (segment midpoints on the direction's
 * polyline), so the heat follows the jeepney corridor instead of spreading
 * as circles over blocks and parallel roads.
 *
 * Visual scale (stored values untouched): segments are grouped to about one
 * heat radius on the ground at the current zoom; a group's value is the mean
 * over its (trip, segment) pairs; weights stretch P5..P98 of the groups
 * linearly (robust to outliers at both ends), with a small floor so a
 * low-demand stretch stays visible but faint. Deterministic.
 */
export const HEAT_PERCENTILE = 0.95;

/** Value at quantile q (0..1) of finite numbers, nearest-rank; null when empty. */
export function percentile(values, q) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const i = Math.min(v.length - 1, Math.max(0, Math.ceil(q * v.length) - 1));
  return v[i];
}

/** Weight in [0, 1] for each value, capped at the percentile. */
export function cappedWeights(values, q = HEAT_PERCENTILE) {
  const positive = values.map(Number).filter((x) => Number.isFinite(x) && x > 0);
  const cap = percentile(positive, q);
  return values.map((x) => {
    const n = Number(x);
    if (!cap || !Number.isFinite(n) || n <= 0) return 0;
    return Math.min(1, n / cap);
  });
}


/** Ground metres per screen pixel (Web Mercator) at `zoom` and latitude. */
export function metersPerPixel(zoom, lat = 14.65) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
}



/* Sequential scale: transparent-cool for low, warm and saturated for high, so
 * the strongest places read first. Matches the app's demand palette ends. */
// String keys on purpose: a numeric `1.0` key becomes the integer-like "1",
// which JavaScript orders FIRST, and a CSS gradient whose first stop is 100%
// renders as one solid colour. Consumers should still sort (HEAT_STOPS).
export const HEAT_GRADIENT = {
  "0.15": "#1e3a8a",
  "0.35": "#2563eb",
  "0.55": "#22d3ee",
  "0.72": "#facc15",
  "0.86": "#f97316",
  "1.0":  "#dc2626",
};
/** [[stop, colour]] in ascending order. */
export const HEAT_STOPS = Object.entries(HEAT_GRADIENT)
  .map(([k, c]) => [Number(k), c]).sort((a, b) => a[0] - b[0]);

/* leaflet.heat options for route-segment heat. Points sit ON the route every
 * group length, so a small radius keeps the heat on the corridor rather than
 * over adjacent blocks and parallel roads. maxZoom 1 switches off the
 * built-in zoom attenuation: weights are already normalised. */
export const ROUTE_HEAT_RADIUS = 11;
export const ROUTE_HEAT_OPTIONS = { radius: ROUTE_HEAT_RADIUS, blur: 9, maxZoom: 1, max: 1, minOpacity: 0.04, gradient: HEAT_GRADIENT };
export const HEAT_FLOOR = 0.08;

/**
 * Heat points from route segments at `zoom`.
 * Returns { points: [[lat, lon, w]], low, high } where low/high are the
 * passenger values at the ends of the colour scale (for the legend).
 */
export function segmentHeat(segments, zoom, radiusPx = ROUTE_HEAT_RADIUS) {
  const valid = (segments || []).filter((s) =>
    Number.isFinite(s?.lat) && Number.isFinite(s?.lon) && s.trips > 0 && Number.isFinite(s.trip_mean_sum));
  if (!valid.length) return { points: [], low: null, high: null };
  const len = Math.min(400, Math.max(50, radiusPx * metersPerPixel(zoom)));
  const groups = new Map();
  for (const s of valid) {
    const k = Math.floor(s.start_m / len);
    const g = groups.get(k) || { sum: 0, trips: 0, members: [] };
    g.sum += s.trip_mean_sum; g.trips += s.trips; g.members.push(s);
    groups.set(k, g);
  }
  const list = [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, g]) => {
    const mid = g.members.slice().sort((x, y) => x.start_m - y.start_m)[Math.floor(g.members.length / 2)];
    return { lat: mid.lat, lon: mid.lon, value: g.sum / g.trips };
  });
  const vals = list.map((g) => g.value);
  const low = percentile(vals, 0.05), high = percentile(vals, 0.98);
  const span = high - low;
  const points = list.map((g) => {
    const t = span > 0 ? Math.min(1, Math.max(0, (g.value - low) / span)) : 1;
    return [g.lat, g.lon, Math.max(HEAT_FLOOR, t)];
  });
  return { points, low, high };
}

/** The coordinate a marker is DRAWN at: the backend's route display position
 *  when it has one, otherwise the analytical coordinate itself. */
export function markerPosition(obj, latKey, lonKey) {
  const d = [obj?.display_latitude, obj?.display_longitude];
  return Number.isFinite(d[0]) && Number.isFinite(d[1]) ? d : [obj?.[latKey], obj?.[lonKey]];
}

export const HEAT_LEGEND = {
  title: "Recorded occupancy along the route",
  route: "Passengers on board along the route: each trip counted once per 50 m (its mean occupancy there), averaged over trips. Not GPS reading density.",
}

/* ── what a marker IS ─────────────────────────────────────────────────────── */

/** Kind of a labelled cluster, from hotspotLabel(): drives marker style and the type text. */
export function markerKind(hl) {
  switch (hl?.source) {
    case "VERIFIED_STOP":      return { kind: "verified", type: "At verified stop" };
    case "NEAR_VERIFIED_STOP": return { kind: "near",     type: "Near verified stop" };
    case "ROAD":               return { kind: "road",     type: "Stop area on a named road (no verified stop)" };
    case "BETWEEN_VERIFIED_STOPS": return { kind: "road", type: "Stop area between verified stops (no verified stop here)" };
    default:                   return { kind: "generic",  type: "Stop area off the route (no verified stop)" };
  }
}

/** Outline for an analytical hotspot. Solid only when a verified stop names
 *  it; dashed for road and generic hotspots so they never read as stops. */
export function hotspotOutline(kind) {
  return kind === "verified" || kind === "near"
    ? { weight: 2, dashArray: null }
    : { weight: 1.5, dashArray: "3 3" };
}

/** Style of a verified canonical stop: a small white-ringed violet square-ish
 *  dot, deliberately unlike the filled demand circles. */
export const STOP_STYLE = { color: "#ffffff", weight: 1.5, fillColor: "#7c3aed", fillOpacity: 1 };

/** How many hotspot names may be shown permanently at a zoom level. */
export function labelBudget(zoom) {
  if (zoom >= 16) return 24;
  if (zoom >= 15) return 12;
  if (zoom >= 14) return 6;
  return 3;
}

/** Evenly thinned copy of `points` with at most `limit` items (first and last kept). */
export function samplePoints(points, limit) {
  const n = points?.length || 0;
  if (n <= limit) return points || [];
  const step = (n - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, i) => points[Math.round(i * step)]);
}

/** Swatches for the marker kinds (same styles the maps draw). */
export const LEGEND_SWATCH = {
  path:     { width: 18, height: 0, borderTop: "3px solid #fb923c", borderRadius: 0 },
  verified: { background: "#7c3aed", border: "1.5px solid #fff" },
  named:    { background: "transparent", border: "2px solid #e5e7eb" },
  fallback: { background: "transparent", border: "1.5px dashed #9ca3af" },
  corridor: { width: 18, height: 0, borderTop: "2px solid #42a5f5", borderRadius: 0, opacity: 0.6 },
  raw:      { background: "#2e7d32", width: 6, height: 6 },
};

/** GPS reading quality: bright on the dark maps, each with its meaning. */
export const GPS_QUALITY = [
  { key: "GOOD",       label: "Good",       color: "#30d158", note: "≤ 20 m" },
  { key: "ACCEPTABLE", label: "Acceptable", color: "#ffd60a", note: "≤ 50 m" },
  { key: "POOR",       label: "Poor",       color: "#ff453a", note: "> 50 m, not used for stops" },
];
export const GPS_QUALITY_COLOR = Object.fromEntries(GPS_QUALITY.map((q) => [q.key, q.color]));
