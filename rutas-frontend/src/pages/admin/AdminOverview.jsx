import { useMemo } from "react";
import { Link } from "react-router-dom";
import { hotspotLabel } from "../../utils/adminFormatters";
import {
  DIRECTIONS, DIRECTION_LABEL, fmtPct, plural, windowLabel, scopedPath,
  attentionItems, peakWindow, stopAreaFindings, stopAreaLabel, stopAreaSentence, isSingleDay,
} from "../../utils/serviceScope";
import {
  AdminPageHeader, SectionHeader, EmptyState, ErrorState, SkeletonMetrics,
  ScopeBar, useServiceScope, useStopAreas, AttentionList, HowCalculated, LoadValue,
} from "../../components/admin";
import "../AdminDashboard.css";

/**
 * Overview: "What happened on the route?"
 *
 * A short summary of the selected service day(s), for completed trips only,
 * that links to the page holding the evidence. It does not repeat the
 * Hotspots, Trips or Stop Zones tables.
 *
 * Every figure comes from GET /analytics/service-summary for the scope in
 * the URL (the same response Demand Hotspots, Trips and Stop Zones read),
 * and the busiest stop areas from the shared merged-run cache for the same
 * eligible trips, one direction at a time.
 *
 * The app records the passenger count aboard, not boardings or alightings,
 * so this page reports occupancy and says so. It never sums occupancy
 * snapshots into passenger totals.
 */

function Kpi({ label, value, sub, children }) {
  return (
    <div className="rs-kpi">
      <div className="rs-kpi-label">{label}</div>
      <div className="rs-kpi-value">{value}</div>
      {sub && <div className="rs-kpi-sub">{sub}</div>}
      {children}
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
    }).slice(0, 3),
    [s.areas, dirTrips],
  );
  if (dirTrips === 0) return null;
  return (
    <div className="rs-panel">
      <h3 className="rs-panel-title">{DIRECTION_LABEL[direction]}</h3>
      {s.loading && <p className="rs-muted">Finding stop areas…</p>}
      {s.error && <p className="rs-muted">{s.error}</p>}
      {!s.loading && !s.error && findings.length === 0 && (
        <p className="rs-muted">No repeated stop areas were found for these trips.</p>
      )}
      {findings.length > 0 && (
        <ol className="rs-toplist">
          {findings.map((f) => (
            <li key={f.cluster.cluster_id}>
              <span>{stopAreaSentence(f, dirTrips)}</span>
              {!f.strong && <span className="rs-thin"> · few trips</span>}
              {!f.verified && <span className="rs-muted"> · inferred location</span>}
            </li>
          ))}
        </ol>
      )}
      <Link className="rs-attn-link" to={scopedPath("/admin/map", { ...scope, direction })}>
        Investigate on Demand Hotspots →
      </Link>
    </div>
  );
}

export default function AdminOverview() {
  const { scope, setScope, availableDays, summary, error, loading, noDays, reload, token } =
    useServiceScope({ allowAll: true });

  const t = summary?.totals;
  const dirs = DIRECTIONS.filter((d) => scope.direction === "ALL" || scope.direction === d);

  /** Busiest window per direction (highest reading-weighted mean load). */
  const peaks = useMemo(
    () => dirs.map((d) => ({ d, w: peakWindow(summary, d) })).filter((x) => x.w),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [summary, scope.direction],
  );
  const items = useMemo(() => attentionItems(summary), [summary]);
  const days = summary?.scope?.service_days?.length ?? 0;

  return (
    <div>
      <AdminPageHeader
        title="Overview"
        subtitle="What happened on the Malanday–Recto route in the selected days, from completed trips."
      />

      <ScopeBar
        scope={scope} setScope={setScope} availableDays={availableDays}
        summary={summary} onRefresh={reload} refreshing={loading}
      />

      {error && <ErrorState title="Summary unavailable" body={error} onRetry={reload} />}

      {noDays && (
        <EmptyState
          title="No completed trips recorded yet"
          body="Figures appear after a conductor completes a trip recording."
        />
      )}

      {loading && !error && !noDays && <SkeletonMetrics count={4} />}

      {summary && t.trips === 0 && (
        <EmptyState
          title="No recorded trips for this selection"
          body={"No eligible completed trips were recorded for these days and direction. " +
            "That means no data, not zero passengers. Pick another day or direction."}
        />
      )}

      {summary && t.trips > 0 && (
        <>
          <div className="rs-kpis">
            <Kpi
              label="Trips observed"
              value={t.trips}
              sub={dirs.map((d) => `${DIRECTION_LABEL[d]}: ${summary.by_direction[d]?.trips ?? 0}`).join(" · ")}
            />
            <Kpi
              label="Vehicles represented"
              value={t.vehicles}
              sub={`Distinct jeepney codes across ${plural(t.trips, "trip")}`}
            />
            <Kpi
              label="Mean occupancy (load factor)"
              value={<LoadValue pct={t.mean_load_factor_pct} />}
              sub={`Recorded passengers aboard as % of each trip's recorded seats, averaged over ${t.readings.toLocaleString()} readings (each reading counts once). Highest single count: ${t.max_occupancy}.`}
            />
            <Kpi
              label="Readings above seated capacity"
              value={fmtPct(t.above_capacity_pct)}
              sub="Share of readings that recorded more passengers aboard than the trip's recorded seats"
            />
            <Kpi
              label="Boardings and alightings"
              value={<span className="rs-muted" style={{ fontSize: 16 }}>Not recorded</span>}
              sub="The app records how many are aboard, not who got on or off. Occupancy is shown instead."
            />
          </div>

          <SectionHeader
            title="Busiest time window"
            note="Per direction, the window with the highest mean recorded occupancy among windows with at least 3 trips (a thinner window is shown only if none has 3). Manila time."
          />
          <div className="rs-kpis">
            {peaks.length === 0 && <p className="rs-muted">No time window has observations.</p>}
            {peaks.map(({ d, w }) => (
              <Kpi
                key={d}
                label={DIRECTION_LABEL[d]}
                value={windowLabel(w.window)}
                sub={`Mean ${fmtPct(w.mean_load_factor_pct)} of seats across ${plural(w.trips, "trip")} (${plural(w.vehicles, "vehicle")}).${w.trips < 3 ? " Few trips: describes these trips only." : ""}`}
              >
                <Link className="rs-attn-link" to={scopedPath("/admin/map", { ...scope, direction: d })}>
                  All time windows →
                </Link>
              </Kpi>
            ))}
          </div>

          <SectionHeader
            title="What needs attention"
            note="Raised only when at least 3 trips support it. Three trips is a floor for mentioning a pattern, not evidence that it holds across the franchise. These are prompts to check, not instructions."
          />
          <AttentionList items={items} scope={scope} />

          <SectionHeader
            title="Where vehicles stopped most often"
            note="Top stop areas by number of eligible trips that stopped there (all trips in this selection). A stop is not a counted boarding."
          />
          <div className="rs-grid-2">
            {dirs.map((d) => <TopStopAreas key={d} summary={summary} direction={d} scope={scope} token={token} />)}
          </div>

          {!isSingleDay(scope) && days > 1 && (
            <p className="rs-scope-rule" style={{ marginTop: 16 }}>
              This selection covers {days} service days combined.{" "}
              <Link className="rs-attn-link" to={scopedPath("/admin/map", scope)}>Compare the days →</Link>
            </p>
          )}

          <HowCalculated keys={["eligibility", "serviceDay", "reading", "occupancy", "loadFactor", "aggregation", "windows", "stopArea"]} />
        </>
      )}
    </div>
  );
}
