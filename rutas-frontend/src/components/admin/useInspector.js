import { useState, useEffect, useRef, useCallback } from "react";
import { getServiceSummary } from "../../services/api";
import { requestErrorText as errorText } from "../../utils/serviceScope";

/**
 * Refresh token for the app-style inspector pages: reload() bumps it, and
 * useSummary / useStopAreas skip their client copies once.
 */
export function useRefresh() {
  const [token, setToken] = useState(0);
  const reload = useCallback(() => setToken((n) => n + 1), []);
  return [token, reload];
}

/**
 * One GET /analytics/service-summary for a query:
 *   { allDays: true, direction }       every recorded service day
 *   { tripId, direction }              one trip
 *   { dateFrom, dateTo, direction }    a range of service days (<= 92)
 * A null query waits (nothing is requested).
 */
export function useSummary(query, token = 0) {
  const key = query
    ? JSON.stringify([query.tripId ?? null, Boolean(query.allDays), query.dateFrom ?? null,
      query.dateTo ?? null, query.direction ?? "ALL", token])
    : "";
  const seen = useRef(token);
  const [res, setRes] = useState({ key: null, data: null, error: null });

  useEffect(() => {
    if (!query) return undefined;
    let cancelled = false;
    const force = seen.current !== token;
    seen.current = token;
    getServiceSummary(query, { force })
      .then((r) => { if (!cancelled) setRes({ key, data: r.data, error: null }); })
      .catch((e) => { if (!cancelled) setRes({ key, data: null, error: errorText(e, "the trip summary") }); });
    return () => { cancelled = true; };
    // key encodes the query and the token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const current = Boolean(query) && res.key === key;
  return {
    data: current ? res.data : null,
    error: current ? res.error : null,
    loading: Boolean(query) && !current,
  };
}

/**
 * Height for a map so it ends at the bottom of the screen (minus `reserve`
 * px for the legend under it), never below `min`. Attach the returned ref
 * callback to the map's wrapper; the height follows window resizes.
 */
export function useFitHeight(reserve = 48, min = 260) {
  const [node, setNode] = useState(null);
  const [height, setHeight] = useState(null);
  useEffect(() => {
    if (!node) return undefined;
    let frame = 0;
    const fit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const main = node.closest(".admin-main");
        const scrolled = (main && main.scrollHeight > main.clientHeight ? main.scrollTop : 0) + window.scrollY;
        const top = node.getBoundingClientRect().top + scrolled;
        setHeight(Math.max(min, Math.round(window.innerHeight - top - reserve)));
      });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("resize", fit); };
  }, [node, reserve, min]);
  return [setNode, height];
}
