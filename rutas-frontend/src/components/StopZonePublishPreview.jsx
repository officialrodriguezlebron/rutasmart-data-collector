/**
 * StopZonePublishPreview: review and publish the passenger map's stop zones,
 * one direction at a time.
 *
 * Left map: what is live. Right map: the candidates publish would write,
 * computed by the backend exactly as publish computes them (all eligible
 * trips; GET /admin/route/:id/preview-stops). Both maps draw the approved
 * route line (data/routeGeometry.js), the line the zones are snapped onto
 * and the line passengers see.
 *
 * A stop zone is an observed vehicle stop (GPS dwell), not a measured
 * boarding or passenger demand; nothing here says otherwise.
 *
 * Publishing a direction:
 *   1. the live zones are saved as a rollback file (snapshot download); if
 *      that fails, nothing is published;
 *   2. the admin confirms;
 *   3. the request carries the preview's fingerprint, so the backend
 *      publishes only what was reviewed (409 if the data changed) and refuses
 *      while any candidate fails a blocking check.
 * "Restore from file" puts a saved snapshot back (rollback).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CircleMarker, MapContainer, Polyline, TileLayer, Tooltip, useMap,
} from "react-leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../config/basemap";
import {
  getCanonicalStops,
  getPublishedStops,
  getStopZonePreview,
  getStopZoneSnapshot,
  publishStopZones,
  restoreStopZones,
} from "../services/api";
import { routeLine, ROUTE_CENTER } from "../data/routeGeometry";
import { hotspotLabel } from "../utils/adminFormatters";
import { STOP_STYLE, markerKind } from "../utils/mapPresentation";
import { stopsForDirection } from "../utils/tripMapData";
import { candidateStatus, downloadJson, snapshotFilename } from "../utils/stopPublication";
import "./StopZonePublishPreview.css";

const DIRS = ["MALANDAY-RECTO", "RECTO-MALANDAY"];
const DIR_LABEL = { "MALANDAY-RECTO": "Malanday → Recto", "RECTO-MALANDAY": "Recto → Malanday" };
const ROUTE_COLOR = { "MALANDAY-RECTO": "#42a5f5", "RECTO-MALANDAY": "#00b4d8" };
const STATUS_COLOR = { ok: "#30d158", warn: "#ffd60a", block: "#ff453a", live: "#8e9ab0" };

const sLat = s => s.centroid_lat ?? s.latitude ?? s.lat ?? 0;
const sLon = s => s.centroid_lon ?? s.longitude ?? s.lon ?? 0;
const zoneLabel = s => hotspotLabel(s.canonical_stop_match,
  { cluster_id: s.cluster_id, centroid_lat: sLat(s), centroid_lon: sLon(s) });




// ── Map sync child component ──────────────────────────────────────────────
function MapSyncer({ selfRef, otherRef, isSyncing }) {
  const map = useMap();
  useEffect(() => { selfRef.current = map; }, [map, selfRef]);
  useEffect(() => {
    const onMoveEnd = () => {
      if (isSyncing.current) return;
      const other = otherRef.current;
      if (!other) return;
      isSyncing.current = true;
      other.setView(map.getCenter(), map.getZoom(), { animate: false });
      setTimeout(() => { isSyncing.current = false; }, 80);
    };
    map.on("moveend", onMoveEnd);
    return () => map.off("moveend", onMoveEnd);
  }, [map, otherRef, isSyncing]);
  return null;
}

// ── Mini map column ───────────────────────────────────────────────────────
function MiniMap({ stops, live, direction, refStops, selfRef, otherRef, isSyncing, onSelectStop }) {
  return (
    <div className="szpp-map">
      <MapContainer center={ROUTE_CENTER} zoom={12} zoomControl style={{ width: "100%", height: "100%" }}>
        <TileLayer attribution={TILE_ATTRIBUTION} url={TILE_URL} maxZoom={TILE_MAX_ZOOM} />
        <MapSyncer selfRef={selfRef} otherRef={otherRef} isSyncing={isSyncing} />
        {/* The approved route line of this direction: what passengers see. */}
        <Polyline positions={routeLine(direction)}
          pathOptions={{ color: ROUTE_COLOR[direction], weight: 3, opacity: 0.6, interactive: false }} />
        {refStops.map(st => (
          <CircleMarker key={`stop-${st.canonical_stop_id}`} center={[st.latitude, st.longitude]} radius={3.5}
            pathOptions={STOP_STYLE}>
            <Tooltip direction="top" sticky>
              <span style={{ fontSize: 11 }}><strong>{st.canonical_name}</strong> · verified stop</span>
            </Tooltip>
          </CircleMarker>
        ))}
        {stops.map((s, i) => {
          const la = sLat(s), lo = sLon(s);
          if (!la || !lo) return null;
          const hl = zoneLabel(s);
          const color = live ? STATUS_COLOR.live : STATUS_COLOR[candidateStatus(s)];
          return (
            <CircleMarker key={`s-${i}`} center={[la, lo]} radius={7}
              pathOptions={{ color: "#fff", fillColor: color, fillOpacity: 0.9, weight: 1.5 }}
              eventHandlers={{ click: () => onSelectStop?.(s) }}>
              <Tooltip direction="top">
                <strong>#{s.rank} {hl.text}</strong> <span style={{ fontSize: 10.5, color: "#666" }}>· {markerKind(hl).type}</span>
                {s.trip_count != null && <><br />{s.trip_count} trips · {s.visit_count} visits</>}
                {s.point_count != null && <><br />{s.point_count} stopped readings</>}
              </Tooltip>
            </CircleMarker>
          );
        })}
      </MapContainer>
    </div>
  );
}

