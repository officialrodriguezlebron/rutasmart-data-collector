import { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "react-router-dom";
import { deleteTrip, exportTrip, importTripCSV, getRawLogs } from "../../services/api";
import TripMap from "../TripMap";
import { DIRECTION_LABEL, fmtDay, fmtPct, manilaTime, plural } from "../../utils/serviceScope";
import {
  EmptyState, ErrorState, SkeletonMetrics, LoadValue, LoadFactorChart, useRefresh, useSummary,
} from "../../components/admin";
import "../AdminDashboard.css";

/**
 * Trips: "What observations support the summary?"
 *
 * The searchable list of trips behind every route-wide figure, with the
 * per-trip evidence: service day and start time (Manila), direction,
 * vehicle, duration, readings, mean load and GPS quality (the three-way
 * Good / Acceptable / Poor split), and whether the trip counts towards the
 * route-wide pages and, if not, why.
 *
 * Rows come from GET /analytics/service-summary — the same response, with
 * the same eligibility rule, that Overview, Demand Hotspots and Stop Zones
 * use — so a trip listed as counted here is exactly a trip in their totals.
 *
 * Single-trip analysis lives here (detail panel and Trip Map), never as the
 * default scope of a route-wide page. ?trip=<id> opens a trip directly
 * (old /analytics?trip= links redirect here).
 *
 * The list is never filtered by day or direction: one all_days request
 * returns every recorded trip, both directions. Search and the counted /
 * GPS-quality filters narrow the list. One phone-width column of cards.
 */

const PAGE_SIZE = 25;

const QUALITY_TAG = { Good: "rs-tag--ok", Fair: "rs-tag--warn", "Weak GPS": "rs-tag--bad" };

function TripDetail({ t, onMap, onExport, onDelete, busy }) {
  const [logs, setLogs] = useState({ id: null, data: null, error: null });
  useEffect(() => {
    if (t.status !== "COMPLETED" || !t.readings) return undefined;
    let cancelled = false;
    getRawLogs(t.trip_id)
      .then((r) => { if (!cancelled) setLogs({ id: t.trip_id, data: r.data, error: null }); })
      .catch(() => { if (!cancelled) setLogs({ id: t.trip_id, data: null, error: "Readings could not be loaded." }); });
    return () => { cancelled = true; };
  }, [t.trip_id, t.status, t.readings]);

  const g = t.gps;
  const facts = [
    ["Trip ID", <span style={{ fontFamily: "var(--mono)", fontSize: 12.5 }}>{t.trip_id}</span>],
    ["Service day", fmtDay(t.service_day)],
    ["Started (Manila)", manilaTime(t.start_time)],
    ["Ended (Manila)", t.end_time ? manilaTime(t.end_time) : "—"],
    ["Duration", t.duration_min != null ? `${Math.round(t.duration_min)} min` : "—"],
    ["Readings", t.readings.toLocaleString()],
    ["Seats recorded", t.capacity ?? "Not recorded"],
    ["Most aboard at once", t.max_occupancy ?? "—"],
    ["Readings above seats", fmtPct(t.above_capacity_pct, 0, "—")],
    ["GPS accuracy", t.readings
      ? `${g.good} good (≤20 m) · ${g.acceptable} acceptable (≤50 m) · ${g.poor} poor`
      : "—"],
  ];
  return (
    <div className="rs-detail">
      <dl className="rs-detail-grid">
        {facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      </dl>
      {t.max_occupancy != null && t.capacity && t.max_occupancy > t.capacity && (
        <p className="rs-muted" style={{ marginBottom: 8 }}>
          The highest recorded count was {t.max_occupancy} on {t.capacity} recorded seats
          ({fmtPct(t.above_capacity_pct, 0, "—")} of readings above the seats).
        </p>
      )}
      {t.status === "COMPLETED" && t.readings > 0 && (
        logs.id !== t.trip_id ? <p className="rs-muted">Loading readings…</p>
          : logs.error ? <p className="rs-muted">{logs.error}</p>
            : <LoadFactorChart logs={logs.data} capacity={t.capacity} />
      )}
      <div className="rs-detail-actions">
        <button type="button" className="rs-btn rs-btn--primary" onClick={onMap}>Open trip map</button>
        <button type="button" className="rs-btn" onClick={onExport} disabled={busy === "export" || t.status !== "COMPLETED"}>
          {busy === "export" ? "Preparing…" : "Download readings (CSV)"}
        </button>
        <button type="button" className="rs-btn rs-btn--danger" onClick={onDelete} disabled={busy === "delete"}>
          {busy === "delete" ? "Deleting…" : "Delete trip"}
        </button>
      </div>
    </div>
  );
}

export default function AdminTrips() {
  const [params] = useSearchParams();
  const [token, reload] = useRefresh();
  const { data: summary, error, loading } = useSummary({ allDays: true, direction: "ALL" }, token);

  const [search, setSearch] = useState("");
  const [countedF, setCountedF] = useState("all");
  const [qualityF, setQualityF] = useState("all");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState(() => params.get("trip"));
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
  const [mapTrip, setMapTrip] = useState(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

  const rows = useMemo(() => summary?.trips ?? [], [summary]);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((t) =>
      (!q || t.trip_id.toLowerCase().includes(q) || (t.vehicle ?? "").toLowerCase().includes(q))
      && (countedF === "all" || (countedF === "yes" ? t.eligible : !t.eligible))
      && (qualityF === "all" || t.quality_status === qualityF));
  }, [rows, search, countedF, qualityF]);

  // ?trip=<id>: jump to that trip's page once it is in the list.
  const wanted = params.get("trip");
  const wantedIndex = wanted ? filtered.findIndex((t) => t.trip_id === wanted) : -1;
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const curPage = wantedIndex >= 0 && openId === wanted ? Math.floor(wantedIndex / PAGE_SIZE) + 1 : Math.min(page, totalPages);
  const shown = filtered.slice((curPage - 1) * PAGE_SIZE, curPage * PAGE_SIZE);

  const handleDelete = async (t) => {
    if (!window.confirm(`Delete trip ${t.trip_id}?\n\nThis permanently removes the trip and all of its GPS readings.`)) return;
    setBusy({ id: t.trip_id, what: "delete" });
    try {
      const res = await deleteTrip(t.trip_id);
      setMsg({ type: "success", text: `Trip deleted — ${res.data.logs_removed} readings removed.` });
      setOpenId(null);
      reload();
    } catch (e) {
      setMsg({ type: "error", text: e.response?.data?.detail || "Delete failed." });
    } finally { setBusy(null); }
  };

  const handleExport = async (t) => {
    setBusy({ id: t.trip_id, what: "export" });
    try {
      const res = await exportTrip(t.trip_id);
      const fn = `rutasmart_${(t.vehicle || "trip").replace(/[^a-zA-Z0-9]/g, "_")}_${t.service_day}_${t.trip_id.slice(-8)}.csv`;
      const url = window.URL.createObjectURL(new Blob([res.data], { type: "text/csv" }));
      const a = document.createElement("a"); a.href = url; a.setAttribute("download", fn);
      document.body.appendChild(a); a.click(); a.remove(); window.URL.revokeObjectURL(url);
    } catch (e) {
      setMsg({ type: "error", text: e.response?.data?.detail || "Export failed." });
    } finally { setBusy(null); }
  };

  // Whole-page CSV drop, plus a keyboard-reachable file input below.
  const importFile = async (file) => {
    if (!file) return;
    if (!/\.csv$/i.test(file.name)) { setMsg({ type: "error", text: "Only .csv files can be imported." }); return; }
    setMsg({ type: "info", text: "Importing…" });
    try {
      const res = await importTripCSV(file);
      setMsg({ type: "success", text: `Imported "${res.data.imported}" — ${res.data.logs_imported} readings added.` });
      reload();
    } catch (err) {
      setMsg({ type: "error", text: err.response?.data?.detail || "Import failed." });
    }
  };
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const dnd = {
    onDragEnter: (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth.current += 1; setDragging(true); },
    onDragOver: (e) => { if (hasFiles(e)) e.preventDefault(); },
    onDragLeave: (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop: (e) => { e.preventDefault(); dragDepth.current = 0; setDragging(false); importFile(e.dataTransfer?.files?.[0]); },
  };

  const counted = rows.filter((t) => t.eligible).length;
  const tripDays = rows.map((t) => t.service_day).filter(Boolean).sort();
  const firstDay = tripDays[0];
  const lastDay = tripDays.at(-1);

  return (
    <>
      <div className={`rs-app trips-page${dragging ? " is-dragging" : ""}`} {...dnd}>
        <div className="rs-app-head">
          <h1>Trips</h1>
          <button type="button" className="rs-btn" onClick={reload} disabled={loading}>
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>

        <p className="rs-app-line" role="status" aria-live="polite">
          <strong>All recorded trips · both directions</strong>
          {summary && (
            <>
              {" · "}{plural(rows.length, "trip")} · {counted} counted
              {firstDay && ` · ${fmtDay(firstDay)} to ${fmtDay(lastDay)}`}
            </>
          )}
        </p>

        {msg && <div className={`admin-msg ${msg.type}`} role="status" style={{ marginBottom: 12 }}>{msg.text}</div>}
        {summary && wanted && !rows.some((t) => t.trip_id === wanted) && (
          <div className="rs-provenance" role="note">
            <div className="rs-provenance-body">
              Trip <code>{wanted}</code> is not among the recorded trips. It may have been deleted.
            </div>
          </div>
        )}
        {error && <ErrorState title="Trips unavailable" body={error} onRetry={reload} />}
        {loading && !error && <SkeletonMetrics count={3} />}

        {summary && (
          <>
            <div className="rs-card">
              <div className="rs-field" style={{ marginBottom: 8 }}>
                <label className="rs-field-label" htmlFor="tr-q">Search</label>
                <input id="tr-q" className="rs-select rs-searchbox" placeholder="Trip ID or vehicle code"
                  value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
              </div>
              <div className="rs-row" style={{ flexWrap: "nowrap" }}>
                <div className="rs-field">
                  <label className="rs-field-label" htmlFor="tr-c">Counted</label>
                  <select id="tr-c" className="rs-select" value={countedF} onChange={(e) => { setCountedF(e.target.value); setPage(1); }}>
                    <option value="all">All trips</option>
                    <option value="yes">Counted</option>
                    <option value="no">Not counted</option>
                  </select>
                </div>
                <div className="rs-field">
                  <label className="rs-field-label" htmlFor="tr-g">GPS quality</label>
                  <select id="tr-g" className="rs-select" value={qualityF} onChange={(e) => { setQualityF(e.target.value); setPage(1); }}>
                    <option value="all">Any</option>
                    <option value="Good">Good</option>
                    <option value="Fair">Fair</option>
                    <option value="Weak GPS">Weak GPS</option>
                  </select>
                </div>
              </div>
            </div>

            {filtered.length === 0 ? (
              <EmptyState
                title={rows.length ? "No trips match these filters" : "No recorded trips yet"}
                body={rows.length ? "Clear the search or filters." : "Trips appear after conductors record them."}
              />
            ) : (
              <ul className="rs-list" aria-label="Trips">
                {shown.map((t) => {
                  const open = openId === t.trip_id;
                  return (
                    <li key={t.trip_id} className="rs-item">
                      <div className="rs-item-top">
                        <span style={{ fontWeight: 650, color: "var(--rs-text)" }}>
                          {fmtDay(t.service_day)} · {manilaTime(t.start_time)}
                        </span>
                        <button type="button" className="rs-rowbtn" aria-expanded={open}
                          onClick={() => setOpenId(open ? null : t.trip_id)}>
                          {open ? "Hide" : "Details"}
                        </button>
                      </div>
                      <p className="rs-item-meta">
                        {DIRECTION_LABEL[t.direction] ?? t.direction} · {t.vehicle || "—"}
                        {t.duration_min != null && ` · ${Math.round(t.duration_min)} min`}
                        {` · ${t.readings.toLocaleString()} readings`}
                      </p>
                      <p className="rs-item-meta rs-row" style={{ gap: "4px 10px" }}>
                        <LoadValue pct={t.mean_load_factor_pct} />
                        <span className={`rs-tag ${QUALITY_TAG[t.quality_status] ?? ""}`}>{t.quality_status}</span>
                        {t.eligible ? <span className="rs-muted">Counted</span> : <span className="rs-muted">Not counted — {t.exclusion_reason}</span>}
                      </p>
                      {open && (
                        <TripDetail
                          t={t}
                          busy={busy?.id === t.trip_id ? busy.what : null}
                          onMap={() => setMapTrip(t)}
                          onExport={() => handleExport(t)}
                          onDelete={() => handleDelete(t)}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {totalPages > 1 && (
              <div className="trips-pagination">
                <button type="button" className="trips-page-btn" onClick={() => setPage(Math.max(1, curPage - 1))} disabled={curPage === 1}>‹ Previous</button>
                <span className="trips-page-info">Page {curPage} of {totalPages}</span>
                <button type="button" className="trips-page-btn" onClick={() => setPage(Math.min(totalPages, curPage + 1))} disabled={curPage === totalPages}>Next ›</button>
              </div>
            )}
          </>
        )}

        <p className="rs-card-note" style={{ marginTop: 12 }}>
          GPS quality: Good when at least 90% of readings were accurate to 50 m, Fair from 70%, otherwise Weak GPS.
          Load = occupancy ÷ recorded seats, averaged over the trip. Drop a trip CSV anywhere on this page to import it.
        </p>
      </div>

      <label className="rs-sr-focusable">
        Import trip CSV
        <input type="file" accept=".csv" onChange={async (e) => { await importFile(e.target.files?.[0]); e.target.value = ""; }} />
      </label>

      {mapTrip && createPortal(
        <TripMap tripId={mapTrip.trip_id} direction={mapTrip.direction} onClose={() => setMapTrip(null)} />,
        document.body,
      )}
    </>
  );
}
