import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { hotspotLabel } from "../../utils/adminFormatters";
import {
  DIRECTIONS, DIRECTION_LABEL, fmtPct, plural, WINDOW_RANGE,
  attentionItems, peakWindow, stopAreaFindings, stopAreaLabel,
} from "../../utils/serviceScope";
import {
  EmptyState, ErrorState, SkeletonMetrics, useStopAreas, AttentionList, LoadValue,
  Tabs, TabPanel, DirectionSwitch, DayPicker, StopAreaRows,
  useRefresh, useSummary, useDaySelection,
} from "../../components/admin";
import "../AdminDashboard.css";

/**
 * Overview: "What happened on the route?"
 *
 * A short summary of the chosen service days (all recorded days by default),
 * completed trips only, that links to the page holding the evidence.
 * Every figure comes from GET /analytics/service-summary for that scope (the
 * same response Demand Hotspots, Trips and Stop Zones read), and the top stop
 * areas from GET /analytics/stop-areas for the same eligible trips, one
 * direction at a time.
 *
 * The app records the passenger count aboard, not boardings or alightings,
 * so this page reports occupancy and says so. It never sums occupancy
 * snapshots into passenger totals.
 */

function Tile({ label, value, sub }) {
  return (
    <div className="rs-tile">
      <div className="rs-tile-label">{label}</div>
      <div className="rs-tile-value">{value}</div>
      {sub && <div className="rs-tile-sub">{sub}</div>}
    </div>
  );
}

function TopStopAreas({ summary, direction, scope, token }) {
  // Same request, scope and trips as Demand Hotspots and Stop Zones.
  const s = useStopAreas(scope, direction, token);
  const dirTrips = s.coverage?.eligible_trips ?? summary?.by_direction?.[direction]?.trips ?? 0;
  const findings = useMemo(
    () => stopAreaFindings(s.areas, {
      directionTrips: dirTrips,
      labelOf: (c) => stopAreaLabel(hotspotLabel(c.canonical_stop_match, c)),
    }).slice(0, 5),
    [s.areas, dirTrips],
  );
  if (dirTrips === 0) return null;
  return (
    <section className="rs-card">
      <h2 className="rs-card-title">{DIRECTION_LABEL[direction]}</h2>
      {s.loading && <p className="rs-muted">Finding stop areas…</p>}
      {s.error && <p className="rs-muted">{s.error}</p>}
      {!s.loading && !s.error && findings.length === 0 && (
        <p className="rs-muted">No repeated stop areas were found for these trips.</p>
      )}
      {findings.length > 0 && <StopAreaRows findings={findings} dirTrips={dirTrips} />}
      <Link className="rs-attn-link" to={`/admin/map?dir=${direction}`}>All stop areas on Demand Hotspots →</Link>
    </section>
  );
}