function Comparison({ cmp }) {
  if (!cmp) return null;
  const row = (z) => `#${z.rank} ${z.name ?? ""}`.trim();
  return (
    <div className="szpp-section">
      <h3 className="szpp-h3">Live vs proposed (matched within {cmp.match_m} m, closest first)</h3>
      <ul className="szpp-list">
        <li><strong>{cmp.retained.length}</strong> retained (moved ≤ {cmp.moved_threshold_m} m)</li>
        <li><strong>{cmp.moved.length}</strong> moved
          {cmp.moved.length > 0 && <>: {cmp.moved.map(m => `${row(m.proposed)} (${m.moved_m} m)`).join("; ")}</>}</li>
        <li><strong>{cmp.new.length}</strong> new
          {cmp.new.length > 0 && <>: {cmp.new.map(row).join("; ")}</>}</li>
        <li><strong>{cmp.removed.length}</strong> removed
          {cmp.removed.length > 0 && <>: {cmp.removed.map(row).join("; ")}</>}</li>
      </ul>
    </div>
  );
}

function CandidateTable({ clusters, tripsUsed, onSelect }) {
  if (!clusters.length) return null;
  return (
    <div className="szpp-section">
      <h3 className="szpp-h3">Candidates ({clusters.length})</h3>
      <div className="szpp-tablewrap">
        <table className="szpp-table">
          <thead>
            <tr><th>#</th><th>Name</th><th>Basis</th><th>Trips</th><th>Visits</th><th>Off route</th><th>Checks</th></tr>
          </thead>
          <tbody>
            {clusters.map(c => {
              const hl = zoneLabel(c);
              const st = candidateStatus(c);
              return (
                <tr key={c.rank} onClick={() => onSelect(c)} className={`szpp-row-${st}`}>
                  <td>{c.rank}</td>
                  <td>{hl.text}</td>
                  <td>{markerKind(hl).type}{hl.detail ? ` · ${hl.detail}` : ""}</td>
                  <td>{c.trip_count}/{tripsUsed}</td>
                  <td>{c.visit_count}</td>
                  <td>{c.offset_from_route_m} m</td>
                  <td style={{ color: STATUS_COLOR[st] }}>
                    {st === "ok" ? "OK" : [...(c.blocking || []), ...(c.warnings || [])].join("; ")}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ══════════════════════════════════════════════════════════════════════════
export default function StopZonePublishPreview({ routeId = "MR-001", onClose, onSuccess }) {
  const [direction, setDirection] = useState("MALANDAY-RECTO");
  const [data, setData] = useState(() => Object.fromEntries(DIRS.map(d => [d, { loading: true }])));
  const [refStops, setRefStops] = useState({});
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [selected, setSelected] = useState(null);
  const [reload, setReload] = useState(0);

  const leftRef = useRef(null);
  const rightRef = useRef(null);
  const isSyncing = useRef(false);
  const fileRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    DIRS.forEach(dir => {
      Promise.all([
        getPublishedStops(routeId, dir).then(r => r.data).catch(() => null),
        getStopZonePreview(routeId, dir).then(r => r.data),
        getCanonicalStops(dir).then(r => stopsForDirection(r.data, dir)).catch(() => []),
      ]).then(([pub, prev, stops]) => {
        if (cancelled) return;
        setRefStops(s => ({ ...s, [dir]: stops }));
        setData(d => ({ ...d, [dir]: { loading: false, published: pub?.stop_zones ?? [], livePub: pub, preview: prev } }));
      }).catch(e => {
        if (!cancelled) setData(d => ({ ...d, [dir]: { loading: false, error: e.response?.data?.detail || e.message || "Preview failed" } }));
      });
    });
    return () => { cancelled = true; };
  }, [routeId, reload]);

  const say = (msg, ok) => { setToast({ msg, ok }); setTimeout(() => setToast(null), ok ? 6000 : 9000); };

  const publish = useCallback(async (dir) => {
    const cur = data[dir];
    const prev = cur?.preview;
    if (!prev?.fingerprint || !prev.publishable) return;
    setBusy(true);
    try {
      // 1. Rollback file of what is live, before anything changes.
      let saved = "";
      if (cur.published.length) {
        let snap;
        try {
          snap = (await getStopZoneSnapshot(routeId, dir)).data;
        } catch {
          say("The live zones could not be saved as a rollback file, so nothing was published.", false);
          return;
        }
        downloadJson(snap, snapshotFilename(routeId, dir, snap));
        saved = `\n\nA rollback file of the ${snap.zone_count} live zones was downloaded. Keep it.`;
      }
      // 2. Confirm.
      const c = prev.comparison;
      const ok = window.confirm(
        `Publish ${prev.clusters.length} stop zones for ${DIR_LABEL[dir]}?\n`
        + `From all ${prev.eligibility.trips_eligible} eligible trips. `
        + `Retained ${c.retained.length}, moved ${c.moved.length}, new ${c.new.length}, removed ${c.removed.length}.`
        + saved);
      if (!ok) return;
      // 3. Publish exactly the reviewed preview.
      const r = await publishStopZones(routeId, dir, prev.fingerprint);
      say(`Published ${r.data.stop_zones} zones for ${DIR_LABEL[dir]} at ${r.data.published_at}.`, true);
      onSuccess?.();
      setReload(n => n + 1);
    } catch (e) {
      say(e.response?.data?.detail || e.message || "Publish failed", false);
    } finally {
      setBusy(false);
    }
  }, [data, routeId, onSuccess]);

  const restoreFromFile = useCallback(async (file) => {
    if (!file) return;
    let snap;
    try {
      snap = JSON.parse(await file.text());
    } catch {
      say("That file is not a stop-zone snapshot.", false);
      return;
    }
    if (snap?.direction !== direction) {
      say(`That snapshot is for ${snap?.direction || "another direction"}; switch to it first.`, false);
      return;
    }
    const typed = window.prompt(
      `Restore ${snap.zone_count} zones for ${DIR_LABEL[direction]} published ${snap.zones?.[0]?.published_at}?\n`
      + `This replaces the zones live now. Type ${direction} to confirm.`);
    if (typed?.trim() !== direction) return;
    setBusy(true);
    try {
      const r = await restoreStopZones(routeId, direction, snap);
      say(`Restored ${r.data.stop_zones} zones (published ${r.data.published_at}).`, true);
      onSuccess?.();
      setReload(n => n + 1);
    } catch (e) {
      say(e.response?.data?.detail || e.message || "Restore failed", false);
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }, [direction, routeId, onSuccess]);

  const cur = data[direction];
  const prev = cur?.preview;
  const clusters = prev?.clusters ?? [];
  const tripsUsed = prev?.eligibility?.trips_with_usable_readings ?? 0;
  const handleBackdrop = e => { if (e.target === e.currentTarget) onClose(); };

  return createPortal(
    <div className="szpp-overlay" onClick={handleBackdrop}>
      <div className="szpp-modal" role="dialog" aria-modal="true" aria-labelledby="szpp-title">
        <div className="szpp-header">
          <div>
            <h2 className="szpp-title" id="szpp-title">Publish stop zones to the passenger map</h2>
            <p className="szpp-subtitle">
              Stop zones are where recorded jeepneys stopped (GPS dwell), not counted boardings.
              Review one direction, then publish that direction.
            </p>
          </div>
          <button className="szpp-close-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="szpp-dir-row" role="tablist">
          {DIRS.map(val => (
            <button key={val} role="tab" aria-selected={direction === val}
              className={`szpp-dir-btn ${direction === val ? "active" : ""}`}
              onClick={() => { setDirection(val); setSelected(null); }}>
              {DIR_LABEL[val]}
            </button>
          ))}
        </div>

        <div className="szpp-body">
          {cur.loading ? (
            <div className="szpp-loading"><div className="szpp-spinner" /><span>Computing the preview…</span></div>
          ) : cur.error ? (
            <div className="szpp-error">The preview could not be computed: {String(cur.error)}</div>
          ) : (
            <>
              <div className="szpp-section szpp-eligibility">
                <strong>Eligibility:</strong> {prev.eligibility?.rule}{" "}
                {prev.eligibility && <>({prev.eligibility.trips_eligible} trips eligible,{" "}
                  {prev.eligibility.trips_with_usable_readings} with usable readings; {prev.eligibility.coverage}).</>}
                <br />
                <strong>Detection:</strong> DBSCAN {prev.settings?.eps_m} m / {prev.settings?.min_samples} readings,
                speed {prev.settings?.speed}; {prev.settings?.candidates}. Route geometry v{prev.geometry_version}.
                {prev.message && <><br />{prev.message}</>}
              </div>

              <div className="szpp-columns">
                <div className="szpp-col">
                  <div className="szpp-col-head">
                    <span className="szpp-badge szpp-badge-live">LIVE</span>
                    <span className="szpp-col-title">On the passenger map now</span>
                    <span className="szpp-col-count">{cur.published.length} zones</span>
                  </div>
                  {cur.livePub?.published_at && (
                    <div className="szpp-col-note">Published {cur.livePub.published_at} from {cur.livePub.trips_analyzed} trips</div>
                  )}
                  <MiniMap stops={cur.published} live direction={direction} refStops={refStops[direction] || []}
                    selfRef={leftRef} otherRef={rightRef} isSyncing={isSyncing} onSelectStop={setSelected} />
                </div>
                <div className="szpp-col">
                  <div className="szpp-col-head">
                    <span className="szpp-badge szpp-badge-pending">PROPOSED</span>
                    <span className="szpp-col-title">Would be published</span>
                    <span className="szpp-col-count">{clusters.length} zones</span>
                  </div>
                  <div className="szpp-col-note">
                    <span style={{ color: STATUS_COLOR.ok }}>● checks pass</span>{" "}
                    <span style={{ color: STATUS_COLOR.warn }}>● warning</span>{" "}
                    <span style={{ color: STATUS_COLOR.block }}>● blocks publishing</span>
                  </div>
                  <MiniMap stops={clusters} direction={direction} refStops={refStops[direction] || []}
                    selfRef={rightRef} otherRef={leftRef} isSyncing={isSyncing} onSelectStop={setSelected} />
                </div>
              </div>

              {prev.blocking_count > 0 && (
                <div className="szpp-banner szpp-banner-warn" role="alert">
                  {prev.blocking_count} candidate(s) fail a blocking check (off the approved route, or seen on one
                  trip only). Publishing this direction is disabled; collect more trips or investigate. Coordinates
                  are never edited by hand.
                </div>
              )}

              <Comparison cmp={prev.comparison} />
              <CandidateTable clusters={clusters} tripsUsed={tripsUsed} onSelect={setSelected} />
              {prev.excluded?.length > 0 && (
                <p className="szpp-col-note">
                  Not candidates: {prev.excluded.length} slow-moving or moving cluster(s) (queues or traffic), never published.
                </p>
              )}

              {selected && (
                <div className="szpp-section szpp-detail">
                  <button className="szpp-detail-close" onClick={() => setSelected(null)} aria-label="Close details">✕</button>
                  <strong>#{selected.rank} {zoneLabel(selected).text}</strong>
                  <div>{markerKind(zoneLabel(selected)).type} · {zoneLabel(selected).detail}</div>
                  <div>Stopped readings: {selected.point_count}{selected.trip_count != null && <> · trips {selected.trip_count} · visits {selected.visit_count} · {selected.readings_per_visit} readings per visit</>}</div>
                  {selected.offset_from_route_m != null && <div>Cluster centre {selected.offset_from_route_m} m from the approved line (snapped onto it)</div>}
                  <div>Mean on board while stopped: {selected.avg_occupancy ?? "—"} · most stopping in: {selected.peak_period || "—"}</div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="szpp-footer">
          <button className="szpp-btn szpp-btn-cancel" onClick={onClose} disabled={busy}>Close</button>
          <label className="szpp-btn szpp-btn-cancel szpp-file">
            Restore {DIR_LABEL[direction]} from file…
            <input ref={fileRef} type="file" accept="application/json,.json" disabled={busy}
              onChange={e => restoreFromFile(e.target.files?.[0])} />
          </label>
          <div style={{ flex: 1 }} />
          <button className="szpp-btn szpp-btn-both"
            disabled={busy || cur.loading || !prev?.publishable || !prev?.fingerprint}
            onClick={() => publish(direction)}
            title={!prev?.publishable ? "Publishing is disabled until every candidate passes the checks" : ""}>
            {busy ? "Working…" : `Publish ${DIR_LABEL[direction]}`}
          </button>
        </div>
      </div>

      {toast && (
        <div className={`szpp-toast ${toast.ok ? "szpp-toast-ok" : "szpp-toast-err"}`} role="status">{toast.msg}</div>
      )}
    </div>,
    document.body,
  );
}
