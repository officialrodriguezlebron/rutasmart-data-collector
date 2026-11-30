import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { getServiceSummary, getStopAreas } from "../../services/api";
import { parseScope, scopeToParams, TIMEZONE, defaultRange } from "../../utils/serviceScope";

/** Today's date in Manila, YYYY-MM-DD. */
function manilaToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE }).format(new Date());
}

function errorText(e, what) {
  const s = e?.response?.status;
  const detail = e?.response?.data?.detail;
  if (s === 403 || s === 401) return `This account is not authorised to read ${what}.`;
  if (s === 429) return "Too many requests just now. Wait a minute, then use Refresh.";
  if (s === 503) return "The server is busy computing other results. Try again shortly.";
  if (s === 413) return detail?.message ?? "This selection is too large. Choose fewer days.";
  if (s === 400) return typeof detail === "string" ? detail : "That date selection is not valid.";
  return `Could not load ${what}. Check the connection, then use Refresh.`;
}

/**
 * The page scope (service days + direction) from the URL, and the service
 * summary for it.
 *
 * With no date in the URL the scope resolves to the latest service day that
 * has completed trips, or (spanDays) to the spanDays-day window ending on it.
 * Every request carries both dates and at most 92 days, the same bound the
 * API enforces. The resolved default is not written to the URL, so "latest"
 * stays latest; choosing a date does write it.
 */
export function useServiceScope({ allowAll = true, defaultDirection = "ALL", spanDays = 1 } = {}) {
  const [params, setParams] = useSearchParams();
  const urlScope = useMemo(
    () => parseScope(params, { allowAll, defaultDirection }),
    [params, allowAll, defaultDirection],
  );

  const [available, setAvailable] = useState(null);
  const [availErr, setAvailErr] = useState(null);
  const [token, setToken] = useState(0);
  // An explicit Refresh bypasses the short API cache once, then normal reads resume.
  const forceRef = useRef(false);

  // The list of service days: one cheap request scoped to today.
  useEffect(() => {
    let cancelled = false;
    const today = manilaToday();
    getServiceSummary({ dateFrom: today, dateTo: today, direction: "ALL" }, { force: forceRef.current })
      .then((r) => { if (!cancelled) { setAvailable(r.data.available_days ?? []); setAvailErr(null); } })
      .catch((e) => { if (!cancelled) setAvailErr(errorText(e, "the list of service days")); });
    return () => { cancelled = true; };
  }, [token]);

  const scope = useMemo(() => {
    if (urlScope.dateFrom) return urlScope;
    const latest = available?.[0]?.date ?? null;
    if (!latest) return urlScope;
    return { ...urlScope, ...defaultRange(latest, spanDays) };
  }, [urlScope, available, spanDays]);

  const ready = Boolean(scope.dateFrom && scope.dateTo);
  const key = `${scope.dateFrom}|${scope.dateTo}|${scope.direction}|${token}`;
  const [result, setResult] = useState({ key: null, data: null, error: null });

  useEffect(() => {
    if (!ready) return undefined;
    let cancelled = false;
    const force = forceRef.current;
    forceRef.current = false;
    getServiceSummary(scope, { force })
      .then((r) => { if (!cancelled) setResult({ key, data: r.data, error: null }); })
      .catch((e) => { if (!cancelled) setResult({ key, data: null, error: errorText(e, "the trip summary") }); });
    return () => { cancelled = true; };
    // key encodes scope and token.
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
    forceRef.current = true;
    setToken((n) => n + 1);
  }, []);

  const current = result.key === key;
  const noDays = available != null && available.length === 0 && !urlScope.dateFrom;
  return {
    scope,
    setScope,
    availableDays: available ?? [],
    summary: current ? result.data : null,
    error: availErr || (current ? result.error : null),
    loading: !noDays && !(current && (result.data || result.error)) && !availErr,
    noDays,
    reload,
    token,
    params,
  };
}

/**
 * Stop areas and route heat for EVERY eligible trip of one direction in the
 * scope (GET /analytics/stop-areas). Same eligibility as the summary, so the
 * "of N trips" denominator is the summary's trip count for that direction.
 * A scope too large to compute is refused by the API with its counts; it is
 * shown as such, never as a partial ranking.
 */
export function useStopAreas(scope, direction, token = 0) {
  const ok = Boolean(scope?.dateFrom && scope?.dateTo) && direction !== "ALL";
  const key = ok ? `${scope.dateFrom}|${scope.dateTo}|${direction}|${token}` : "";
  const [res, setRes] = useState({ key: null, data: null, error: null });

  useEffect(() => {
    if (!ok) return undefined;
    let cancelled = false;
    // No client-side force: the API cache is keyed on the trips and their
    // readings, so a Refresh after new data still gets a fresh result.
    getStopAreas({ dateFrom: scope.dateFrom, dateTo: scope.dateTo, direction })
      .then((r) => { if (!cancelled) setRes({ key, data: r.data, error: null }); })
      .catch((e) => { if (!cancelled) setRes({ key, data: null, error: errorText(e, "stop areas") }); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const current = ok && res.key === key;
  const data = current ? res.data : null;
  return {
    data,
    areas: data?.areas ?? [],
    segments: data?.segments ?? null,
    coverage: data?.coverage ?? null,
    loading: ok && !current,
    error: current ? res.error : null,
  };
}
