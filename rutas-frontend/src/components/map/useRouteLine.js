import { useEffect, useState } from "react";
import { getRouteGeometry } from "../../services/api";

/**
 * The display route of a direction, from the backend (GET /analytics/route-geometry).
 *
 * One source of truth for the route line: trip paths are cut from this
 * geometry and hotspot / stop markers are placed on it, so every map that draws
 * the route line draws exactly this. It is static, so it is fetched once per
 * session and shared; a failed fetch is forgotten so the next map retries.
 * Returns null until it has loaded (or if it is unavailable) — callers draw no
 * route line rather than a different one.
 */
let cache = null;

function loadRouteGeometry() {
  if (!cache) {
    cache = getRouteGeometry()
      .then(r => r.data?.directions || {})
      .catch(e => { cache = null; throw e; });
  }
  return cache;
}

export function useRouteLine(direction) {
  const [lines, setLines] = useState(null);
  useEffect(() => {
    let alive = true;
    loadRouteGeometry().then(d => { if (alive) setLines(d); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const line = direction && lines ? lines[direction] : null;
  return Array.isArray(line) && line.length > 1 ? line : null;
}

/** Test hook: forget the cached geometry. */
export function _resetRouteLineCache() { cache = null; }
