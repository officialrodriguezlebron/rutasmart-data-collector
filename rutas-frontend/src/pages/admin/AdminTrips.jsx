import { Fragment, useState, useEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "react-router-dom";
import { deleteTrip, exportTrip, importTripCSV, getRawLogs, getServiceSummary } from "../../services/api";
import TripMap from "../TripMap";
import {
  DIRECTION_LABEL, fmtDay, fmtPct, manilaTime, plural, chunkRanges, TIMEZONE,
  requestErrorText,
} from "../../utils/serviceScope";
import {
  AdminPageHeader, EmptyState, ErrorState, SkeletonMetrics,
  LoadValue, LoadFactorChart,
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
 * The list is never filtered by day or direction: it holds every trip from
 * the first recorded service day to today, both directions. The API serves
 * at most 92 days per request, so longer spans are fetched in 92-day pieces
 * and merged. Search and the counted / GPS-quality filters narrow the table.
 */

const PAGE_SIZE = 25;

const manilaToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE }).format(new Date());

/** Every trip, both directions, first recorded service day to today. */
function useAllTrips() {
  const [token, setToken] = useState(0);
  const forceRef = useRef(false);
  const [state, setState] = useState({ token: null, data: null, error: null });

  useEffect(() => {
    let cancelled = false;
    const force = forceRef.current;
    forceRef.current = false;
    (async () => {
      const today = manilaToday();
      const first = await getServiceSummary({ dateFrom: today, dateTo: today, direction: "ALL" }, { force });
      const days = first.data.available_days ?? [];
      const earliest = days.at(-1)?.date;
      const latest = days[0]?.date;
      const from = earliest && earliest < today ? earliest : today;
      const to = latest && latest > today ? latest : today;
      const byId = new Map();
      let rule = first.data.eligibility?.rule;
      for (const part of chunkRanges(from, to)) {
        const r = await getServiceSummary({ ...part, direction: "ALL" }, { force });
        rule = r.data.eligibility?.rule ?? rule;
        for (const t of r.data.trips ?? []) byId.set(t.trip_id, t);
      }
      const trips = [...byId.values()].sort((a, b) =>
        (b.start_time ?? "").localeCompare(a.start_time ?? "") || b.trip_id.localeCompare(a.trip_id));
      return { trips, rule };
    })()
      .then((data) => { if (!cancelled) setState({ token, data, error: null }); })
      .catch((e) => { if (!cancelled) setState({ token, data: null, error: requestErrorText(e, "the trips") }); });
    return () => { cancelled = true; };
  }, [token]);

  const reload = useCallback(() => { forceRef.current = true; setToken((n) => n + 1); }, []);
  const current = state.token === token;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: !current,
    reload,
  };
}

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
  const { data: summary, error, loading, reload } = useAllTrips();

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
  const excludedText = Object.entries(
    rows.reduce((acc, t) => (t.eligible ? acc : { ...acc, [t.exclusion_reason]: (acc[t.exclusion_reason] ?? 0) + 1 }), {}),
  ).map(([k, n]) => `${n} ${k.toLowerCase()}`).join(", ");

  return (
    <>
      <div className={`trips-page${dragging ? " is-dragging" : ""}`} {...dnd}>
        <AdminPageHeader
          title="Trips"
          subtitle="Every trip behind the route figures, with its data quality. Open a trip to inspect its occupancy over time and its map."
        />

        <section className="rs-scope" aria-label="Trips shown">
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <p className="rs-scope-line" role="status" aria-live="polite" style={{ flex: 1 }}>
              <strong>All recorded trips · both directions</strong>
              {summary && (
                <>
                  {" · "}{plural(rows.length, "trip")} · {counted} counted
                  {firstDay && ` · ${fmtDay(firstDay)} to ${fmtDay(lastDay)}`}
                </>
              )}
            </p>
            <button type="button" className="rs-btn" onClick={reload} disabled={loading}>
              {loading ? "Loading…" : "Refresh"}
            </button>
          </div>
          {summary?.rule && (
            <p className="rs-scope-rule">
              Counted: {summary.rule}
              {excludedText && ` Not counted: ${excludedText}.`} Service day = Manila date the trip started; times are Manila time.
            </p>
          )}
        </section>

        {msg && <div className={`admin-msg ${msg.type}`} role="status" style={{ marginBottom: 14 }}>{msg.text}</div>}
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
          <div className="rs-panel rs-panel--flush">
            <div className="rs-controls" style={{ margin: 0, borderRadius: 0, border: 0, borderBottom: "1px solid var(--rs-border)" }}>
              <div className="rs-field">
                <label className="rs-field-label" htmlFor="tr-q">Search</label>
                <input id="tr-q" className="rs-select rs-searchbox" placeholder="Trip ID or vehicle code"
                  value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
              </div>
              <div className="rs-field">
                <label className="rs-field-label" htmlFor="tr-c">Counted in route figures</label>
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
              <span className="rs-muted" style={{ marginLeft: "auto", fontSize: 13 }}>
                {plural(filtered.length, "trip")} shown · {counted} counted
              </span>
            </div>

            {filtered.length === 0 ? (
              <div style={{ padding: 16 }}>
                <EmptyState
                  title={rows.length ? "No trips match these filters" : "No recorded trips for this selection"}
                  body={rows.length ? "Clear the search or filters." : "No trips have been recorded yet."}
                />
              </div>
            ) : (
              <div className="rs-tablewrap">
                <table className="rs-table rs-table--readable">
                  <caption className="rs-sr">Trips</caption>
                  <thead>
                    <tr>
                      <th scope="col">Service day</th>
                      <th scope="col">Start (Manila)</th>
                      <th scope="col">Direction</th>
                      <th scope="col">Vehicle</th>
                      <th scope="col" className="rs-num">Duration</th>
                      <th scope="col" className="rs-num">Readings</th>
                      <th scope="col">Mean load (% of seats)</th>
                      <th scope="col">GPS quality</th>
                      <th scope="col">Counted?</th>
                      <th scope="col"><span className="rs-sr">Details</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((t) => {
                      const open = openId === t.trip_id;
                      return (
                        <Fragment key={t.trip_id}>
                          <tr>
                            <td data-label="Service day">{fmtDay(t.service_day)}</td>
                            <td data-label="Start (Manila)">{manilaTime(t.start_time)}</td>
                            <td data-label="Direction">{DIRECTION_LABEL[t.direction] ?? t.direction}</td>
                            <td data-label="Vehicle">{t.vehicle || "—"}</td>
                            <td data-label="Duration" className="rs-num">{t.duration_min != null ? `${Math.round(t.duration_min)} min` : "—"}</td>
                            <td data-label="Readings" className="rs-num">{t.readings.toLocaleString()}</td>
                            <td data-label="Mean load"><LoadValue pct={t.mean_load_factor_pct} /></td>
                            <td data-label="GPS quality"><span className={`rs-tag ${QUALITY_TAG[t.quality_status] ?? ""}`}>{t.quality_status}</span></td>
                            <td data-label="Counted?">{t.eligible ? "Yes" : <span className="rs-muted">No — {t.exclusion_reason}</span>}</td>
                            <td>
                              <button type="button" className="rs-rowbtn" aria-expanded={open}
                                onClick={() => setOpenId(open ? null : t.trip_id)}>
                                {open ? "Hide" : "Details"}
                              </button>
                            </td>
                          </tr>
                          {open && (
                            <tr>
                              <td colSpan={10} className="rs-cell-full" style={{ padding: 0 }}>
                                <TripDetail
                                  t={t}
                                  busy={busy?.id === t.trip_id ? busy.what : null}
                                  onMap={() => setMapTrip(t)}
                                  onExport={() => handleExport(t)}
                                  onDelete={() => handleDelete(t)}
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {totalPages > 1 && (
              <div className="trips-pagination">
                <button type="button" className="trips-page-btn" onClick={() => setPage(Math.max(1, curPage - 1))} disabled={curPage === 1}>‹ Previous</button>
                <span className="trips-page-info">Page {curPage} of {totalPages}</span>
                <button type="button" className="trips-page-btn" onClick={() => setPage(Math.min(totalPages, curPage + 1))} disabled={curPage === totalPages}>Next ›</button>
              </div>
            )}
          </div>
        )}

        <p className="rs-scope-rule" style={{ marginTop: 12 }}>
          GPS quality: Good when at least 90% of readings were accurate to 50 m, Fair from 70%, otherwise Weak GPS.
          Weak-GPS trips still count for occupancy (the passenger count does not depend on GPS), but their stop
          locations are less certain. Load factor = occupancy ÷ recorded seats × 100, averaged over the trip's readings.
          Drop a trip CSV anywhere on this page to import it.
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
