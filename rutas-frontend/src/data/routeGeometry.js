/**
 * The approved MR-001 route line, for every map in the app.
 *
 * Source: rutasmart-backend/app/data/routes/MR-001.route.v1.geojson, the
 * field-traced route (provenance in its metadata), delivered here as the
 * generated module routeGeometry.generated.js. Never edit coordinates in the
 * frontend; change the GeoJSON and regenerate.
 *
 * GeoJSON positions are [longitude, latitude]. Everything exported here is
 * [latitude, longitude], the order Leaflet takes.
 *
 * Each direction is its own line: the return journey uses different roads and
 * is NOT the outbound line reversed.
 */
import doc, { ROUTE_GEOMETRY_FINGERPRINT } from "./routeGeometry.generated.js";

export const DIRECTIONS = ["MALANDAY-RECTO", "RECTO-MALANDAY"];
export const ROUTE_ID = doc.metadata.route_id;
export const ROUTE_GEOMETRY_VERSION = doc.metadata.version;
export { ROUTE_GEOMETRY_FINGERPRINT };

const lines = {};
for (const f of doc.features) {
  if (f.geometry?.type !== "LineString" || f.properties?.role !== "field_trace") continue;
  lines[f.properties.direction] = Object.freeze(
    f.geometry.coordinates.map(([lon, lat]) => Object.freeze([lat, lon])),
  );
}

/** Field-traced line for a direction, [lat, lon] from start to end ([] if unknown). */
export function routeLine(direction) {
  return lines[direction] ?? [];
}

/** Every direction's line, keyed by direction. */
export const ROUTE_LINES = Object.freeze({ ...lines });

const all = DIRECTIONS.flatMap((d) => routeLine(d));
/** [[minLat, minLon], [maxLat, maxLon]] over both directions. */
export const ROUTE_BOUNDS = [
  [Math.min(...all.map((p) => p[0])), Math.min(...all.map((p) => p[1]))],
  [Math.max(...all.map((p) => p[0])), Math.max(...all.map((p) => p[1]))],
];
/** Centre of ROUTE_BOUNDS: the default map view before anything else is known. */
export const ROUTE_CENTER = [
  (ROUTE_BOUNDS[0][0] + ROUTE_BOUNDS[1][0]) / 2,
  (ROUTE_BOUNDS[0][1] + ROUTE_BOUNDS[1][1]) / 2,
];

/** Start and end of a direction's line, for terminal labels. */
export function routeEnds(direction) {
  const l = routeLine(direction);
  return l.length ? { start: l[0], end: l[l.length - 1] } : null;
}

/**
 * GPS acceptance envelope, [[minLat, minLon], [maxLat, maxLon]]: the same box
 * the backend uses (app/analytics/route_geometry.py ENVELOPE_LAT/LON) to flag
 * a reading out of corridor. A generous box around the route, not the route.
 */
export const GPS_ENVELOPE = [[14.55, 120.95], [14.75, 121.05]];
