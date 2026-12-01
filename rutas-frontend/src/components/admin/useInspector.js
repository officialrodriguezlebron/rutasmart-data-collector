import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { getServiceSummary, getOccupancySegments } from "../../services/api";
import {
  requestErrorText as errorText, DIRECTIONS, fmtDay, daysBetween, MAX_DAYS,
} from "../../utils/serviceScope";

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
        // Scroll offset of the nearest scrolling container (the admin main
        // column, a full-screen overlay) or, failing that, the window.
        let el = node.parentElement;
        let scrolled = null;
        while (el && scrolled == null) {
          const oy = getComputedStyle(el).overflowY;
          if (oy === "auto" || oy === "scroll") scrolled = el.scrollTop;
          el = el.parentElement;
        }
        const top = node.getBoundingClientRect().top + (scrolled ?? window.scrollY);
        setHeight(Math.max(min, Math.round(window.innerHeight - top - reserve)));
      });
    };
    fit();
    window.addEventListener("resize", fit);
    // Content above the map can appear after it (a summary line, a banner):
    // re-measure whenever the page column changes size.
    const column = node.closest(".rs-app");
    const ro = column && typeof ResizeObserver !== "undefined" ? new ResizeObserver(fit) : null;
    ro?.observe(column);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("resize", fit); ro?.disconnect(); };
  }, [node, reserve, min]);
  return [setNode, height];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Day and direction selection in the URL (?from, ?to, ?dir), shared by
 * Overview, Stop Zones and Export. No dates = every recorded day.
 * pickDay: tap a day for that day alone; with one day chosen, tap another
 * to include the days between (up to MAX_DAYS).
 */
export function useDaySelection({ allowAll = false, defaultDirection = "MALANDAY-RECTO" } = {}) {
  const [params, setParams] = useSearchParams();
  const [hint, setHint] = useState(null);
  const rawFrom = params.get("from") ?? "";
  const rawTo = params.get("to") ?? "";
  const from = DATE_RE.test(rawFrom) ? rawFrom : null;
  const to = from && DATE_RE.test(rawTo) && rawTo >= from ? rawTo : from;
  const rawDir = params.get("dir");
  const direction = DIRECTIONS.includes(rawDir) || (allowAll && rawDir === "ALL") ? rawDir : defaultDirection;

  const setQuery = useCallback((next) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) { if (v) p.set(k, v); else p.delete(k); }
    p.delete("date");
    setParams(p, { replace: true });
  }, [params, setParams]);

  const pickDay = (d) => {
    if (from && from === to && d !== from) {
      const [x, y] = d < from ? [d, from] : [from, d];
      if (daysBetween(x, y) <= MAX_DAYS) { setHint(null); setQuery({ from: x, to: y }); return; }
      setHint(`A range can cover at most ${MAX_DAYS} days. Showing ${fmtDay(d)} only.`);
    } else setHint(null);
    setQuery({ from: d, to: d });
  };
  const allDays = () => { setHint(null); setQuery({ from: null, to: null }); };
  const setDirection = (d) => setQuery({ dir: d });
  const inRange = (d) => Boolean(from) && d >= from && d <= to;
  const scope = useMemo(() => (from ? { dateFrom: from, dateTo: to } : { allDays: true }), [from, to]);
  const rangeText = !from ? "All dates" : from === to ? fmtDay(from) : `${fmtDay(from)} to ${fmtDay(to)}`;

  return { from, to, direction, scope, rangeText, hint, pickDay, allDays, setDirection, inRange, setQuery };
}

/**
 * GET /analytics/occupancy-segments for a query ({dateFrom, dateTo} or
 * {allDays}, direction, window). A null query waits. A refusal (413: too
 * many trips) is reported with its own message, never as an empty result.
 */
export function useOccupancy(query, token = 0) {
  const key = query
    ? JSON.stringify([Boolean(query.allDays), query.dateFrom ?? null, query.dateTo ?? null,
      query.direction, query.window ?? "ALL", token])
    : "";
  const seen = useRef(token);
  const [res, setRes] = useState({ key: null, data: null, error: null });
  useEffect(() => {
    if (!query) return undefined;
    let cancelled = false;
    const force = seen.current !== token;
    seen.current = token;
    getOccupancySegments(query, { force })
      .then((r) => { if (!cancelled) setRes({ key, data: r.data, error: null }); })
      .catch((e) => {
        if (cancelled) return;
        const d = e?.response?.data?.detail;
        const msg = e?.response?.status === 413 && d?.message ? d.message : errorText(e, "the occupancy segments");
        setRes({ key, data: null, error: msg });
      });
    return () => { cancelled = true; };
    // key encodes the query and the token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const current = Boolean(query) && res.key === key;
  return { data: current ? res.data : null, error: current ? res.error : null, loading: Boolean(query) && !current };
}
