import { useState } from "react";
import { Link } from "react-router-dom";
import { exportTrip } from "../../services/api";
import {
  DIRECTION_LABEL, fmtDay, manilaTime, describeScope, summaryCsvRows, scopedPath,
} from "../../utils/serviceScope";
import { downloadCsv } from "../../utils/csv";
import {
  AdminPageHeader, SectionHeader, EmptyState, ErrorState, SkeletonMetrics,
  ScopeBar, useServiceScope,
} from "../../components/admin";
import "../AdminDashboard.css";

/**
 * Export Data.
 *
 * 1. Route summary (CSV) for the selected days and direction: built from
 *    the same GET /analytics/service-summary response the inspector pages
 *    render, so its labels, time zone, filters and totals match the screen.
 * 2. Per-trip readings (CSV), unchanged: GET /trip/export/{trip_id}, the
 *    backend-processed record with each reading's GPS quality and
 *    over-capacity flags. Its timestamp columns are the stored server time
 *    in UTC, which the page states.
 * Stop-area findings are exported from Demand Hotspots, next to the list
 * they describe.
 */
export default function AdminExport() {
  const { scope, setScope, availableDays, summary, error, loading, reload } =
    useServiceScope({ allowAll: true, allDaysByDefault: true });
  const [busy, setBusy] = useState(null);
  const [failed, setFailed] = useState(null);

  const scopeText = scope.dateFrom ? describeScope(scope) : `All recorded days · ${DIRECTION_LABEL[scope.direction]}`;
  const completed = (summary?.trips ?? []).filter((t) => t.status === "COMPLETED");

  const download = (t) => {
    setBusy(t.trip_id);
    setFailed(null);
    exportTrip(t.trip_id)
      .then((r) => {
        const url = URL.createObjectURL(new Blob([r.data], { type: "text/csv" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `${t.trip_id}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      })
      .catch(() => setFailed(`Export of ${t.trip_id} failed. The trip may no longer be available.`))
      .finally(() => setBusy(null));
  };

  const fileScope = scope.dateFrom ? `${scope.dateFrom}_${scope.dateTo}` : "all-days";

  return (
    <div>
      <AdminPageHeader
        title="Export Data"
        subtitle="Download the route summary shown on the inspector pages, or one trip's recorded readings."
        actions={<Link className="rs-btn" to={scopedPath("/admin/overview", scope)}>Overview</Link>}
      />

      <ScopeBar
        scope={scope} setScope={setScope} availableDays={availableDays} summary={summary}
        allowAllDays onRefresh={reload} refreshing={loading}
      />

      {error && <ErrorState title="Data unavailable" body={error} onRetry={reload} />}
      {loading && !error && <SkeletonMetrics count={2} />}

      {summary && (
        <>
          <SectionHeader title="Route summary" note={scopeText} />
          <div className="rs-panel">
            <p className="rs-scope-rule" style={{ marginTop: 0 }}>
              Totals, by direction, by time window and by service day, plus one row per trip with its data
              quality and whether it was counted. Same figures and labels as Overview, Demand Hotspots and Trips;
              times in Manila; empty windows written as “No observations”.
            </p>
            <button
              type="button" className="rs-btn rs-btn--primary"
              disabled={summary.trips.length === 0}
              onClick={() => downloadCsv(`rutasmart_route_summary_${fileScope}_${scope.direction}.csv`, summaryCsvRows(summary, scopeText))}
            >
              Download route summary (CSV)
            </button>
          </div>

          <SectionHeader title="Trip readings" note="One CSV per completed trip: every recorded reading." />
          {failed && <div className="admin-msg error" role="alert" style={{ marginBottom: 12 }}>{failed}</div>}
          {completed.length === 0 ? (
            <EmptyState title="No completed trips in this selection" body="Only completed trips can be exported." />
          ) : (
            <div className="rs-panel rs-panel--flush">
              <div className="rs-tablewrap">
                <table className="rs-table rs-table--readable">
                  <caption className="rs-sr">Completed trips available for export</caption>
                  <thead>
                    <tr>
                      <th scope="col">Service day</th>
                      <th scope="col">Start (Manila)</th>
                      <th scope="col">Direction</th>
                      <th scope="col">Vehicle</th>
                      <th scope="col" className="rs-num">Readings</th>
                      <th scope="col">Trip ID</th>
                      <th scope="col"><span className="rs-sr">Download</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {completed.map((t) => (
                      <tr key={t.trip_id}>
                        <td data-label="Service day">{fmtDay(t.service_day)}</td>
                        <td data-label="Start (Manila)">{manilaTime(t.start_time)}</td>
                        <td data-label="Direction">{DIRECTION_LABEL[t.direction] ?? t.direction}</td>
                        <td data-label="Vehicle">{t.vehicle || "—"}</td>
                        <td data-label="Readings" className="rs-num">{t.readings.toLocaleString()}</td>
                        <td data-label="Trip ID" className="rs-muted" style={{ fontFamily: "var(--mono)", fontSize: 12 }}>{t.trip_id}</td>
                        <td>
                          <button type="button" className="rs-btn" onClick={() => download(t)}
                            disabled={busy === t.trip_id || !t.readings}
                            aria-label={`Download readings for trip ${t.trip_id}`}>
                            {busy === t.trip_id ? "Exporting…" : "CSV"}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          <p className="rs-scope-rule" style={{ marginTop: 10 }}>
            Trip-reading files keep the stored values: <code>timestamp</code> is server time in UTC (add 8 hours for
            Manila time), <code>occupancy_count</code> is passengers aboard at that reading, and{" "}
            <code>gps_quality_flag</code> is GOOD (≤20 m), ACCEPTABLE (≤50 m) or POOR.
          </p>
        </>
      )}
    </div>
  );
}
