/**
 * Shared geographic helpers. Every position here is [latitude, longitude],
 * the order Leaflet takes; GeoJSON's [longitude, latitude] is converted once,
 * in data/routeGeometry.js.
 */
export const EARTH_RADIUS_M = 6371000;
const RAD = Math.PI / 180;

/** Great-circle distance in metres between two [lat, lon] positions. */
export function haversineM(a, b) {
  const dLat = (b[0] - a[0]) * RAD;
  const dLon = (b[1] - a[1]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/** Total length of a [lat, lon] polyline in metres. */
export function lineLengthM(line) {
  let total = 0;
  for (let i = 1; i < line.length; i += 1) total += haversineM(line[i - 1], line[i]);
  return total;
}

/**
 * Nearest point on a [lat, lon] polyline: { point, distanceM }.
 * Same projection as the backend's corridor.match_to_corridor, so a point the
 * backend snapped stays put here.
 */
export function nearestOnLine(p, line) {
  let best = { point: p, distanceM: Infinity };
  for (let i = 0; i < line.length - 1; i += 1) {
    const [ax, ay] = line[i];
    const [bx, by] = line[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const den = dx * dx + dy * dy;
    const t = den === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / den));
    const s = [ax + t * dx, ay + t * dy];
    const d = haversineM(p, s);
    if (d < best.distanceM) best = { point: s, distanceM: d };
  }
  return best;
}
