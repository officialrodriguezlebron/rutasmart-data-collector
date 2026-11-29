/**
 * StopZonePublishPreview — full-screen comparison modal
 *
 * Shows side-by-side mini Leaflet maps of currently-published stop zones
 * (LIVE) vs. newly-detected clusters (PENDING) so an admin can review
 * both corridors before committing a publish.
 *
 * Review gate: each direction requires 3 seconds of visible review before
 * its publish button activates. "Publish Both" requires both reviewed.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CircleMarker, MapContainer, TileLayer, Tooltip, useMap,
} from "react-leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../config/basemap";
import {
  getCanonicalStops,
  getPublishedStops,
  getStopZonePreview,
  publishStopZones,
} from "../services/api";
import { hotspotLabel } from "../utils/adminFormatters";
import { STOP_STYLE, markerKind } from "../utils/mapPresentation";
import { stopsForDirection } from "../utils/tripMapData";
import "./StopZonePublishPreview.css";

// ── Constants ─────────────────────────────────────────────────────────────
const MAP_CENTER  = [14.66, 120.975];
const MATCH_M     = 60;   // metres — threshold for "same stop"

const DEMAND_COLORS = {
  Normal:   "#30d158",
  Moderate: "#ffd60a",
  High:     "#ff9f0a",
  Critical: "#ff453a",
};

// Reference stops are the verified canonical registry (the same records that
// name every zone), loaded per direction — not the 70-stop evaluation ground
// truth, a separate dataset that used to be hard-coded here.

// ── Helpers ───────────────────────────────────────────────────────────────
function haversineM(a, b) {
  const R = 6_371_000, rad = d => d * Math.PI / 180;
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  return 2 * R * Math.asin(Math.sqrt(
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLon / 2) ** 2 * Math.cos(rad(a[0])) * Math.cos(rad(b[0]))
  ));
}

// Normalise lat/lon field name variations from backend responses
const sLat = s => s.centroid_lat ?? s.latitude ?? s.lat ?? 0;
const sLon = s => s.centroid_lon ?? s.longitude ?? s.lon ?? 0;

/** A zone's name from the backend matcher (same formatter as every map). */
const zoneLabel = s => hotspotLabel(s.canonical_stop_match,
  { cluster_id: s.cluster_id, centroid_lat: sLat(s), centroid_lon: sLon(s) });

function computeDiff(published, pending) {
  const matchedPub = new Set();
  const added = [], unchanged = [];

  for (const p of pending) {
    let minD = Infinity, bestIdx = -1;
    published.forEach((pub, i) => {
      const d = haversineM([sLat(p), sLon(p)], [sLat(pub), sLon(pub)]);
      if (d < minD) { minD = d; bestIdx = i; }
    });
    if (minD <= MATCH_M && bestIdx >= 0) {
      matchedPub.add(bestIdx);
      unchanged.push({ pending: p, published: published[bestIdx] });
    } else {
      added.push(p);
    }
  }
  return { added, unchanged, removed: published.filter((_, i) => !matchedPub.has(i)) };
}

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

// ── Demand tier → admin label mapping ────────────────────────────────────
const ADMIN_TIER = {
  Critical: { label: "High Demand",   color: "#ff453a" },
  High:     { label: "High Demand",   color: "#ff9f0a" },
  Moderate: { label: "Medium Demand", color: "#ffd60a" },
  Normal:   { label: "Low Demand",    color: "#30d158" },
};

// ── Confidence derived from point_count ───────────────────────────────────
function stopConfidence(pointCount) {
  if (pointCount >= 500) return { label: "High",   color: "#30d158" };
  if (pointCount >= 150) return { label: "Medium", color: "#ffd60a" };
  return { label: "Low",    color: "#ff453a" };
}

