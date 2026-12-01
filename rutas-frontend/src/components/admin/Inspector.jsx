import { Link } from "react-router-dom";
import {
  TIME_WINDOWS, DIRECTION_LABEL, fmtDay, fmtPct, scopedPath, stretchPlaces, stretchFacts,
} from "../../utils/serviceScope";
import { capacityStatus, METRIC_TEXT } from "./definitions";

/**
 * Shared inspector building blocks. Every route-wide figure on Overview,
 * Demand Hotspots and Stop Zones is rendered through these, from the same
 * service-summary response, so the wording, units and empty states match.
 */

export function HowCalculated({ keys = Object.keys(METRIC_TEXT), extra }) {
  return (
    <details className="rs-how">
      <summary>How these figures are calculated</summary>
      <ul>
        {keys.map((k) => <li key={k}>{METRIC_TEXT[k]}</li>)}
        {extra}
      </ul>
    </details>
  );
}

/** Load factor with its capacity status as TEXT, not colour alone. */
export function LoadValue({ pct, digits = 0 }) {
  if (pct == null) return <span className="rs-muted">No observations</span>;
  const st = capacityStatus(pct);
  return (
    <span className="rs-load">
      <span className="rs-load-dot" style={{ background: st.fill }} aria-hidden="true" />
      <span style={{ color: st.on }}>{Number(pct).toFixed(digits)}%</span>
      <span className="rs-load-label">{st.label.toLowerCase()}</span>
    </span>
  );
}

/**
 * Time windows by direction. Empty windows say "No observations"; a window
 * with readings from fewer than 3 trips is marked as thin evidence.
 */
export function WindowTable({ summary, directions, caption }) {
  const rows = summary?.windows ?? [];
  const dirs = directions ?? [...new Set(rows.map((r) => r.direction))];
  return (
    <div className="rs-tablewrap">
      <table className="rs-table rs-table--readable">
        <caption className="rs-sr">{caption ?? "Occupancy by time window"}</caption>
        <thead>
          <tr>
            <th scope="col">Direction</th>
            <th scope="col">Time window (Manila)</th>
            <th scope="col" className="rs-num">Trips</th>
            <th scope="col" className="rs-num">Vehicles</th>
            <th scope="col" className="rs-num">Readings</th>
            <th scope="col">Mean load (% of seats)</th>
            <th scope="col" className="rs-num">Readings above seats</th>
            <th scope="col" className="rs-num">Most aboard</th>
          </tr>
        </thead>
        <tbody>
          {dirs.flatMap((d) => TIME_WINDOWS.map((w) => {
            const r = rows.find((x) => x.direction === d && x.window === w.name);
            const empty = !r || !r.readings;
            return (
              <tr key={`${d}-${w.name}`}>
                <td data-label="Direction">{DIRECTION_LABEL[d] ?? d}</td>
                <td data-label="Window">{w.name} <span className="rs-muted">{w.range}</span></td>
                {empty ? (
                  <td data-label="Observations" colSpan={6} className="rs-muted">No observations in this window</td>
                ) : (
                  <>
                    <td data-label="Trips" className="rs-num">
                      {r.trips}
                      {r.trips < 3 && <span className="rs-thin" title="Fewer than 3 trips: describes these trips only"> · few trips</span>}
                    </td>
                    <td data-label="Vehicles" className="rs-num">{r.vehicles}</td>
                    <td data-label="Readings" className="rs-num">{r.readings.toLocaleString()}</td>
                    <td data-label="Mean load"><LoadValue pct={r.mean_load_factor_pct} /></td>
                    <td data-label="Above seats" className="rs-num">{fmtPct(r.above_capacity_pct)}</td>
                    <td data-label="Most aboard" className="rs-num">{r.max_occupancy ?? "—"}</td>
                  </>
                )}
              </tr>
            );
          }))}
        </tbody>
      </table>
    </div>
  );
}

/** One row per service day, for ranges. Never merges days without saying so. */
export function DailyTable({ summary }) {
  const days = summary?.days ?? [];
  if (days.length === 0) return null;
  return (
    <div className="rs-tablewrap">
      <table className="rs-table rs-table--readable">
        <caption className="rs-sr">Comparison by service day</caption>
        <thead>
          <tr>
            <th scope="col">Service day</th>
            <th scope="col" className="rs-num">Trips</th>
            <th scope="col">By direction</th>
            <th scope="col" className="rs-num">Vehicles</th>
            <th scope="col" className="rs-num">Readings</th>
            <th scope="col">Mean load (% of seats)</th>
            <th scope="col" className="rs-num">Readings above seats</th>
          </tr>
        </thead>
        <tbody>
          {days.map((d) => (
            <tr key={d.date}>
              <td data-label="Service day">{fmtDay(d.date)}</td>
              <td data-label="Trips" className="rs-num">{d.trips}</td>
              <td data-label="By direction">
                {Object.entries(d.trips_by_direction ?? {})
                  .map(([k, n]) => `${DIRECTION_LABEL[k] ?? k}: ${n}`).join(" · ") || "—"}
              </td>
              <td data-label="Vehicles" className="rs-num">{d.vehicles}</td>
              <td data-label="Readings" className="rs-num">{d.readings.toLocaleString()}</td>
              <td data-label="Mean load"><LoadValue pct={d.mean_load_factor_pct} /></td>
              <td data-label="Above seats" className="rs-num">{fmtPct(d.above_capacity_pct)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TONE_WORD = { attention: "Needs attention", watch: "Watch", info: "Note" };

export function AttentionList({ items, emptyText, scope }) {
  if (!items || items.length === 0) {
    return <p className="rs-attn-empty">{emptyText ?? "Nothing in this selection stands out from the evidence available."}</p>;
  }
  return (
    <ul className="rs-attn">
      {items.map((it, i) => (
        <li key={i} className={`rs-attn-item rs-attn-item--${it.tone}`}>
          <div className="rs-attn-head">
            <span className="rs-attn-tag">{TONE_WORD[it.tone]}</span>
            <h3 className="rs-attn-title">{it.title}</h3>
          </div>
          <p className="rs-attn-body">{it.body}</p>
          {it.where !== undefined && (
            it.where === null ? <p className="rs-attn-scope">Finding where on the route…</p>
              : it.where.length === 0
                ? <p className="rs-attn-scope">No single stretch of road averaged above the seats: the load was spread along the route.</p>
                : (
                  <ul className="rs-where" aria-label="Where on the route">
                    {it.where.map((s) => (
                      <li key={`${s.start_m}-${s.end_m}`}>
                        <b>{stretchPlaces(s)}</b><span>{stretchFacts(s)}</span>
                      </li>
                    ))}
                  </ul>
                )
          )}
          {it.scope && <p className="rs-attn-scope">Based on: {it.scope}</p>}
          <p className="rs-attn-action"><b>Possible follow-up:</b> {it.action}</p>
          {it.link && (
            <Link className="rs-attn-link" to={it.link.scoped && scope ? scopedPath(it.link.to, scope) : it.link.to}>
              {it.link.label} →
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}
