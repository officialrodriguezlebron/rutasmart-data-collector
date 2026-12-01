import { useState } from "react";
import { exportTrip } from "../../services/api";
import {
  DIRECTION_LABEL, fmtDay, manilaTime, plural, summaryCsvRows,
} from "../../utils/serviceScope";
import { downloadCsv } from "../../utils/csv";
import {
  EmptyState, ErrorState, SkeletonMetrics, DirectionSwitch, DayPicker,
  useRefresh, useSummary, useDaySelection,
} from "../../components/admin";
import "../AdminDashboard.css";

/**
 * Export Data.
 *
 * Days are chosen from the recorded service days (all by default), with a
 * direction or both.
 * 1. Route summary (CSV) for those days and direction: built from the same
 *    GET /analytics/service-summary response the inspector pages render, so
 *    its labels, time zone, filters and totals match the screen.
 * 2. Per-trip readings (CSV), unchanged: GET /trip/export/{trip_id}, the
 *    backend-processed record with each reading's GPS quality and
 *    over-capacity flags. Its time columns are UTC, written as ISO 8601
 *    with a "Z" suffix.
 * Stop-area findings are exported from Demand Hotspots, next to the list
 * they describe.
 */
export default function AdminExport() {
  const [token, reload] = useRefresh();
  const sel = useDaySelection({ allowAll: true, defaultDirection: "ALL" });
  const { direction, scope, rangeText, from, to } = sel;
  const all = useSummary({ allDays: true, direction: "ALL" }, token);
  const days = all.data?.available_days ?? [];
  const res = useSummary({ ...scope, direction }, token);
  const summary = res.data;
  const error = all.error || res.error;
  const [busy, setBusy] = useState(null);
  const [failed, setFailed] = useState(null);

  const scopeText = `${rangeText} · ${DIRECTION_LABEL[direction]}`;
  const completed = (summary?.trips ?? []).filter((t) => t.status === "COMPLETED");
  const fileScope = from ? `${from}_${to}` : "all-dates";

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

  return (
    <div className="rs-app">
      <div className="rs-app-head">
        <h1>Export Data</h1>
        <button type="button" className="rs-btn" onClick={reload} disabled={res.loading}>
          {res.loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      <div className="rs-card rs-card--tight">
        <DayPicker days={days} loading={all.loading} sel={sel} title="Which days to export?" />
        <div style={{ marginTop: 10 }}>
          <DirectionSwitch value={direction} onChange={sel.setDirection} allowAll />
        </div>
      </div>

      <p className="rs-app-line" role="status" aria-live="polite">
        <strong>{scopeText}</strong>
        {summary && ` · ${plural(completed.length, "completed trip")}`}
      </p>

      {error && <ErrorState title="Data unavailable" body={error} onRetry={reload} />}
      {res.loading && !error && <SkeletonMetrics count={2} />}

      {summary && (
        <>
          <section className="rs-card">
            <h2 className="rs-card-title">Route summary</h2>
            <p className="rs-card-note">
              Totals, by direction, by time window and by service day, plus one row per trip with its data quality.
              Same figures as the other pages; times in Manila.
            </p>
            <button
              type="button" className="rs-btn rs-btn--primary"
              disabled={summary.trips.length === 0}
              onClick={() => downloadCsv(`rutasmart_route_summary_${fileScope}_${direction}.csv`, summaryCsvRows(summary, scopeText))}
            >
              Download route summary (CSV)
            </button>
          </section>

          <h2 className="rs-card-title">Trip readings</h2>
          <p className="rs-card-note">One CSV per completed trip: every recorded reading. Times in UTC (add 8 hours for Manila).</p>
          {failed && <div className="admin-msg error" role="alert" style={{ marginBottom: 12 }}>{failed}</div>}
          {completed.length === 0 ? (
            <EmptyState title="No completed trips in this selection" body="Only completed trips can be exported." />
          ) : (
            <ul className="rs-list" aria-label="Completed trips available for export">
              {completed.map((t) => (
                <li key={t.trip_id} className="rs-item">
                  <div className="rs-item-top">
                    <span style={{ fontWeight: 650, color: "var(--rs-text)" }}>
                      {fmtDay(t.service_day)} · {manilaTime(t.start_time)}
                    </span>
                    <button type="button" className="rs-btn" onClick={() => download(t)}
                      disabled={busy === t.trip_id || !t.readings}
                      aria-label={`Download readings for trip ${t.trip_id}`}>
                      {busy === t.trip_id ? "Exporting…" : "CSV"}
                    </button>
                  </div>
                  <p className="rs-item-meta">
                    {DIRECTION_LABEL[t.direction] ?? t.direction} · {t.vehicle || "—"} · {t.readings.toLocaleString()} readings
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
