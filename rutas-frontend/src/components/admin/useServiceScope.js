import { useState, useEffect, useMemo, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { getServiceSummary } from "../../services/api";
import { fetchMergedCorridor, clearCorridorCache } from "./useCorridorAnalytics";
import {
  parseScope, scopeToParams, eligibleIdsFor, TIMEZONE,
} from "../../utils/serviceScope";
import { MERGED_TRIP_LIMIT } from "../../utils/corridorSelection";

/** Today's date in Manila, YYYY-MM-DD. */
function manilaToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE }).format(new Date());
}

function errorText(e, what) {
  const s = e?.response?.status;
  if (s === 403 || s === 401) return `This account is not authorised to read ${what}.`;
  if (s === 429) return "Too many requests just now. Wait a minute, then use Refresh.";
  if (s === 400) return e?.response?.data?.detail || "That date selection is not valid.";
  return `Could not load ${what}. Check the connection, then use Refresh.`;
}

/**
 * The page scope (service days + direction) from the URL, and the service
 * summary for it.
 *
 * With no date in the URL the scope resolves to the latest service day that
 * has completed trips (or, with allDaysByDefault, to every day). The
 * resolved dates are not written back to the URL, so "latest day" stays
 * "latest day" on the next visit; choosing a date does write it.
 */
export function useServiceScope({ allowAll = true, defaultDirection = "ALL", allDaysByDefault = false } = {}) {
  const [params, setParams] = useSearchParams();
  const urlScope = useMemo(
    () => parseScope(params, { allowAll, defaultDirection }),
    [params, allowAll, defaultDirection],
  );

  const [available, setAvailable] = useState(null);
  const [availErr, setAvailErr] = useState(null);
  const [token, setToken] = useState(0);
  const [force, setForce] = useState(false);

  // The list of service days: one cheap request scoped to today.
  useEffect(() => {
    let cancelled = false;
    const today = manilaToday();
    getServiceSummary({ dateFrom: today, dateTo: today, direction: "ALL" }, { force })
      .then((r) => { if (!cancelled) { setAvailable(r.data.available_days ?? []); setAvailErr(null); } })
      .catch((e) => { if (!cancelled) setAvailErr(errorText(e, "the list of service days")); });
    return () => { cancelled = true; };
    // force is read with token; token drives refetching.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const scope = useMemo(() => {
    if (urlScope.dateFrom || allDaysByDefault) return urlScope;
    const latest = available?.[0]?.date ?? null;
    return { ...urlScope, dateFrom: latest, dateTo: latest };
  }, [urlScope, available, allDaysByDefault]);

  const ready = Boolean(scope.dateFrom) || allDaysByDefault;
  const key = `${scope.dateFrom}|${scope.dateTo}|${scope.direction}|${token}`;
  const [result, setResult] = useState({ key: null, data: null, error: null });

  useEffect(() => {
    if (!ready) return undefined;
    let cancelled = false;
    getServiceSummary(scope, { force })
      .then((r) => { if (!cancelled) setResult({ key, data: r.data, error: null }); })
      .catch((e) => { if (!cancelled) setResult({ key, data: null, error: errorText(e, "the trip summary") }); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready]);

  const setScope = useCallback((next) => {
    const merged = { ...scope, ...next };
    const p = scopeToParams(merged);
    // Keep unrelated params (e.g. ?trip=) intact.
    for (const [k, v] of params.entries()) if (!["date", "from", "to", "dir"].includes(k)) p.set(k, v);
    setParams(p, { replace: true });
  }, [scope, params, setParams]);

  const reload = useCallback(() => {
    clearCorridorCache();
    setForce(true);
    setToken((n) => n + 1);
  }, []);

  const current = result.key === key;
  const noDays = available != null && available.length === 0 && !urlScope.dateFrom && !allDaysByDefault;
  return {
    scope,
    setScope,
    availableDays: available ?? [],
    summary: current ? result.data : null,
    error: availErr || (current ? result.error : null),
    loading: !noDays && !(current && (result.data || result.error)) && !availErr,
    noDays,
    reload,
    params,
  };
}

/**
 * Detected stop areas (DBSCAN clusters with support counts) for the
 * summary's eligible trips in ONE direction. Uses the shared merged-run
 * cache, so Overview, Demand Hotspots and Stop Zones reuse one computation
 * for the same trips.
 */
export function useStopAreas(summary, direction) {
  const allIds = useMemo(() => eligibleIdsFor(summary, direction), [summary, direction]);
  const sentIds = useMemo(
    () => (direction === "ALL" ? "" : allIds.slice(0, MERGED_TRIP_LIMIT).join(",")),
    [allIds, direction],
  );
  const [res, setRes] = useState({ ids: null, data: null, error: null });

  useEffect(() => {
    if (!sentIds) return undefined;
    let cancelled = false;
    fetchMergedCorridor(sentIds)
      .then((d) => { if (!cancelled) setRes({ ids: sentIds, data: d, error: null }); })
      .catch((e) => {
        if (cancelled) return;
        const s = e?.response?.status;
        setRes({
          ids: sentIds, data: null,
          error: s === 429
            ? "Stop detection is rate limited. Wait about a minute, then use Refresh."
            : s === 404 ? "No GPS readings were found for these trips."
              : "Stop areas could not be computed for this selection.",
        });
      });
    return () => { cancelled = true; };
  }, [sentIds]);

  const current = res.ids === sentIds && Boolean(sentIds);
  const data = current ? res.data : null;
  return {
    sentIds,
    tripCount: allIds.length,
    truncated: allIds.length > MERGED_TRIP_LIMIT,
    data,
    dbscan: data?.dbscan ?? null,
    clusters: data?.dbscan?.clusters ?? [],
    loading: Boolean(sentIds) && !current,
    error: current ? res.error : null,
  };
}