// ── Recommendation text ───────────────────────────────────────────────────
function stopRecommendation(tier, pointCount) {
  const { label: dl } = ADMIN_TIER[tier] || { label: "Low Demand" };
  const conf = stopConfidence(pointCount).label;
  if (dl === "High Demand"   && conf === "High")   return "Formalize as an official stop. Consider adding signage and passenger shelter.";
  if (dl === "High Demand"   && conf === "Medium") return "High activity observed; consistent across multiple trips. Recommend formal stop placement.";
  if (dl === "High Demand"   && conf === "Low")    return "High activity but inconsistent — recommend additional data collection before formalizing.";
  if (dl === "Medium Demand" && conf === "High")   return "Monitor for formalization; demand is consistent but moderate.";
  if (dl === "Medium Demand" && conf === "Medium") return "Moderate, consistent activity. Include in route planning review.";
  if (dl === "Low Demand"    && conf === "High")   return "Low demand but consistently present. Keep on record for future review.";
  return "Insufficient activity to recommend formal stop status at this time.";
}

// ── Mini map column ───────────────────────────────────────────────────────
function MiniMap({ stops, color, direction, selfRef, otherRef, isSyncing, onSelectStop }) {
  const [refStops, setRefStops] = useState([]);
  useEffect(() => {
    let cancelled = false;
    getCanonicalStops(direction)
      .then(r => { if (!cancelled) setRefStops(stopsForDirection(r.data, direction)); })
      .catch(() => { if (!cancelled) setRefStops([]); });
    return () => { cancelled = true; };
  }, [direction]);
  return (
    <div style={{
      flex: 1, borderRadius: 10, overflow: "hidden",
      border: "1px solid rgba(255,255,255,0.09)",
      minHeight: 240,
    }}>
      <MapContainer
        center={MAP_CENTER} zoom={13}
        zoomControl={false}
        style={{ width: "100%", height: "100%" }}
      >
        <TileLayer attribution={TILE_ATTRIBUTION} url={TILE_URL} maxZoom={TILE_MAX_ZOOM} />
        <MapSyncer selfRef={selfRef} otherRef={otherRef} isSyncing={isSyncing} />

        {/* Verified canonical stops of this direction — small violet dots,
            the same style as the trip map, for alignment reference. */}
        {refStops.map(st => (
          <CircleMarker key={`stop-${st.canonical_stop_id}`} center={[st.latitude, st.longitude]} radius={3.5}
            pathOptions={STOP_STYLE}
          >
            <Tooltip direction="top" sticky>
              <span style={{ fontSize: 11 }}><strong>{st.canonical_name}</strong> · verified stop</span>
            </Tooltip>
          </CircleMarker>
        ))}

        {/* Published / pending cluster stops — demand-colored, clickable */}
        {stops.map((s, i) => {
          const la = sLat(s), lo = sLon(s);
          if (!la || !lo) return null;
          const tier = ADMIN_TIER[s.demand_tier] || { label: "Low Demand", color };
          const hl = zoneLabel(s);
          return (
            <CircleMarker key={`s-${i}`} center={[la, lo]} radius={7}
              pathOptions={{ color: "#fff", fillColor: tier.color, fillOpacity: 0.88, weight: 1.5 }}
              eventHandlers={{ click: () => onSelectStop?.(s) }}
            >
              <Tooltip direction="top" permanent={false}>
                <strong>{hl.text}</strong> <span style={{ fontSize: 10.5, color: "#666" }}>· {markerKind(hl).type}</span><br />
                <span style={{ color: tier.color, fontWeight: 700 }}>{tier.label}</span>
                {s.peak_period && <> · {s.peak_period}</>}
                {s.point_count != null && <><br />{s.point_count} activity pings</>}
              </Tooltip>
            </CircleMarker>
          );
        })}
      </MapContainer>
    </div>
  );
}

// ── Review badge (timer / reviewed / not-yet) ─────────────────────────────
function ReviewBadge({ reviewed, isActive, countdown }) {
  if (reviewed) {
    return (
      <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 800, color: "#30d158" }}>
        ✓ Reviewed
      </span>
    );
  }
  if (isActive) {
    return (
      <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 800, color: "#ffd60a" }}>
        {countdown}s
      </span>
    );
  }
  return (
    <span style={{ marginLeft: 8, fontSize: 10, color: "rgba(255,255,255,0.35)" }}>
      Not reviewed
    </span>
  );
}

