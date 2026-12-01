import { useEffect, useState } from "react";
import { useMap } from "react-leaflet";
import {
  DIRECTIONS, DIRECTION_LABEL, TIME_WINDOWS, fmtDay, fmtPct, plural, peakWindow,
  stopAreaSentence, stopAreaFollowUp, stretchesFor, stretchPlaces, stretchFacts,
} from "../../utils/serviceScope";
import { capacityStatus } from "./definitions";
import { LoadValue } from "./Inspector";

/**
 * App-style building blocks for the inspector pages: one phone-width
 * column, a sticky tab bar and large touch targets, the same on desktop
 * and on a phone.
 */

/** Sticky tab bar (WAI-ARIA tabs; arrow keys move between tabs). */
export function Tabs({ tabs, value, onChange, label }) {
  const move = (e, i) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    onChange(next.id);
    document.getElementById(`rs-tab-${next.id}`)?.focus();
  };
  return (
    <div className="rs-tabs" role="tablist" aria-label={label}>
      {tabs.map((t, i) => {
        const on = value === t.id;
        return (
          <button
            key={t.id} id={`rs-tab-${t.id}`} type="button" role="tab"
            aria-selected={on} aria-controls={`rs-panel-${t.id}`} tabIndex={on ? 0 : -1}
            className={`rs-tab${on ? " is-on" : ""}`}
            onClick={() => onChange(t.id)} onKeyDown={(e) => move(e, i)}
          >
            {t.label}
            {t.count != null && <span className="rs-tab-count">{t.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ id, children }) {
  return (
    <div role="tabpanel" id={`rs-panel-${id}`} aria-labelledby={`rs-tab-${id}`} className="rs-tabpanel">
      {children}
    </div>
  );
}

/** Segmented choice: [{ id, label, count? }]. */
export function Segmented({ options, value, onChange, label, disabled }) {
  return (
    <div className="rs-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={value === o.id} disabled={disabled}
          onClick={() => onChange(o.id)}>
          {o.label}
          {o.count != null && <span className="rs-tab-count">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** Direction switch; allowAll adds "Both". */
export function DirectionSwitch({ value, onChange, disabled, allowAll = false }) {
  const options = [
    ...(allowAll ? [{ id: "ALL", label: "Both" }] : []),
    ...DIRECTIONS.map((d) => ({ id: d, label: DIRECTION_LABEL[d] })),
  ];
  return <Segmented options={options} value={value} onChange={onChange} disabled={disabled} label="Direction" />;
}

/**
 * Recorded service days with their trip counts ("All dates" first). The
 * caller's useDaySelection decides what a tap means.
 */
export function DayPicker({ days, loading, sel, title = "Which days?" }) {
  const total = days.reduce((n, d) => n + d.trips, 0);
  return (
    <>
      <h2 className="rs-card-title">{title}</h2>
      <p className="rs-card-note">Days with recorded trips. Tap a day, then another to include the days between.</p>
      {loading ? <p className="rs-muted">Loading recorded days…</p> : (
        <div className="rs-days" role="group" aria-label="Recorded service days">
          <button type="button" className="rs-day" aria-pressed={!sel.from} onClick={sel.allDays}>
            All dates<small>{plural(total, "trip")}</small>
          </button>
          {days.map((d) => (
            <button key={d.date} type="button" className="rs-day" aria-pressed={sel.inRange(d.date)}
              onClick={() => sel.pickDay(d.date)}>
              {fmtDay(d.date)}<small>{plural(d.trips, "trip")}</small>
            </button>
          ))}
        </div>
      )}
      {sel.hint && <p className="rs-item-note" role="status">{sel.hint}</p>}
    </>
  );
}

/**
 * Time windows as cards: the window name and its Manila time range are the
 * headline; the busiest window (peakWindow) is marked.
 */
export function WindowCards({ summary, direction, stretches }) {
  const rows = (summary?.windows ?? []).filter((w) => w.direction === direction);
  const peak = peakWindow(summary, direction)?.window;
  return (
    <ul className="rs-wins">
      {TIME_WINDOWS.map((w) => {
        const r = rows.find((x) => x.window === w.name);
        const empty = !r || !r.readings;
        const isPeak = !empty && peak === w.name;
        const where = stretchesFor(stretches, w.name);
        return (
          <li key={w.name} className={`rs-win${isPeak ? " is-peak" : ""}${empty ? " is-empty" : ""}`}>
            <div className="rs-win-head">
              <span className="rs-win-time">{w.range}</span>
              <span className="rs-win-name">{w.name}</span>
              {isPeak && <span className="rs-win-badge">Busiest</span>}
            </div>
            {empty ? <p className="rs-muted" style={{ margin: 0 }}>No observations in this window</p> : (
              <dl className="rs-win-stats">
                <div><dt>Mean load</dt><dd><LoadValue pct={r.mean_load_factor_pct} /></dd></div>
                <div><dt>Trips</dt><dd>{r.trips}{r.trips < 3 && <span className="rs-thin"> · few</span>}</dd></div>
                <div><dt>Readings above seats</dt><dd>{fmtPct(r.above_capacity_pct)}</dd></div>
                <div><dt>Most aboard</dt><dd>{r.max_occupancy ?? "—"}</dd></div>
              </dl>
            )}
            {where.length > 0 && (
              <ul className="rs-where" aria-label={`Above the seats in ${w.name}`}>
                {where.map((s) => (
                  <li key={`${s.start_m}-${s.end_m}`}>
                    <b>Above seats: {stretchPlaces(s)}</b><span>{stretchFacts(s)}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Stop areas as compact rows that differ at a glance: rank badge in the
 * occupancy colour (dashed when inferred), a bar for the share of trips
 * that stopped, the usual window and the load. Tap a row for the detail.
 */
export function StopAreaRows({ findings, dirTrips, onShow, startRank = 1 }) {
  const [open, setOpen] = useState(null);
  return (
    <ol className="rs-sa-list">
      {findings.map((f, i) => {
        const c = f.cluster;
        const st = capacityStatus(f.meanLoad);
        const share = Math.max(0, Math.min(1, (f.trips ?? 0) / Math.max(dirTrips, 1)));
        const isOpen = open === c.cluster_id;
        return (
          <li key={c.cluster_id} className={`rs-sa${isOpen ? " is-open" : ""}`}>
            <button type="button" className="rs-sa-main" aria-expanded={isOpen}
              onClick={() => setOpen(isOpen ? null : c.cluster_id)}>
              <span className={`rs-sa-rank${f.verified ? "" : " is-inferred"}`}
                style={{ background: st.fill }} aria-hidden="true">{startRank + i}</span>
              <span className="rs-sa-body">
                <span className="rs-sa-name">{f.label.text}</span>
                <span className="rs-sa-bar" aria-hidden="true"><span style={{ width: `${Math.round(share * 100)}%` }} /></span>
                <span className="rs-sa-meta">
                  {f.trips ?? "—"} of {dirTrips} trips
                  {f.topWindow ? ` · ${f.topWindow.name}` : ""}
                  {f.verified ? " · Verified stop" : " · Inferred"}
                  {f.caveats.length > 0 ? " · check note" : ""}
                </span>
              </span>
              <span className="rs-sa-load" style={{ color: st.on }}>
                {f.meanLoad != null ? `${Math.round(f.meanLoad)}%` : "—"}<small>of seats</small>
              </span>
            </button>
            {isOpen && (
              <div className="rs-sa-more">
                <p>{stopAreaSentence(f, dirTrips)}</p>
                <p className="rs-item-meta">
                  {f.vehicles != null ? `${plural(f.vehicles, "vehicle")} · ` : ""}
                  {f.visits != null ? `${plural(f.visits, "stop visit")} · ` : ""}
                  mean occupancy <LoadValue pct={f.meanLoad} />
                </p>
                {f.caveats.map((t) => <p key={t} className="rs-item-note">{t}</p>)}
                <p className="rs-item-meta"><b>Follow-up:</b> {stopAreaFollowUp(f)}</p>
                {onShow && (
                  <button type="button" className="rs-btn" onClick={() => onShow(f)}>Show on map</button>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Inside a MapContainer: re-measure the map whenever its box changes size. */
export function MapAutoSize() {
  const map = useMap();
  useEffect(() => {
    const el = map.getContainer();
    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(el);
    return () => ro.disconnect();
  }, [map]);
  return null;
}
