/**
 * The public map's simulated jeepney — a demonstration, never a vehicle.
 *
 * Path: the route's own approved geometry, data/corridor.js (the field-traced
 * KML corridor the public maps already draw): Malanday -> Recto along
 * CORRIDOR, then Recto -> Malanday along RETURN_CORRIDOR, repeated.
 *
 * Position is a pure function of the clock (deterministic): a reload, a
 * second tab or a WebView resume all show the same place, with no state and
 * no requests. The sample never touches the backend: it creates no account,
 * trip, GPS log, passenger count, stop visit, zone or analytics event.
 *
 * Speed: DEMO_SPEED_MS (about 4x a typical jeepney) so that motion is visible
 * without staring; the label says it is a demonstration, not a schedule.
 */
import { CORRIDOR, RETURN_CORRIDOR } from "../data/corridor.js";

export const DEMO_LABEL = "Simulated jeepney — demonstration only";
export const DEMO_SPEED_MS = 25;          // metres per second along the line
export const DEMO_TICK_MS = 1000;         // marker update interval while visible

const R = 6371000;
const toRad = (d) => (d * Math.PI) / 180;
function meters(a, b) {
  const dLat = toRad(b[0] - a[0]);
  const dLon = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** A usable line: >= 2 finite points inside Metro Manila, >= 5 km long, no jumps > 2 km. */
export function validateLine(points) {
  if (!Array.isArray(points) || points.length < 2) return { ok: false, reason: "too few points" };
  for (const p of points) {
    if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return { ok: false, reason: "non-numeric point" };
    if (p[0] < 14.3 || p[0] > 14.9 || p[1] < 120.8 || p[1] > 121.2) return { ok: false, reason: "point outside Metro Manila" };
  }
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    const d = meters(points[i - 1], points[i]);
    if (d > 2000) return { ok: false, reason: "gap longer than 2 km" };
    total += d;
  }
  if (total < 5000) return { ok: false, reason: "line shorter than 5 km" };
  return { ok: true, length: total };
}

/** Cumulative-length table for interpolation. */
function build(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i += 1) cum.push(cum[i - 1] + meters(points[i - 1], points[i]));
  return { points, cum, length: cum[cum.length - 1] };
}

function along(line, dist) {
  const d = Math.min(Math.max(dist, 0), line.length);
  let i = 1;
  while (i < line.cum.length - 1 && line.cum[i] < d) i += 1;
  const a = line.points[i - 1];
  const b = line.points[i];
  const seg = line.cum[i] - line.cum[i - 1] || 1;
  const t = (d - line.cum[i - 1]) / seg;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/**
 * Build the demo path, or explain why it is unavailable. Never invents
 * coordinates: an invalid line gives { ok: false, reason }.
 */
export function createDemoPath(outbound = CORRIDOR, inbound = RETURN_CORRIDOR) {
  const a = validateLine(outbound);
  if (!a.ok) return { ok: false, reason: `Malanday to Recto line: ${a.reason}` };
  const b = validateLine(inbound);
  if (!b.ok) return { ok: false, reason: `Recto to Malanday line: ${b.reason}` };
  const out = build(outbound);
  const back = build(inbound);
  const period = (out.length + back.length) / DEMO_SPEED_MS * 1000;
  return {
    ok: true,
    periodMs: period,
    /** Deterministic position at clock time tMs. */
    at(tMs) {
      const s = ((tMs % period) + period) % period / 1000 * DEMO_SPEED_MS;
      return s <= out.length
        ? { latlng: along(out, s), direction: "MALANDAY-RECTO" }
        : { latlng: along(back, s - out.length), direction: "RECTO-MALANDAY" };
    },
  };
}

/**
 * Should the demo show? Off when the build sets VITE_PUBLIC_DEMO_JEEP=off,
 * the URL has ?demo=off, or the viewer hid it (stored per browser).
 * Real vehicles are unaffected by any of these.
 */
export function demoEnabled({ env, search, stored }) {
  if (String(env ?? "").toLowerCase() === "off") return false;
  const q = new URLSearchParams(search || "").get("demo");
  if (q && q.toLowerCase() === "off") return false;
  if (q && q.toLowerCase() === "on") return true;
  return stored !== "off";
}