// ══════════════════════════════════════════════════════════════════════════
//  Main component
// ══════════════════════════════════════════════════════════════════════════
export default function StopZonePublishPreview({
  routeId = "MR-001",
  onClose,
  onSuccess,
}) {
  const [direction, setDirection] = useState("MALANDAY-RECTO");

  const [data, setData] = useState({
    "MALANDAY-RECTO": { published: [], pending: [], loading: true, error: null },
    "RECTO-MALANDAY": { published: [], pending: [], loading: true, error: null },
  });

  const [forwardReviewed, setForwardReviewed] = useState(false);
  const [returnReviewed,  setReturnReviewed]  = useState(false);
  const [countdown, setCountdown] = useState(3);

  const [publishing,    setPublishing]    = useState(false);
  const [toast,         setToast]         = useState(null);  // { msg, ok }
  const [selectedStop,  setSelectedStop]  = useState(null);  // clicked stop detail

  const leftRef   = useRef(null);
  const rightRef  = useRef(null);
  const isSyncing = useRef(false);
  const timerRef  = useRef(null);

  // ── Load both directions in parallel ────────────────────────────────────
  useEffect(() => {
    ["MALANDAY-RECTO", "RECTO-MALANDAY"].forEach(dir => {
      Promise.all([
        getPublishedStops(routeId, dir).catch(() => ({ data: {} })),
        getStopZonePreview(routeId, dir).catch(() => ({ data: {} })),
      ]).then(([pubRes, pendRes]) => {
        const pubData  = pubRes.data  || {};
        const pendData = pendRes.data || {};
        setData(prev => ({
          ...prev,
          [dir]: {
            published: pubData.stop_zones ?? pubData.stops ?? [],
            pending:   pendData.clusters  ?? pendData.stops ?? [],
            loading:   false,
            error:     null,
          },
        }));
      }).catch(e => {
        setData(prev => ({
          ...prev,
          [dir]: {
            ...prev[dir],
            loading: false,
            error:   e.message || "Failed to load data",
          },
        }));
      });
    });
  }, [routeId]);

  // ── 3-second review timer per direction ──────────────────────────────────
  useEffect(() => {
    const alreadyDone = direction === "MALANDAY-RECTO" ? forwardReviewed : returnReviewed;
    if (alreadyDone) return;

    if (timerRef.current) clearInterval(timerRef.current);
    setCountdown(3);
    let c = 3;

    timerRef.current = setInterval(() => {
      c -= 1;
      setCountdown(c);
      if (c <= 0) {
        clearInterval(timerRef.current);
        if (direction === "MALANDAY-RECTO") setForwardReviewed(true);
        else setReturnReviewed(true);
      }
    }, 1000);

    return () => clearInterval(timerRef.current);
  }, [direction]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Publish handler ──────────────────────────────────────────────────────
  const handlePublish = useCallback(async (dirs) => {
    setPublishing(true);
    try {
      await Promise.all(dirs.map(d => publishStopZones(routeId, d)));
      const labels = dirs
        .map(d => d === "MALANDAY-RECTO" ? "Forward" : "Return")
        .join(" & ");
      setToast({ msg: `✅ Published stop zones for ${labels}`, ok: true });
      setTimeout(() => { onSuccess?.(); onClose(); }, 2200);
    } catch (e) {
      setToast({
        msg: `❌ ${e.response?.data?.detail || e.message || "Publish failed"}`,
        ok: false,
      });
      setTimeout(() => setToast(null), 4500);
    } finally {
      setPublishing(false);
    }
  }, [routeId, onClose, onSuccess]);

  // ── Derived ──────────────────────────────────────────────────────────────
  const cur  = data[direction];
  const diff = computeDiff(cur.published, cur.pending);
  const removalPct = cur.published.length > 0
    ? diff.removed.length / cur.published.length : 0;
  const bigDrop = removalPct > 0.20 && cur.published.length > 0;

  const handleBackdrop = e => { if (e.target === e.currentTarget) onClose(); };

  return createPortal(
    <div className="szpp-overlay" onClick={handleBackdrop}>
      <div className="szpp-modal">

        {/* ── Header ──────────────────────────────────────────────────── */}
        <div className="szpp-header">
          <div>
            <h2 className="szpp-title">Stop Zone Publishing Preview</h2>
            <p className="szpp-subtitle">
              Compare newly-detected clusters with what is currently live
              before pushing to the passenger map.
            </p>
          </div>
          <button className="szpp-close-btn" onClick={onClose}>✕</button>
        </div>

        {/* ── Direction toggle ─────────────────────────────────────────── */}
        <div className="szpp-dir-row">
          {[
            { val: "MALANDAY-RECTO", label: "Forward" },
            { val: "RECTO-MALANDAY", label: "Return"  },
          ].map(({ val, label }) => {
            const isActive  = direction === val;
            const reviewed  = val === "MALANDAY-RECTO" ? forwardReviewed : returnReviewed;
            return (
              <button
                key={val}
                className={`szpp-dir-btn ${isActive ? "active" : ""}`}
                onClick={() => setDirection(val)}
              >
                {label}
                <ReviewBadge
                  reviewed={reviewed}
                  isActive={isActive && !reviewed}
                  countdown={countdown}
                />
              </button>
            );
          })}
          <span style={{ marginLeft: "auto", fontSize: 11, color: "rgba(255,255,255,0.30)" }}>
            Review each direction for 3 s to unlock publish
          </span>
        </div>

        {/* ── Point-type legend ───────────────────────────────────────── */}
        <div style={{
          display: "flex", gap: 16, alignItems: "center", flexWrap: "wrap",
          padding: "5px 12px", background: "rgba(0,0,0,0.25)",
          borderBottom: "1px solid rgba(255,255,255,0.06)", fontSize: 11,
          color: "rgba(255,255,255,0.50)",
        }}>
          {[
            { color: "#8e8e93", label: "Ground Truth (70 stops)",          fill: true },
            { color: "#ff453a", label: "High Demand Stop",                 fill: true },
            { color: "#ffd60a", label: "Medium Demand Stop",               fill: true },
            { color: "#30d158", label: "Low Demand Stop",                  fill: true },
            { color: "#ffd60a", label: "Suggested Zone (pending review)",  fill: false },
          ].map(({ color, label, fill }) => (
            <span key={label} style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <span style={{
                width: 9, height: 9, borderRadius: "50%", flexShrink: 0,
                background: fill ? color : "transparent",
                border: `1.5px solid ${color}`,
                display: "inline-block",
              }} />
              {label}
            </span>
          ))}
          <span style={{ marginLeft: "auto", color: "rgba(255,255,255,0.25)" }}>
            Raw GPS not shown
          </span>
        </div>

        {/* ── Two-column map view ──────────────────────────────────────── */}
        {cur.loading ? (
          <div className="szpp-loading">
            <div className="szpp-spinner" />
            <span>Loading stop data…</span>
          </div>
        ) : cur.error ? (
          <div className="szpp-error">⚠️ {cur.error}</div>
        ) : (
          <div className="szpp-columns">

            {/* Left: Currently Published (LIVE) */}
            <div className="szpp-col">
              <div className="szpp-col-head">
                <span className="szpp-badge szpp-badge-live">LIVE</span>
                <span className="szpp-col-title">Currently Published</span>
                <span className="szpp-col-count">{cur.published.length} stops</span>
              </div>
              <div style={{ fontSize: 10, color: "rgba(255,255,255,0.35)", marginBottom: 6, paddingLeft: 2 }}>
                {direction === "MALANDAY-RECTO" ? "Malanday → Recto corridor" : "Recto → Malanday corridor"}
              </div>
              <MiniMap
                key={`${direction}-live`}
                stops={cur.published}
                color="#30d158"
                direction={direction}
                selfRef={leftRef}
                otherRef={rightRef}
                isSyncing={isSyncing}
                onSelectStop={setSelectedStop}
              />
              <div className="szpp-col-footer">
                {diff.removed.length > 0 && (
                  <span style={{ color: "#ff453a" }}>
                    −{diff.removed.length} will be removed
                  </span>
                )}
                {diff.unchanged.length > 0 && (
                  <span style={{ color: "rgba(255,255,255,0.35)" }}>
                    {diff.unchanged.length} unchanged
                  </span>
                )}
              </div>
            </div>

            {/* Centre: diff summary */}
            <div className="szpp-diff-col">
              <div className="szpp-diff-item szpp-diff-added">
                <span className="szpp-diff-num">+{diff.added.length}</span>
                <span>added</span>
              </div>
              <div className="szpp-diff-item szpp-diff-removed">
                <span className="szpp-diff-num">−{diff.removed.length}</span>
                <span>removed</span>
              </div>
              <div className="szpp-diff-item szpp-diff-same">
                <span className="szpp-diff-num">{diff.unchanged.length}</span>
                <span>same</span>
              </div>
            </div>

            {/* Right: Newly Detected (PENDING) */}
            <div className="szpp-col">
              <div className="szpp-col-head">
                <span className="szpp-badge szpp-badge-pending">PENDING</span>
                <span className="szpp-col-title">Suggested Stop Zones</span>
                <span className="szpp-col-count">{cur.pending.length} zones</span>
              </div>
              <div style={{ fontSize: 10, color: "rgba(255,255,255,0.35)", marginBottom: 6, paddingLeft: 2 }}>
                {direction === "MALANDAY-RECTO" ? "Malanday → Recto corridor" : "Recto → Malanday corridor"}
              </div>
              <MiniMap
                key={`${direction}-pending`}
                stops={cur.pending}
                color="#ffd60a"
                direction={direction}
                selfRef={rightRef}
                otherRef={leftRef}
                isSyncing={isSyncing}
                onSelectStop={setSelectedStop}
              />
              <div className="szpp-col-footer">
                {diff.added.length > 0 && (
                  <span style={{ color: "#30d158" }}>
                    +{diff.added.length} new zones
                  </span>
                )}
                {cur.pending.length === 0 && (
                  <span style={{ color: "rgba(255,255,255,0.35)" }}>
                    No suggested zones yet
                  </span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ── Warning banners ─────────────────────────────────────────── */}
        {bigDrop && (
          <div className="szpp-banner szpp-banner-warn">
            ⚠️{" "}
            <strong>
              Large reduction: {diff.removed.length} of {cur.published.length} published stops
              will be removed ({(removalPct * 100).toFixed(0)}%).
            </strong>{" "}
            Verify the new DBSCAN data is correct before publishing.
          </div>
        )}
        {!cur.loading && cur.pending.length === 0 && !cur.error && (
          <div className="szpp-banner szpp-banner-info">
            ℹ️ No suggested stop zones detected for{" "}
            <strong>
              {direction === "MALANDAY-RECTO"
                ? "Malanday → Recto"
                : "Recto → Malanday"}
            </strong>
            . Ensure completed trips with GOOD GPS logs exist for this corridor.
          </div>
        )}

        {/* ── Stop detail panel (appears when a marker is clicked) ─────── */}
        {selectedStop && (() => {
          const tier   = ADMIN_TIER[selectedStop.demand_tier] || { label: "Low Demand", color: "#8e9ab0" };
          const conf   = stopConfidence(selectedStop.point_count ?? 0);
          const rec    = stopRecommendation(selectedStop.demand_tier, selectedStop.point_count ?? 0);
          return (
            <div style={{
              margin: "0 12px 12px", padding: "14px 16px",
              background: "rgba(255,255,255,0.05)",
              border: `1px solid ${tier.color}44`,
              borderLeft: `3px solid ${tier.color}`,
              borderRadius: 10, fontSize: 12, position: "relative",
            }}>
              <button
                onClick={() => setSelectedStop(null)}
                style={{ position: "absolute", top: 8, right: 10, background: "none", border: "none", color: "rgba(255,255,255,0.35)", cursor: "pointer", fontSize: 15, lineHeight: 1 }}
              >x</button>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: 14, fontWeight: 800, color: "rgba(255,255,255,0.92)", marginBottom: 2 }}>
                    {zoneLabel(selectedStop).text}
                  </div>
                  <div style={{ fontSize: 11, color: "rgba(255,255,255,0.45)", marginBottom: 6 }}>
                    {markerKind(zoneLabel(selectedStop)).type} · {zoneLabel(selectedStop).detail}
                  </div>
                  <div style={{ fontWeight: 700, color: tier.color, marginBottom: 4 }}>{tier.label}</div>
                  <div style={{ color: "rgba(255,255,255,0.55)", marginBottom: 2 }}>
                    Peak period: <strong style={{ color: "rgba(255,255,255,0.80)" }}>{selectedStop.peak_period || "—"}</strong>
                  </div>
                  <div style={{ color: "rgba(255,255,255,0.55)", marginBottom: 2 }}>
                    Avg occupancy: <strong style={{ color: "rgba(255,255,255,0.80)" }}>{selectedStop.avg_occupancy != null ? `${selectedStop.avg_occupancy.toFixed(1)} pax` : "—"}</strong>
                  </div>
                  <div style={{ color: "rgba(255,255,255,0.55)", marginBottom: 2 }}>
                    Load factor: <strong style={{ color: "rgba(255,255,255,0.80)" }}>{selectedStop.load_factor_pct != null ? `${selectedStop.load_factor_pct.toFixed(1)}%` : "—"}</strong>
                  </div>
                  <div style={{ color: "rgba(255,255,255,0.55)" }}>
                    Activity pings: <strong style={{ color: "rgba(255,255,255,0.80)" }}>{selectedStop.point_count?.toLocaleString() ?? "—"}</strong>
                  </div>
                </div>
                <div style={{ flex: "1 1 220px" }}>
                  <div style={{ color: "rgba(255,255,255,0.40)", marginBottom: 4, fontSize: 10, textTransform: "uppercase", letterSpacing: "0.09em" }}>Confidence</div>
                  <div style={{ color: conf.color, fontWeight: 700, marginBottom: 8 }}>{conf.label}</div>
                  <div style={{ color: "rgba(255,255,255,0.40)", marginBottom: 4, fontSize: 10, textTransform: "uppercase", letterSpacing: "0.09em" }}>Recommendation</div>
                  <div style={{ color: "rgba(255,255,255,0.70)", lineHeight: 1.5 }}>{rec}</div>
                </div>
              </div>
            </div>
          );
        })()}

        {/* ── Footer ──────────────────────────────────────────────────── */}
        <div className="szpp-footer">
          <button
            className="szpp-btn szpp-btn-cancel"
            onClick={onClose}
            disabled={publishing}
          >
            Cancel
          </button>

          <div style={{ flex: 1 }} />

          <button
            className="szpp-btn szpp-btn-dir"
            disabled={!forwardReviewed || publishing}
            onClick={() => handlePublish(["MALANDAY-RECTO"])}
            title={!forwardReviewed
              ? "Switch to Forward and wait 3 s to review"
              : "Publish Malanday → Recto stop zones"}
          >
            📤 Publish Forward
          </button>

          <button
            className="szpp-btn szpp-btn-dir"
            disabled={!returnReviewed || publishing}
            onClick={() => handlePublish(["RECTO-MALANDAY"])}
            title={!returnReviewed
              ? "Switch to Return and wait 3 s to review"
              : "Publish Recto → Malanday stop zones"}
          >
            📤 Publish Return
          </button>

          <button
            className="szpp-btn szpp-btn-both"
            disabled={!forwardReviewed || !returnReviewed || publishing}
            onClick={() => handlePublish(["MALANDAY-RECTO", "RECTO-MALANDAY"])}
          >
            {publishing ? "Publishing…" : "📤 Publish Both"}
          </button>
        </div>

      </div>

      {/* ── Toast notification ───────────────────────────────────────────── */}
      {toast && (
        <div className={`szpp-toast ${toast.ok ? "szpp-toast-ok" : "szpp-toast-err"}`}>
          {toast.msg}
        </div>
      )}
    </div>,
    document.body
  );
}
