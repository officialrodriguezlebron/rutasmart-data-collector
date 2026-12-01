import { useState, useEffect, useRef } from "react";
import { getStopAreas } from "../../services/api";
import { requestErrorText as errorText } from "../../utils/serviceScope";

/**
 * Stop areas and route heat for EVERY eligible trip of one direction in the
 * scope (GET /analytics/stop-areas). Same eligibility as the summary, so the
 * "of N trips" denominator is the summary's trip count for that direction.
 * A scope too large to compute is refused by the API with its counts; it is
 * shown as such, never as a partial ranking.
 */
export function useStopAreas(scope, direction, token = 0) {
  // A scope is dates, every recorded day (allDays) or one trip (tripId).
  const ok = Boolean(scope?.tripId || scope?.allDays || (scope?.dateFrom && scope?.dateTo))
    && Boolean(direction) && direction !== "ALL";
  const key = ok
    ? `${scope.tripId ?? ""}|${scope.allDays ? "all" : ""}|${scope.dateFrom}|${scope.dateTo}|${direction}|${token}`
    : "";
  const [res, setRes] = useState({ key: null, data: null, error: null });
  // A Refresh (token change) must bypass the one-minute client copy; the
  // server's cache is keyed on the trips' data, so it recomputes only if needed.
  const seenToken = useRef(token);

  useEffect(() => {
    if (!ok) return undefined;
    let cancelled = false;
    const force = seenToken.current !== token;
    seenToken.current = token;
    getStopAreas({
      dateFrom: scope.dateFrom, dateTo: scope.dateTo, allDays: scope.allDays, tripId: scope.tripId, direction,
    }, { force })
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
