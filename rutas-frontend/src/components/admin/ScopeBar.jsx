import { useId } from "react";
import {
  DIRECTION_LABEL, DIRECTIONS, fmtDay, describeScope, isSingleDay, plural,
} from "../../utils/serviceScope";

/**
 * The one filter bar for the inspector pages: service day (or a range of
 * days) and direction. The selection lives in the URL, so every page shows
 * the same scope and a link carries it.
 *
 * allowAll=false hides "Both directions" (maps and stop areas are drawn one
 * direction at a time: the two sides of the road stop at different places).
 */
export default function ScopeBar({
  scope, setScope, availableDays, summary, allowAll = true,
  allowAllDays = false, onRefresh, refreshing,
}) {
  const id = useId();
  const range = !isSingleDay(scope) && (scope.dateFrom || scope.dateTo);
  const days = availableDays ?? [];
  const dayOptions = days.some((d) => d.date === scope.dateFrom) || !scope.dateFrom
    ? days
    : [{ date: scope.dateFrom, trips: 0 }, ...days];

  const setMode = (mode) => {
    if (mode === "day") {
      const d = scope.dateTo || days[0]?.date || null;
      setScope({ dateFrom: d, dateTo: d });
    } else if (mode === "range") {
      const to = scope.dateTo || days[0]?.date || null;
      const from = days[Math.min(6, days.length - 1)]?.date || to;
      setScope({ dateFrom: from && to && from > to ? to : from, dateTo: to });
    } else {
      setScope({ dateFrom: null, dateTo: null });
    }
  };
  const mode = !scope.dateFrom ? "all" : range ? "range" : "day";
  const excluded = summary?.eligibility?.excluded ?? {};
  const excludedText = Object.entries(excluded).map(([k, n]) => `${n} ${k.toLowerCase()}`).join(", ");

  return (
    <section className="rs-scope" aria-label="Data selection">
      <div className="rs-controls rs-scope-controls">
        <div className="rs-field">
          <label className="rs-field-label" htmlFor={`${id}-mode`}>Service days</label>
          <select id={`${id}-mode`} className="rs-select" value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="day">One day</option>
            <option value="range">Date range</option>
            {allowAllDays && <option value="all">All days</option>}
          </select>
        </div>

        {mode === "day" && (
          <div className="rs-field">
            <label className="rs-field-label" htmlFor={`${id}-day`}>Day (Manila time)</label>
            <select
              id={`${id}-day`} className="rs-select" value={scope.dateFrom ?? ""}
              onChange={(e) => setScope({ dateFrom: e.target.value, dateTo: e.target.value })}
            >
              {dayOptions.length === 0 && <option value="">No recorded days</option>}
              {dayOptions.map((d) => (
                <option key={d.date} value={d.date}>
                  {fmtDay(d.date)} · {d.trips ? plural(d.trips, "completed trip") : "no recorded trips"}
                </option>
              ))}
            </select>
          </div>
        )}

        {mode === "range" && (
          <>
            <div className="rs-field">
              <label className="rs-field-label" htmlFor={`${id}-from`}>From</label>
              <input id={`${id}-from`} type="date" className="rs-select" value={scope.dateFrom ?? ""}
                max={scope.dateTo ?? undefined}
                onChange={(e) => e.target.value && setScope({ dateFrom: e.target.value })} />
            </div>
            <div className="rs-field">
              <label className="rs-field-label" htmlFor={`${id}-to`}>To</label>
              <input id={`${id}-to`} type="date" className="rs-select" value={scope.dateTo ?? ""}
                min={scope.dateFrom ?? undefined}
                onChange={(e) => e.target.value && setScope({ dateTo: e.target.value })} />
            </div>
          </>
        )}

        <div className="rs-field">
          <label className="rs-field-label" htmlFor={`${id}-dir`}>Direction</label>
          <select id={`${id}-dir`} className="rs-select" value={scope.direction}
            onChange={(e) => setScope({ direction: e.target.value })}>
            {allowAll && <option value="ALL">{DIRECTION_LABEL.ALL}</option>}
            {DIRECTIONS.map((d) => <option key={d} value={d}>{DIRECTION_LABEL[d]}</option>)}
          </select>
        </div>

        {onRefresh && (
          <button type="button" className="rs-btn rs-scope-refresh" onClick={onRefresh} disabled={refreshing}>
            {refreshing ? "Loading…" : "Refresh"}
          </button>
        )}
      </div>

      <p className="rs-scope-line" role="status" aria-live="polite">
        <strong>{scope.dateFrom || !allowAllDays ? describeScope(scope) : `All recorded days · ${DIRECTION_LABEL[scope.direction]}`}</strong>
        {summary && (
          <>
            {" · "}{plural(summary.totals.trips, "eligible trip")}
            {" · "}{plural(summary.totals.vehicles, "vehicle")}
            {" · "}{summary.totals.readings.toLocaleString()} readings
            {summary.scope.service_days.length > 1 && ` · ${summary.scope.service_days.length} service days`}
          </>
        )}
      </p>
      {summary && (
        <p className="rs-scope-rule">
          Counted: {summary.eligibility.rule}
          {excludedText && ` Not counted here: ${excludedText}.`} Times are Manila time.
        </p>
      )}
    </section>
  );
}