export default function AdminOverview() {
  const [token, reload] = useRefresh();
  const [tab, setTab] = useState("summary");
  const sel = useDaySelection({ allowAll: true, defaultDirection: "ALL" });
  const { direction, scope, rangeText } = sel;

  const all = useSummary({ allDays: true, direction: "ALL" }, token);
  const days = all.data?.available_days ?? [];
  const res = useSummary({ ...scope, direction }, token);
  const summary = res.data;
  const loading = res.loading;
  const error = all.error || res.error;
  const noDays = all.data && days.length === 0;

  const t = summary?.totals;
  const dirs = DIRECTIONS.filter((d) => direction === "ALL" || direction === d);

  /** Busiest window per direction (highest reading-weighted mean load). */
  const peaks = useMemo(
    () => dirs.map((d) => ({ d, w: peakWindow(summary, d) })).filter((x) => x.w),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [summary, direction],
  );
  // Where crowding happened (place to place): the same stop-areas run per
  // direction that Top stops uses (shared client cache, one request each).
  const mr = useStopAreas(scope, dirs.includes("MALANDAY-RECTO") ? "MALANDAY-RECTO" : null, token);
  const rm = useStopAreas(scope, dirs.includes("RECTO-MALANDAY") ? "RECTO-MALANDAY" : null, token);
  const stretchesByDir = useMemo(() => {
    const m = {};
    if (mr.data) m["MALANDAY-RECTO"] = mr.data.crowded_stretches ?? [];
    if (rm.data) m["RECTO-MALANDAY"] = rm.data.crowded_stretches ?? [];
    if (mr.error) m["MALANDAY-RECTO"] = [];
    if (rm.error) m["RECTO-MALANDAY"] = [];
    return m;
  }, [mr.data, rm.data, mr.error, rm.error]);
  const items = useMemo(() => attentionItems(summary, stretchesByDir), [summary, stretchesByDir]);

  return (
    <div className="rs-app">
      <div className="rs-app-head">
        <h1>Overview</h1>
        <button type="button" className="rs-btn" onClick={reload} disabled={loading}>
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      <div className="rs-card rs-card--tight">
        <DayPicker days={days} loading={all.loading} sel={sel} />
        <div style={{ marginTop: 10 }}>
          <DirectionSwitch value={direction} onChange={sel.setDirection} allowAll />
        </div>
      </div>

      <p className="rs-app-line" role="status" aria-live="polite">
        <strong>{rangeText} · {DIRECTION_LABEL[direction]}</strong>
        {summary && ` · ${plural(t.trips, "eligible trip")}`}
      </p>

      {error && <ErrorState title="Summary unavailable" body={error} onRetry={reload} />}
      {noDays && (
        <EmptyState title="No completed trips recorded yet" body="Figures appear after a conductor completes a trip recording." />
      )}
      {loading && !error && !noDays && <SkeletonMetrics count={4} />}
      {summary && t.trips === 0 && !noDays && (
        <EmptyState
          title="No recorded trips for this selection"
          body="No eligible completed trips on these days in this direction. That means no data, not zero passengers."
        />
      )}

      {summary && t.trips > 0 && (
        <>
          <Tabs label="Overview views" value={tab} onChange={setTab} tabs={[
            { id: "summary", label: "Summary" },
            { id: "attention", label: "Attention", count: items.length },
            { id: "stops", label: "Top stops" },
          ]} />

          {tab === "summary" && (
            <TabPanel id="summary">
              <div className="rs-tiles">
                <Tile label="Trips" value={t.trips}
                  sub={dirs.map((d) => `${DIRECTION_LABEL[d]}: ${summary.by_direction[d]?.trips ?? 0}`).join(" · ")} />
                <Tile label="Vehicles" value={t.vehicles} sub="Distinct jeepney codes" />
                <Tile label="Mean load" value={<LoadValue pct={t.mean_load_factor_pct} />}
                  sub={`Passengers aboard ÷ seats, over ${t.readings.toLocaleString()} readings. Most aboard: ${t.max_occupancy}.`} />
                <Tile label="Readings above seats" value={fmtPct(t.above_capacity_pct)}
                  sub="Share of readings with more aboard than seats" />
              </div>

              <h2 className="rs-card-title">Busiest time window</h2>
              {peaks.length === 0 && <p className="rs-muted">No time window has observations.</p>}
              <ul className="rs-wins">
                {peaks.map(({ d, w }) => (
                  <li key={d} className="rs-win is-peak">
                    <div className="rs-win-head">
                      <span className="rs-win-time">{WINDOW_RANGE[w.window]}</span>
                      <span className="rs-win-name">{w.window}</span>
                    </div>
                    <p className="rs-item-meta" style={{ margin: 0 }}>
                      <b>{DIRECTION_LABEL[d]}</b> · mean {fmtPct(w.mean_load_factor_pct)} of seats ·{" "}
                      {plural(w.trips, "trip")}{w.trips < 3 ? " (few trips)" : ""}
                    </p>
                    <Link className="rs-attn-link" to={`/admin/map?dir=${d}`}>All time windows →</Link>
                  </li>
                ))}
              </ul>
              <p className="rs-card-note" style={{ marginTop: 10 }}>
                Boardings and alightings are not recorded: the app counts how many are aboard, so occupancy is shown instead.
              </p>
            </TabPanel>
          )}

          {tab === "attention" && (
            <TabPanel id="attention">
              <p className="rs-card-note">Raised only when at least 3 trips support it. Prompts to check, not instructions.</p>
              <AttentionList items={items} scope={{ direction }} />
            </TabPanel>
          )}

          {tab === "stops" && (
            <TabPanel id="stops">
              <p className="rs-card-note">Where vehicles of the most trips stopped. A stop is not a counted boarding. Tap a row for details.</p>
              {dirs.map((d) => <TopStopAreas key={d} summary={summary} direction={d} scope={scope} token={token} />)}
            </TabPanel>
          )}
        </>
      )}
    </div>
  );
}
