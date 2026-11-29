/* Shared map presentation: heat weights, marker kinds, label budget.
 *
 * Presentation only. Names come from the backend matcher through
 * hotspotLabel(); coordinates, clusters, occupancy and tiers are read, never
 * changed. Used by the Trip / Day map, Demand Hotspots and Stop Zones.
 *
 * Demand intensity
 * ----------------
 * The metric is OCCUPANCY: passengers on board at each GPS reading, the same
 * quantity the load factor (occupancy / official capacity) and the demand
 * tiers are computed from. A heat cell therefore accumulates passengers x
 * readings at that place: where loaded jeepneys were recorded, and for how
 * long. It is not raw GPS density (an empty jeep idling adds nothing).
 *
 * Normalisation (visual only, stored values untouched):
 *   w = min(1, occupancy / P95(occupancy))    0 when occupancy <= 0 or invalid
 * P95 rather than the maximum, so a few extreme readings cannot flatten every
 * other place to the same faint colour. Deterministic: same input, same output.
 *
 * Trip heat is aggregated before drawing (binnedDemandHeat): GPS readings
 * arrive every 2-3 s, so drawn one by one they overlap at any zoom below
 * street level and the whole route saturates into one red band. Readings are
 * summed per bin of about one heat radius on the ground at the current zoom,
 * each bin sits at the occupancy-weighted mean position of its own readings
 * (real coordinates, no grid corners), bins are capped at the 98th
 * percentile (TRIP_BIN_PERCENTILE) and mapped linearly. Linear, not a square
 * root: adjacent bins overlap on screen and leaflet.heat composites the
 * overlap, which already lifts low-demand stretches into a visible cool tone;
 * a square root on top turned the whole route warm. 98th, not 95th: at street zoom most bins hold a
 * single drive-through reading, and on the real fixture trips a P95 cap fell
 * among those and turned 44-63% of bins warm; P98 keeps 2-24% of bins hot and
 * 41-98% cool at every zoom from 12 to 17.
 * A stretch driven through reads cool; a place where loaded jeeps dwelt
 * reads hot.
 */
export const HEAT_PERCENTILE = 0.95;
export const TRIP_BIN_PERCENTILE = 0.98;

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

/** [[lat, lon, weight]] from GPS logs, weight = capped occupancy. Points with
 *  no passengers or an invalid coordinate are left out (they add no demand). */
export function occupancyHeatPoints(logs) {
  const valid = (logs || []).filter((l) => Number.isFinite(l?.lat) && Number.isFinite(l?.lon));
  const w = cappedWeights(valid.map((l) => l.occupancy));
  const out = [];
  valid.forEach((l, i) => { if (w[i] > 0) out.push([l.lat, l.lon, w[i]]); });
  return out;
}

/** Ground metres per screen pixel (Web Mercator) at `zoom` and latitude. */
export function metersPerPixel(zoom, lat = 14.65) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
}

/**
 * [[lat, lon, weight]] for the trip heat at `zoom`: occupancy summed per bin of
 * ~radiusPx on the ground (15-400 m), weight = min(1, sum / P98(sums)).
 */
export function binnedDemandHeat(logs, zoom, radiusPx = 18) {
  const binM = Math.min(400, Math.max(15, radiusPx * metersPerPixel(zoom)));
  const dLat = binM / 111320;
  const dLon = binM / (111320 * Math.cos((14.65 * Math.PI) / 180));
  const bins = new Map();
  for (const l of logs || []) {
    const occ = Number(l?.occupancy);
    if (!Number.isFinite(l?.lat) || !Number.isFinite(l?.lon) || !Number.isFinite(occ) || occ <= 0) continue;
    const key = `${Math.floor(l.lat / dLat)}:${Math.floor(l.lon / dLon)}`;
    const b = bins.get(key) || { s: 0, la: 0, lo: 0 };
    b.s += occ; b.la += l.lat * occ; b.lo += l.lon * occ;
    bins.set(key, b);
  }
  const list = [...bins.values()];
  const w = cappedWeights(list.map((b) => b.s), TRIP_BIN_PERCENTILE);
  return list.map((b, i) => [b.la / b.s, b.lo / b.s, w[i]]).filter((p) => p[2] > 0);
}

/** [[lat, lon, weight]] from clusters, weight = capped passenger-observations
 *  (mean occupancy x readings in the cluster, i.e. the sum of occupancy over
 *  its member readings): the same metric as the GPS heat, aggregated. */
export function clusterHeatPoints(clusters) {
  const valid = (clusters || []).filter((c) => Number.isFinite(c?.centroid_lat) && Number.isFinite(c?.centroid_lon));
  const w = cappedWeights(valid.map((c) => Number(c.avg_occupancy) * Number(c.point_count)));
  const out = [];
  valid.forEach((c, i) => { if (w[i] > 0) out.push([c.centroid_lat, c.centroid_lon, w[i]]); });
  return out;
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

/* leaflet.heat options. Pixel radius is fixed, so the ground footprint
 * shrinks as you zoom in (~330 m at the route overview, ~40 m at stop level);
 * the trip heat is re-binned at the same scale on every zoom. maxZoom 1
 * switches off the built-in zoom attenuation of leaflet.heat: the weights are
 * already normalised, so the strongest place saturates at every zoom. */
export const TRIP_HEAT_RADIUS = 18;
export const TRIP_HEAT_OPTIONS = { radius: TRIP_HEAT_RADIUS, blur: 15, maxZoom: 1, max: 1, minOpacity: 0.05, gradient: HEAT_GRADIENT };
// Hotspots along a corridor sit a few hundred metres apart, so the per-hotspot
// heat is linear and tighter than the trip heat: overlapping halos already
// add up, and a larger radius or a square root turned the corridor red.
export const CLUSTER_HEAT_OPTIONS = { radius: 18, blur: 14, maxZoom: 1, max: 1, minOpacity: 0.05, gradient: HEAT_GRADIENT };

export const HEAT_LEGEND = {
  title: "Demand intensity",
  trip: "Passengers on board where they were recorded: occupancy summed over the GPS readings at each place (scaled to the 98th percentile).",
  cluster: "Passenger-observations per hotspot (mean occupancy × readings, scaled to the 95th percentile).",
};

/* ── what a marker IS ─────────────────────────────────────────────────────── */

/** Kind of a labelled cluster, from hotspotLabel(): drives marker style and the type text. */
export function markerKind(hl) {
  switch (hl?.source) {
    case "VERIFIED_STOP":      return { kind: "verified", type: "At verified stop" };
    case "NEAR_VERIFIED_STOP": return { kind: "near",     type: "Near verified stop" };
    case "ROAD":               return { kind: "road",     type: "Road hotspot" };
    default:                   return { kind: "generic",  type: "Demand hotspot" };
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
};
