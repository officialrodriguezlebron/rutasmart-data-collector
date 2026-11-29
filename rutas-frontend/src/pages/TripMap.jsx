/**
 * TripMap — RutaSmart trip visualization overlay (night mode only)
 *
 * A professional, information-dense map view for inspecting a completed trip.
 *
 * Features:
 *  - Eager leaflet.heat load (no flicker on first render)
 *  - Animated, weighted heatmap with occupancy-aware gradient
 *  - DBSCAN clusters with demand-tier ring + numeric label
 *  - Actual recorded trip path as orange dashed polyline
 *  - START / END pin markers with permanent labels
 *  - Corridor reference route + corridor bounding-box overlay
 *  - Verified canonical stops of the trip's direction, from the same registry
 *    the hotspot matcher uses (toggleable via Legend panel)
 *  - Every cluster named by hotspotLabel(), the one formatter shared with
 *    Demand Hotspots and the Analytics Engine (backend decides the name)
 *  - Actual recorded GPS positions and DBSCAN centroids: nothing is snapped
 *    to the corridor or moved to a stop
 *  - Whole-day mode (tripIds + merged clusters): one path per trip, one
 *    direction, the clusters of the merged By Day run
 *  - Quality filter (All / Good+Acc only) + demand tier filter
 *  - Trip metadata header — total distance, max occupancy, avg load factor
 *  - Auto-fit on load + "Fit to Data" button
 *  - Collapsible right-side Legend panel with 8 sections
 *  - Scale bar + zoom controls
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  MapContainer, TileLayer, CircleMarker,
  Polyline, Rectangle, Tooltip, useMap, useMapEvents, ZoomControl, ScaleControl,
} from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../config/basemap";
import "leaflet.heat";  // eager import — guarantees L.heatLayer exists before first render
import { getCanonicalStops, getRawLogs, runAllAnalytics } from "../services/api";
import { hotspotLabel } from "../utils/adminFormatters";
import { DIRECTION_OPTIONS, RM, directionForTrip, stopsForDirection, tracksByTrip } from "../utils/tripMapData";
import { filterLogsByQuality } from "../utils/logQuality";
import { createLatestGate, isAbortError } from "../utils/latestRequest";
import "./TripMap.css";

// ── Default Leaflet icon URLs ─────────────────────────────────────────────
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl:       "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl:     "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

// ── Constants ─────────────────────────────────────────────────────────────
const CORRIDOR_CENTER = [14.6600, 120.975];
const CORRIDOR_BOUNDS = [[14.55, 120.95], [14.75, 121.05]];


const CLUSTER_COLORS = {
  TRUE_STOP:      "#1565c0",
  CREEPING_QUEUE: "#ef6c00",
  MOVING:         "#c62828",
};

const DEMAND_COLORS = {
  Normal:   "#2e7d32",
  Moderate: "#f9a825",
  High:     "#ef6c00",
  Critical: "#c62828",
};

const QUALITY_COLORS = {
  GOOD:       "#2e7d32",
  ACCEPTABLE: "#f9a825",
  POOR:       "#c62828",
};

// ── Corridor polyline ─────────────────────────────────────────────────────
import { CORRIDOR, RETURN_CORRIDOR } from "../data/corridor";

const corridorFor = (direction) => (direction === RM ? RETURN_CORRIDOR : CORRIDOR);

// The map used to carry its own hard-coded list of 61 "ground truth" stops
// (rounded to ~100 m, including records the coordinate audit excluded or
// rejected) and snapped every GPS log and cluster centroid onto the corridor
// line before drawing. Both are gone: stops come from the verified registry
// (GET /analytics/canonical-stops) and positions are drawn as recorded.

// ── Label decluttering ────────────────────────────────────────────────────
// Every TRUE_STOP cluster used to get a permanent tooltip, so clusters that sit
// close together stacked their labels on top of each other and hid one another.
//
// Web Mercator pixel position at a given zoom (Leaflet CRS.EPSG3857 uses a
// 256 * 2^zoom world). Only the distance *between* labels matters, and that
// depends on zoom alone — panning moves every point by the same offset — so the
// map instance is not needed and this stays a pure function.
function projectPx(lat, lon, zoom) {
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const s = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale;
  return { x, y };
}

// Reports the live zoom level so label collisions can be recomputed. State is
// set from a Leaflet event callback, never from an effect.
function ZoomTracker({ onZoom }) {
  const map = useMapEvents({
    zoomend: () => onZoom(map.getZoom()),
    moveend: () => onZoom(map.getZoom()),
  });
  return null;
}

// ── Distance utility (Haversine, meters) ──────────────────────────────────
function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLon = toRad(b[1] - a[1]);
  const lat1 = toRad(a[0]);
  const lat2 = toRad(b[0]);
  const x = Math.sin(dLat / 2) ** 2 +
            Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.sqrt(x));
}

// ── Auto-fit map to data ──────────────────────────────────────────────────
function FitToData({ logs, corridorRoute, fitTrigger }) {
  const map = useMap();

  useEffect(() => {
    const pts = [];
    if (corridorRoute?.length) pts.push(...corridorRoute);
    if (logs?.length) {
      for (const log of logs) {
        if (typeof log.lat === "number" && typeof log.lon === "number") {
          pts.push([log.lat, log.lon]);
        }
      }
    }
    if (pts.length === 0) return;
    const bounds = L.latLngBounds(pts);
    if (bounds.isValid()) {
      map.fitBounds(bounds, { padding: [60, 60], maxZoom: 16, animate: true });
    }
  }, [map, logs, corridorRoute, fitTrigger]);

  return null;
}

// ── Heatmap layer (no async import — leaflet.heat loaded eagerly above) ──
function HeatmapLayer({ points, visible, intensity }) {
  const map = useMap();
  const heatRef = useRef(null);

  useEffect(() => {
    if (heatRef.current) {
      map.removeLayer(heatRef.current);
      heatRef.current = null;
    }
    if (!visible || !points.length) return;

    const maxOcc = Math.max(...points.map(p => p.occupancy ?? 0), 1);
    const heatPoints = points.map(p => [
      p.lat,
      p.lon,
      Math.min(1, (p.occupancy / maxOcc) * intensity),
    ]);

    heatRef.current = L.heatLayer(heatPoints, {
      radius: 28,
      blur: 22,
      maxZoom: 17,
      max: 1.0,
      minOpacity: 0.35,
      gradient: {
        0.0: "#1a237e",
        0.2: "#1976d2",
        0.4: "#00acc1",
        0.6: "#ffd54f",
        0.8: "#fb8c00",
        1.0: "#c62828",
      },
    }).addTo(map);

    return () => {
      if (heatRef.current) {
        map.removeLayer(heatRef.current);
        heatRef.current = null;
      }
    };
  }, [points, visible, intensity, map]);

  return null;
}

// ── Custom DivIcon for cluster numbers ────────────────────────────────────
function ClusterNumber({ cluster }) {
  const map = useMap();
  const markerRef = useRef(null);

  useEffect(() => {
    if (markerRef.current) {
      map.removeLayer(markerRef.current);
    }
    const color = CLUSTER_COLORS[cluster.cluster_type] || "#555";
    const icon = L.divIcon({
      className: "rs-cluster-label",
      html: `<div class="rs-cluster-bubble" style="background:${color}">${cluster.cluster_id}</div>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12],
    });
    markerRef.current = L.marker(
      [cluster.centroid_lat, cluster.centroid_lon],
      { icon, interactive: false }
    ).addTo(map);
    return () => {
      if (markerRef.current) map.removeLayer(markerRef.current);
    };
  }, [cluster, map]);

  return null;
}

// ══════════════════════════════════════════════════════════════════════════
//  Main component
// ══════════════════════════════════════════════════════════════════════════
export default function TripMap({
  tripId, onClose,
  // Optional. Direction when the caller knows it (else parsed from tripId).
  direction: directionProp,
  // Whole-day mode: the trips of one day and direction, with the clusters
  // and overall load factor of their merged run (/analytics/merged/run-all).
  tripIds, clusters: dayClusters, overallLF: dayOverallLF, title,
}) {
  const dayMode = Array.isArray(tripIds) && tripIds.length > 0;
  const ids = useMemo(() => (dayMode ? tripIds : tripId ? [tripId] : []), [dayMode, tripIds, tripId]);
  const idsKey = ids.join(",");
  const direction = directionForTrip(dayMode ? undefined : tripId, directionProp);
  const corridorPath = corridorFor(direction);
  // Every log of the trip (quality=all), fetched once per trip. The quality
  // filter is applied in the browser below.
  const [logsByTrip,  setLogsByTrip]  = useState({});
  const [tripLF,      setTripLF]      = useState(null);
  const [clusterErr,  setClusterErr]  = useState(null);
  const [tripClusters, setTripClusters] = useState([]);
  const [stops,       setStops]       = useState([]);
  const [loading,     setLoading]     = useState(true);
  const [error,       setError]       = useState(null);

  // Layer toggles
  const [showHeat,    setShowHeat]    = useState(true);
  const [showDots,    setShowDots]    = useState(false);
  const [showCluster, setShowCluster] = useState(true);
  const [showStops,   setShowStops]   = useState(true);
  const [showRoute,   setShowRoute]   = useState(true);
  const [showTrace,   setShowTrace]   = useState(true);
  const [showBBox,    setShowBBox]    = useState(false);

  // Filters
  const [qualFilter,  setQualFilter]  = useState("all");
  const [tierFilter,  setTierFilter]  = useState("all");
  const [intensity,   setIntensity]   = useState(1.0);

  // View
  const [fitTrigger,      setFitTrigger]      = useState(0);
  const [showLegendPanel, setShowLegendPanel] = useState(false);
  const [mapZoom,         setMapZoom]         = useState(13);

  // ── Load data ──────────────────────────────────────────────────────────
  // Depends on tripId only. It used to depend on the quality filter as well,
  // so toggling all/good/poor re-ran /run-all (DBSCAN) for a result the
  // filter does not affect, and re-downloaded logs the page already had.
  // Stable for the component lifetime; created once.
  const [gate] = useState(createLatestGate);
  useEffect(() => () => gate.cancel(), [gate]);

  useEffect(() => {
    if (!idsKey) return;
    const { signal, isCurrent } = gate.begin();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true); setError(null); setClusterErr(null);
    const list = idsKey.split(",");

    // Single trip: its own run-all (clusters + names). Whole day: the merged
    // run's clusters arrive as a prop, so only the GPS logs are fetched here.
    const analyticsPromise = dayMode ? Promise.resolve(null)
      : runAllAnalytics(list[0], 50, 5, { signal }).catch(e => {
          if (isCurrent() && !isAbortError(e)) {
            setClusterErr(
              e.response?.data?.detail ||
              "Cluster analysis failed — the trip may have too few logs."
            );
          }
          return null;
        });
    const logsPromise = Promise.all(list.map(id =>
      getRawLogs(id, "all", { signal }).then(r => [id, r.data || []])));

    Promise.all([logsPromise, analyticsPromise])
      .then(([pairs, analyticsRes]) => {
        if (!isCurrent()) return;
        setLogsByTrip(Object.fromEntries(pairs));
        setTripClusters(analyticsRes?.data?.dbscan?.clusters || []);
        // overallLF: the trip-level load factor the backend already computes —
        // mean of occupancy / official_capacity across every GPS log. Read
        // straight from the run-all payload; nothing is recomputed here.
        setTripLF(analyticsRes?.data?.load_factor?.overall?.avg_lf ?? null);
      })
      .catch(e => {
        if (isCurrent() && !isAbortError(e)) setError(e.response?.data?.detail || "Failed to load map data.");
      })
      .finally(() => { if (isCurrent()) setLoading(false); });
  }, [idsKey, dayMode, gate]);

  // Verified canonical stops for this direction. Optional context: a failure
  // leaves the layer empty and never blocks the trip itself.
  useEffect(() => {
    let cancelled = false;
    getCanonicalStops(direction)
      .then(r => { if (!cancelled) setStops(stopsForDirection(r.data, direction)); })
      .catch(() => { if (!cancelled) setStops([]); });
    return () => { cancelled = true; };
  }, [direction]);

  const clusters = useMemo(() => (dayMode ? (dayClusters || []) : tripClusters),
    [dayMode, dayClusters, tripClusters]);
  const overallLF = dayMode ? (dayOverallLF ?? null) : tripLF;
  const allLogs = useMemo(() => ids.flatMap(id => logsByTrip[id] || []), [ids, logsByTrip]);

  /** The logs for the selected quality: same set and order the endpoint
   *  returned for ?quality=good|poor (utils/logQuality.js). */
  const tracks = useMemo(() => tracksByTrip(Object.fromEntries(
    ids.map(id => [id, filterLogsByQuality(logsByTrip[id] || [], qualFilter)]))), [ids, logsByTrip, qualFilter]);
  const logs = useMemo(() => tracks.flatMap(t => t.points), [tracks]);

  // ── Trip-level stats, from the logs on screen (as before) ──────────────
  const stats = useMemo(() => {
    // As before: no stats until a load has succeeded (none on a failed load).
    if (!allLogs.length && (loading || error)) return null;
    const raw = logs;
    const clusterList = clusters;
    const good = raw.filter(l => l.quality === "GOOD").length;
    const acc  = raw.filter(l => l.quality === "ACCEPTABLE").length;
    const poor = raw.filter(l => l.quality === "POOR").length;
    const maxOcc = Math.max(...raw.map(l => l.occupancy ?? 0), 0);

    const [[minLat, minLon], [maxLat, maxLon]] = CORRIDOR_BOUNDS;
    const outOfCorridor = raw.filter(
      l => l.lat < minLat || l.lat > maxLat ||
           l.lon < minLon || l.lon > maxLon
    ).length;

    // Distance per trip: the last point of one trip is never joined to the
    // first point of the next.
    let distM = 0;
    for (const t of tracks) {
      for (let i = 1; i < t.points.length; i++) {
        distM += haversineMeters(
          [t.points[i - 1].lat, t.points[i - 1].lon],
          [t.points[i].lat, t.points[i].lon]
        );
      }
    }

    // Two distinct quantities — see docs/load-factor-definitions.md.
    //
    // avgStopOcc: unweighted mean of the per-cluster load factor across the
    // detected stop clusters. It covers dwell points only, not the whole
    // trip, and weights a 3-point cluster the same as a 16-point one. It is
    // therefore NOT the trip's load factor and must not be labelled as one.
    const avgStopOcc = clusterList.length
      ? clusterList.reduce((s, c) => s + (c.load_factor_pct || 0), 0) / clusterList.length
      : 0;

    return {
      total: raw.length,
      good, acc, poor,
      maxOcc,
      clusters: clusterList.length,
      trueStops: clusterList.filter(c => c.cluster_type === "TRUE_STOP").length,
      queues:    clusterList.filter(c => c.cluster_type === "CREEPING_QUEUE").length,
      moving:    clusterList.filter(c => c.cluster_type === "MOVING").length,
      outOfCorridor,
      distanceKm: distM / 1000,
      avgStopOcc,
      overallLF,
    };
  }, [logs, tracks, clusters, overallLF, loading, error, allLogs.length]);

  // ── Derived: filtered logs for rendering ───────────────────────────────
  // The recorded positions, as recorded. Snapping them onto the corridor
  // line hid real GPS behaviour (and moved every point by up to tens of m).
  const filteredLogs = logs;

  // ── Derived: which cluster labels can be shown permanently ─────────────
  // Previously every TRUE_STOP cluster carried a permanent tooltip, so clusters
  // sitting close together stacked their labels and hid one another.
  //
  // Greedy top-down placement. The START and END pins are reserved first —
  // they are fixed landmarks and must never be covered — then the busiest
  // clusters claim their label box. A cluster whose box would overlap one
  // already placed falls back to a hover tooltip instead of a permanent one.
  // Nothing is removed: every cluster keeps its marker, rings, number bubble
  // and full tooltip content on hover. Zooming in frees space, so more labels
  // become permanent automatically.
  const permanentLabelIds = useMemo(() => {
    const LABEL_W = 172, LABEL_H = 54, GAP = 4;
    const PIN_W = 78, PIN_H = 26, PIN_R = 11;
    const placed = [];
    const keep = new Set();

    // Reserve the START / END pin labels before anything else.
    const ends = [];
    if (!dayMode && filteredLogs.length > 0) ends.push(filteredLogs[0]);
    if (!dayMode && filteredLogs.length > 1) ends.push(filteredLogs[filteredLogs.length - 1]);
    for (const e of ends) {
      const p = projectPx(e.lat, e.lon, mapZoom);
      placed.push({
        x1: p.x - PIN_W / 2 - GAP, x2: p.x + PIN_W / 2 + GAP,
        y1: p.y - PIN_R - PIN_H - 12 - GAP, y2: p.y - PIN_R - 12 + GAP,
      });
    }

    const ordered = clusters
      .filter(c => c.cluster_type === "TRUE_STOP")
      .slice()
      .sort((a, b) => (b.point_count || 0) - (a.point_count || 0));
    for (const c of ordered) {
      const p = projectPx(c.centroid_lat, c.centroid_lon, mapZoom);
      const r = Math.max(14, Math.min(48, (c.point_count || 0) * 2.5));
      const box = {
        x1: p.x - LABEL_W / 2 - GAP, x2: p.x + LABEL_W / 2 + GAP,
        y1: p.y - r - LABEL_H - GAP, y2: p.y - r + GAP,
      };
      const collides = placed.some(q =>
        box.x1 < q.x2 && box.x2 > q.x1 && box.y1 < q.y2 && box.y2 > q.y1);
      if (!collides) { placed.push(box); keep.add(c.cluster_id); }
    }
    return keep;
  }, [clusters, filteredLogs, mapZoom, dayMode]);

  // ── Derived: filtered clusters by demand tier ──────────────────────────
  const filteredClusters = useMemo(() => {
    // The DBSCAN centroid is the hotspot's coordinate: drawn exactly as
    // returned, never snapped to the corridor or moved to a stop.
    return tierFilter === "all"
      ? clusters
      : clusters.filter(c => c.demand_tier === tierFilter);
  }, [clusters, tierFilter]);

  if (!idsKey) return null;
  const dirText = DIRECTION_OPTIONS.find(o => o.value === direction)?.label || direction;

  return (
    <div className="tripmap-overlay">
      <div className="tripmap-container dark">

        {/* ── Header ─────────────────────────────────────────────────── */}
        <div className="tripmap-header">
          <div>
            <h2 className="tripmap-title">{dayMode ? (title || "Day Map") : "Trip Map · Inspection"}</h2>
            <p className="tripmap-subtitle">
              {dayMode ? `${ids.length} trip${ids.length === 1 ? "" : "s"}` : tripId}
              <span style={{
                marginLeft: 10, fontSize: 11, padding: "2px 8px", borderRadius: 99,
                background: direction === RM ? "rgba(255,214,10,.15)" : "rgba(66,165,245,.15)",
                color: direction === RM ? "#ffd60a" : "#42a5f5",
                fontWeight: 700, verticalAlign: "middle",
              }}>
                {dirText}
              </span>
            </p>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="tripmap-toggle"
              onClick={() => setFitTrigger(t => t + 1)}
              title="Zoom map to show all recorded GPS data"
              style={{ background: "#1565c0", color: "#fff", borderColor: "#1565c0", fontWeight: 700 }}
            >
              🎯 Fit to Data
            </button>
            <button className="tripmap-close" onClick={onClose}>✕ Close</button>
          </div>
        </div>

        {/* ── Trip metadata ridge ────────────────────────────────────── */}
        {stats && (
          <div className="rs-metadata-ridge">
            <span>📍 <strong>{stats.total}</strong> logs</span>
            <span>📏 <strong>{stats.distanceKm.toFixed(2)}</strong> km traveled</span>
            <span>🚏 <strong>{stats.trueStops}</strong> true stops</span>
            <span>👥 <strong>{stats.maxOcc}</strong> max occupancy</span>
            {stats.overallLF != null && (
              <span title="Mean of occupancy ÷ capacity across every GPS log in this trip (backend /load-factor).">
                📊 <strong>{stats.overallLF.toFixed(1)}%</strong> overall load factor
              </span>
            )}
            <span title="Unweighted mean of the per-cluster load factor across detected stop clusters — dwell points only, not the whole trip.">
              📈 <strong>{stats.avgStopOcc.toFixed(0)}%</strong> avg occupancy at detected stops
            </span>
          </div>
        )}

        {/* ── Layer + Filter Controls ────────────────────────────────── */}
        <div className="tripmap-controls">
          <div className="tripmap-toggles">
            {[
              { key: "heat",    label: "🔥 Heat",    state: showHeat,    setter: setShowHeat    },
              { key: "dots",    label: "● Logs",     state: showDots,    setter: setShowDots    },
              { key: "trace",   label: "Path",       state: showTrace,   setter: setShowTrace   },
              { key: "cluster", label: "Clusters",   state: showCluster, setter: setShowCluster },
              { key: "route",   label: "Corridor",   state: showRoute,   setter: setShowRoute   },
              { key: "bbox",    label: "Bounds",     state: showBBox,    setter: setShowBBox    },
            ].map(({ key, label, state, setter }) => (
              <button
                key={key}
                className={`tripmap-toggle ${state ? "active" : ""}`}
                onClick={() => setter(!state)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="tripmap-quality-filter">
            <span>Quality:</span>
            {[["all", "All"], ["good", "GOOD + ACC"]].map(([val, lbl]) => (
              <button
                key={val}
                className={`tripmap-toggle ${qualFilter === val ? "active" : ""}`}
                onClick={() => setQualFilter(val)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {/* ── Demand-tier filter + Heatmap intensity slider ──────────── */}
        {showHeat || showCluster ? (
          <div className="rs-filter-row">
            {showCluster && (
              <div className="rs-filter-group">
                <span className="rs-filter-label">Demand tier:</span>
                {["all", "Normal", "Moderate", "High", "Critical"].map(t => (
                  <button
                    key={t}
                    className={`rs-tier-chip ${tierFilter === t ? "active" : ""}`}
                    onClick={() => setTierFilter(t)}
                    style={t !== "all" && tierFilter === t
                      ? { background: DEMAND_COLORS[t], borderColor: DEMAND_COLORS[t], color: "#fff" }
                      : t !== "all"
                        ? { borderColor: DEMAND_COLORS[t], color: DEMAND_COLORS[t] }
                        : {}}
                  >
                    {t === "all" ? "All" : t}
                  </button>
                ))}
              </div>
            )}
            {showHeat && (
              <div className="rs-filter-group">
                <span className="rs-filter-label">Heat intensity:</span>
                <input
                  type="range" min="0.4" max="2" step="0.1"
                  value={intensity}
                  onChange={(e) => setIntensity(parseFloat(e.target.value))}
                  className="rs-intensity-slider"
                />
                <span className="rs-intensity-value">{intensity.toFixed(1)}×</span>
              </div>
            )}
          </div>
        ) : null}

        {clusterErr && (
          <div className="rs-banner rs-banner-warn">⚠️ {clusterErr}</div>
        )}
        {stats && stats.outOfCorridor > 0 && (
          <div className="rs-banner rs-banner-info">
            ℹ️ <strong>{stats.outOfCorridor}</strong> log{stats.outOfCorridor === 1 ? "" : "s"} recorded
            outside the Malanday–Recto corridor bounds. They appear on the map but
            are excluded from stop clustering (occupancy still counts toward demand & load factor).
          </div>
        )}

        {/* ── Map ────────────────────────────────────────────────────── */}
        <div className="tripmap-map-wrap">
          {loading && (
            <div className="tripmap-loading">
              <div className="tripmap-spinner" />
              <p>Loading trip data…</p>
            </div>
          )}
          {error && <div className="tripmap-error">{error}</div>}

          {!loading && !error && (
            <MapContainer
              center={CORRIDOR_CENTER}
              zoom={13}
              zoomControl={false}
              style={{ width: "100%", height: "100%" }}
            >
              <TileLayer
                attribution={TILE_ATTRIBUTION}
                url={TILE_URL}
                maxZoom={TILE_MAX_ZOOM}
              />
              <ZoomTracker onZoom={setMapZoom} />
              <ZoomControl position="bottomright" />
              <ScaleControl position="bottomleft" imperial={false} />

              <FitToData
                logs={filteredLogs}
                corridorRoute={showRoute ? corridorPath : null}
                fitTrigger={fitTrigger}
              />

              {/* Corridor bbox */}
              {showBBox && (
                <Rectangle
                  bounds={CORRIDOR_BOUNDS}
                  pathOptions={{
                    color: "#7b1fa2",
                    weight: 2.5,
                    fillOpacity: 0.04,
                    fillColor: "#7b1fa2",
                    dashArray: "10,8",
                  }}
                />
              )}

              {/* Corridor route — two-layer line for dark tile */}
              {showRoute && (<>
                <Polyline
                  positions={corridorPath}
                  pathOptions={{
                    color: "#0d47a1",
                    weight: 12,
                    opacity: 0.10,
                  }}
                />
                <Polyline
                  positions={corridorPath}
                  pathOptions={{
                    color: "#42a5f5",
                    weight: 4,
                    opacity: 0.90,
                  }}
                />
              </>)}

              {/* Trip path — dashed orange line */}
              {/* One path per trip: separate trips are never joined. */}
              {showTrace && tracks.map(t => t.points.length > 1 && (
                <Polyline
                  key={`trace-${t.tripId}`}
                  positions={t.points.map(l => [l.lat, l.lon])}
                  pathOptions={{
                    color: "#ff6f00",
                    weight: dayMode ? 2 : 3,
                    opacity: dayMode ? 0.65 : 0.90,
                    dashArray: "6,8",
                  }}
                />
              ))}

              {/* Heatmap */}
              {showHeat && (
                <HeatmapLayer
                  points={filteredLogs}
                  visible={showHeat}
                  intensity={intensity}
                />
              )}

              {/* Raw log dots */}
              {showDots && filteredLogs.map((log, i) => {
                const isPoor = log.quality === "POOR";
                const fill   = QUALITY_COLORS[log.quality] || "#888";
                return (
                  <CircleMarker
                    key={i}
                    center={[log.lat, log.lon]}
                    radius={isPoor ? 6 : 5}
                    pathOptions={{
                      color: "#ffffff",
                      fillColor: fill,
                      fillOpacity: isPoor ? 0.65 : 0.92,
                      weight: 1.5,
                    }}
                  >
                    <Tooltip sticky>
                      <strong>{log.quality}</strong>
                      {isPoor && <> · <span style={{ color: "#c62828" }}>excluded from clustering</span></>}
                      <br />
                      Occ: {log.occupancy} · Acc: {log.accuracy?.toFixed(0)}m
                    </Tooltip>
                  </CircleMarker>
                );
              })}

              {/* Clusters */}
              {showCluster && filteredClusters.map((c) => {
                const tierColor = DEMAND_COLORS[c.demand_tier] || "#555";
                const typeColor = CLUSTER_COLORS[c.cluster_type] || "#555";
                const radius = Math.max(14, Math.min(48, c.point_count * 2.5));
                const lf     = typeof c.load_factor_pct === "number"
                  ? c.load_factor_pct.toFixed(0) + "%" : "N/A";
                const hl     = hotspotLabel(c.canonical_stop_match, c);
                return (
                  <div key={c.cluster_id}>
                    {/* Outer glow ring — demand tier color */}
                    <CircleMarker
                      center={[c.centroid_lat, c.centroid_lon]}
                      radius={radius + 6}
                      pathOptions={{
                        color: tierColor,
                        fillColor: tierColor,
                        fillOpacity: 0.12,
                        weight: 0,
                      }}
                    />
                    {/* Mid ring — cluster type color with solid stroke */}
                    <CircleMarker
                      center={[c.centroid_lat, c.centroid_lon]}
                      radius={radius}
                      pathOptions={{
                        color: typeColor,
                        fillColor: typeColor,
                        fillOpacity: 0.28,
                        weight: 2.5,
                      }}
                    >
                      <Tooltip
                        permanent={permanentLabelIds.has(c.cluster_id)}
                        direction="top"
                        offset={[0, -radius]}
                      >
                        <strong>{hl.text}</strong><br />
                        <span style={{ fontSize: 11, color: "#666" }}>
                          C-{c.cluster_id} · {(c.cluster_type || "TRUE_STOP").replace("_", " ")} · {hl.detail}
                        </span><br />
                        <span style={{ color: tierColor, fontWeight: 700 }}>{c.demand_tier}</span>
                         · {c.point_count} pts · LF {lf}<br />
                        <span style={{ fontSize: 11, color: "#666" }}>
                          {c.avg_velocity_ms?.toFixed(2)} m/s avg
                        </span>
                      </Tooltip>
                    </CircleMarker>
                    {/* Inner number bubble — handled by ClusterNumber DivIcon */}
                    <ClusterNumber cluster={c} />
                  </div>
                );
              })}

              {/* Verified canonical stops of this direction (registry). One
                  marker per physical stop; reference only — they never move
                  or rename a cluster. */}
              {showStops && stops.map(st => (
                <CircleMarker
                  key={`stop-${st.canonical_stop_id}`}
                  center={[st.latitude, st.longitude]}
                  radius={5}
                  pathOptions={{
                    color: "#4a148c",
                    fillColor: "#9c27b0",
                    fillOpacity: 0.85,
                    weight: 1.5,
                  }}
                >
                  <Tooltip direction="top">
                    <strong>{st.canonical_name}</strong><br />
                    <span style={{ fontSize: 11, color: "#666" }}>Verified stop · {st.canonical_stop_id}</span>
                  </Tooltip>
                </CircleMarker>
              ))}

              {/* Start marker */}
              {!dayMode && filteredLogs.length > 0 && (
                <CircleMarker
                  center={[filteredLogs[0].lat, filteredLogs[0].lon]}
                  radius={11}
                  pathOptions={{
                    color: "#1b5e20",
                    fillColor: "#2e7d32",
                    fillOpacity: 1,
                    weight: 2.5,
                  }}
                >
                  <Tooltip permanent direction="top" offset={[0, -12]}>
                    <strong style={{ color: "#2e7d32" }}>▶ START</strong>
                  </Tooltip>
                </CircleMarker>
              )}

              {/* End marker */}
              {!dayMode && filteredLogs.length > 1 && (
                <CircleMarker
                  center={[filteredLogs[filteredLogs.length - 1].lat, filteredLogs[filteredLogs.length - 1].lon]}
                  radius={11}
                  pathOptions={{
                    color: "#7f0000",
                    fillColor: "#c62828",
                    fillOpacity: 1,
                    weight: 2.5,
                  }}
                >
                  <Tooltip permanent direction="top" offset={[0, -12]}>
                    <strong style={{ color: "#c62828" }}>■ END</strong>
                  </Tooltip>
                </CircleMarker>
              )}
            </MapContainer>
          )}

          {/* ── Legend FAB ──────────────────────────────────────────── */}
          <button
            className="tripmap-legend-fab"
            onClick={() => setShowLegendPanel(p => !p)}
          >
            {showLegendPanel ? "✕ Close" : "📋 Legend"}
          </button>

          {/* ── Collapsible right-side legend panel ─────────────────── */}
          {showLegendPanel && (
            <div className="tripmap-legend-panel">

              {/* Section 1: Clusters */}
              <div className="tlp-section">
                <div className="tlp-title">Clusters</div>
                {Object.entries(CLUSTER_COLORS).map(([type, color]) => (
                  <div key={type} className="tlp-row">
                    <span className="tlp-dot" style={{ background: color }} />
                    <span>{type.replace("_", " ")}</span>
                  </div>
                ))}
              </div>

              {/* Section 2: Demand */}
              <div className="tlp-section">
                <div className="tlp-title">Demand</div>
                {Object.entries(DEMAND_COLORS).map(([tier, color]) => (
                  <div key={tier} className="tlp-row">
                    <span className="tlp-dot" style={{ background: color }} />
                    <span
                      className="tlp-pill"
                      style={{ background: color + "22", color, border: `1px solid ${color}55` }}
                    >
                      {tier}
                    </span>
                  </div>
                ))}
              </div>

              {/* Section 3: GPS Quality */}
              <div className="tlp-section">
                <div className="tlp-title">GPS Quality</div>
                {Object.entries(QUALITY_COLORS).map(([q, color]) => (
                  <div key={q} className="tlp-row">
                    <span className="tlp-dot" style={{ background: color }} />
                    <span>{q}</span>
                  </div>
                ))}
              </div>

              {/* Section 4: Map Elements */}
              <div className="tlp-section">
                <div className="tlp-title">Map Elements</div>
                <div className="tlp-row">
                  <span className="tlp-dot" style={{ background: "#2e7d32" }} />
                  <span>Start</span>
                </div>
                <div className="tlp-row">
                  <span className="tlp-dot" style={{ background: "#c62828" }} />
                  <span>End</span>
                </div>
                <div className="tlp-row">
                  <span className="tlp-dot" style={{ background: "#9c27b0" }} />
                  <button className="tlp-mini-toggle" onClick={() => setShowStops(v => !v)}>
                    Verified stops ({stops.length}){" "}
                    <span style={{ color: showStops ? "#30d158" : "#888", fontWeight: 700 }}>
                      {showStops ? "ON" : "OFF"}
                    </span>
                  </button>
                </div>
                <div className="tlp-row">
                  <span style={{ width: 20, height: 3, background: "#42a5f5", display: "inline-block", borderRadius: 2, flexShrink: 0 }} />
                  <span style={{ marginLeft: 2 }}>Corridor</span>
                </div>
                <div className="tlp-row">
                  <span style={{ width: 20, height: 0, borderTop: "2px dashed #ff6f00", display: "inline-block", verticalAlign: "middle", flexShrink: 0 }} />
                  <span style={{ marginLeft: 2 }}>{dayMode ? "Trip paths" : "Trip Path"}</span>
                </div>
                <div className="tlp-row">
                  <span style={{ width: 20, height: 7, borderRadius: 3, background: "linear-gradient(to right,#1a237e,#1976d2,#00acc1,#ffd54f,#fb8c00,#c62828)", display: "inline-block", flexShrink: 0 }} />
                  <span style={{ marginLeft: 2 }}>Heatmap</span>
                </div>
              </div>

              {/* Section 5: GPS Log Breakdown */}
              {stats && (
                <div className="tlp-section">
                  <div className="tlp-title">GPS Logs</div>
                  <div className="tlp-stat-row">
                    <span style={{ color: "#2e7d32" }}>{stats.good}</span>
                    <span>GOOD</span>
                  </div>
                  <div className="tlp-stat-row">
                    <span style={{ color: "#f9a825" }}>{stats.acc}</span>
                    <span>ACCEPTABLE</span>
                  </div>
                  <div className="tlp-stat-row">
                    <span style={{ color: "#c62828" }}>{stats.poor}</span>
                    <span>POOR</span>
                  </div>
                  <div className="tlp-stat-row">
                    <span style={{ color: "#7b1fa2" }}>{stats.outOfCorridor}</span>
                    <span>Off-Corridor</span>
                  </div>
                </div>
              )}

              {/* Section 6: Cluster Breakdown */}
              {stats && (
                <div className="tlp-section">
                  <div className="tlp-title">Cluster Breakdown</div>
                  <div className="tlp-stat-row">
                    <span style={{ color: "#1565c0" }}>{stats.trueStops}</span>
                    <span>True Stops</span>
                  </div>
                  <div className="tlp-stat-row">
                    <span style={{ color: "#ef6c00" }}>{stats.queues}</span>
                    <span>Queues</span>
                  </div>
                  <div className="tlp-stat-row">
                    <span style={{ color: "#c62828" }}>{stats.moving}</span>
                    <span>Moving</span>
                  </div>
                </div>
              )}

              {/* Section 7: Heat Intensity */}
              {showHeat && (
                <div className="tlp-section">
                  <div className="tlp-title">Heat Intensity</div>
                  <div className="tlp-row" style={{ gap: 8 }}>
                    <input
                      type="range" min="0.4" max="2" step="0.1"
                      value={intensity}
                      onChange={(e) => setIntensity(parseFloat(e.target.value))}
                      className="tlp-slider"
                    />
                    <span className="tlp-slider-val">{intensity.toFixed(1)}×</span>
                  </div>
                  <div className="tlp-heat-bar" />
                  <div className="tlp-heat-labels">
                    <span>Low</span><span>High</span>
                  </div>
                </div>
              )}

              {/* Section 8: Quality Filter */}
              <div className="tlp-section">
                <div className="tlp-title">Quality Filter</div>
                <div style={{ display: "flex", gap: 6 }}>
                  {[["all", "All"], ["good", "GOOD+ACC"]].map(([val, lbl]) => (
                    <button
                      key={val}
                      className={`tlp-chip ${qualFilter === val ? "active" : ""}`}
                      onClick={() => setQualFilter(val)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

            </div>
          )}
        </div>

      </div>
    </div>
  );
}
