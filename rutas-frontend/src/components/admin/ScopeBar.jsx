import { useId } from "react";
import {
  DIRECTION_LABEL, DIRECTIONS, fmtDay, describeScope, isSingleDay, plural, addDays, daysBetween, MAX_DAYS,
} from "../../utils/serviceScope";

/**
 * The one filter bar for the inspector pages: service day (or a range of
 * days) and direction. The selection lives in the URL, so every page shows
 * the same scope and a link carries it.
 *
 * allowAll=false hides "Both directions" (maps and stop areas are drawn one
 * direction at a time: the two sides of the road stop at different places).
 * A range is limited to MAX_DAYS service days, the same bound as the API:
 * moving one end past it moves the other end with it.
 */
export default function ScopeBar({
  scope, setScope, availableDays, summary, allowAll = true, onRefresh, refreshing,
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
    } else {
      const to = scope.dateTo || days[0]?.date || null;
      if (to) setScope({ dateFrom: addDays(to, -6), dateTo: to });
    }
  };
  const mode = range ? "range" : "day";
  const setFrom = (v) => {
    if (!v) return;
    const to = scope.dateTo && v <= scope.dateTo ? scope.dateTo : v;
    setScope({ dateFrom: v, dateTo: daysBetween(v, to) > MAX_DAYS ? addDays(v, MAX_DAYS - 1) : to });
  };
  const setTo = (v) => {
    if (!v) return;
    const from = scope.dateFrom && scope.dateFrom <= v ? scope.dateFrom : v;
    setScope({ dateFrom: daysBetween(from, v) > MAX_DAYS ? addDays(v, -(MAX_DAYS - 1)) : from, dateTo: v });
  };
  const excluded = summary?.eligibility?.excluded ?? {};
  const excludedText = Object.entries(excluded).map(([k, n]) => `${n} ${k.toLowerCase()}`).join(", ");

  return (
    <section className="rs-scope" aria-label="Data selection">
      <div className="rs-controls rs-scope-controls">
        <div className="rs-field">
          <label className="rs-field-label" htmlFor={`${id}-mode`}>Service days</label>
          <select id={`${id}-mode`} className="rs-select" value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="day">One day</option>
            <option value="range">Date range (up to {MAX_DAYS} days)</option>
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
                onChange={(e) => setFrom(e.target.value)} />
            </div>
            <div className="rs-field">
              <label className="rs-field-label" htmlFor={`${id}-to`}>To</label>
              <input id={`${id}-to`} type="date" className="rs-select" value={scope.dateTo ?? ""}
                onChange={(e) => setTo(e.target.value)} />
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
        <strong>{describeScope(scope)}</strong>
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
          {excludedText && ` Not counted here: ${excludedText}.`} Service day = Manila date the trip started; times are Manila time.
        </p>
      )}
    </section>
  );
}
