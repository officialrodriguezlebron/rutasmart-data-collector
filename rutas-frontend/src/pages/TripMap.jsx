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
 *  - 70 field-verified ground-truth stops (toggleable via Legend panel)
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
import { getRawLogs, runAllAnalytics } from "../services/api";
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

// ── 70 Field-Verified Ground Truth Stops ──────────────────────────────────
const GROUND_TRUTH = [
  [14.7187, 120.957, "MacArthur Hwy / Woodlands Drive, Valenzuela"],
  [14.7183, 120.957, "MacArthur / Del Pilar, Malanday"],
  [14.718,  120.957, "Malanday Terminal"],
  [14.7173, 120.957, "Mercury Drug, Malanday"],
  [14.7155, 120.958, "Marisyl School"],
  [14.7122, 120.959, "MacArthur Hwy, Dalandanan"],
  [14.7093, 120.96,  "MacArthur / Santiago Road"],
  [14.7085, 120.96,  "Ign Pharmacy"],
  [14.7041, 120.961, "Dalandanan Fire Sub-Station"],
  [14.7036, 120.962, "Dalandanan Health Centre"],
  [14.7022, 120.962, "Santos Encarnacion Elem"],
  [14.7013, 120.962, "Iglesia ni Cristo"],
  [14.6988, 120.963, "Galdrine Industrial Corp"],
  [14.697,  120.964, "MacArthur / San Miguel"],
  [14.6956, 120.964, "Parish Church San Isidro"],
  [14.6929, 120.964, "Jollibee Malinta"],
  [14.6925, 120.965, "Malinta Elementary School"],
  [14.6928, 120.966, "MacArthur / Maysan Road"],
  [14.6928, 120.969, "Flying V Gas"],
  [14.6922, 120.971, "South Supermarket"],
  [14.6911, 120.973, "Bureau of Telecom Training Institute"],
  [14.6899, 120.974, "Karuhatan Public Market"],
  [14.6886, 120.975, "Macro LPG"],
  [14.6877, 120.975, "MacArthur / San Francisco"],
  [14.6862, 120.976, "SM Center Valenzuela"],
  [14.6852, 120.977, "MacArthur / Cayetano"],
  [14.6837, 120.978, "Novo Dep. Store"],
  [14.6815, 120.979, "Bread of Life"],
  [14.6779, 120.98,  "OLFU / Fatima University"],
  [14.6749, 120.981, "Bearsea Auto Supply"],
  [14.6732, 120.982, "Calalang General Hospital"],
  [14.67,   120.982, "CDC Manufacturing"],
  [14.6677, 120.982, "MacArthur / Del Monte"],
  [14.665,  120.984, "Malabon / Victoneta Ave"],
  [14.663,  120.984, "Potrero Heights Elem School"],
  [14.6617, 120.984, "MacArthur / Lanzones"],
  [14.6601, 120.984, "Floresco North Mortuary"],
  [14.6576, 120.984, "Bonifacio Market"],
  [14.6571, 120.984, "Araneta Square Mall"],
  [14.6564, 120.984, "Monumento"],
  [14.6556, 120.984, "Ever Gotesco Grand Central"],
  [14.6538, 120.984, "McDonalds Rizal Ave"],
  [14.632,  120.981, "Rizal Ave / Jose Abad Santos"],
  [14.6304, 120.98,  "Jose Abad Santos / Morong"],
  [14.629,  120.979, "Jose Abad Santos / Corregidor"],
  [14.6275, 120.979, "Jose Abad Santos Ave"],
  [14.6257, 120.979, "Jose Abad Santos / T. Bugallon"],
  [14.6256, 120.98,  "T. Bugallon Street"],
  [14.6243, 120.981, "T. Bugallon / Cavite"],
  [14.623,  120.982, "T. Mapua / New Antipolo"],
  [14.6219, 120.982, "T. Mapua / Laguna"],
  [14.6206, 120.982, "Tomas Mapua / Batangas"],
  [14.6147, 120.985, "Felix Huertas Manila"],
  [14.613,  120.984, "Quiricada / Felix Huertas"],
  [14.6115, 120.984, "Felix Huertas 2"],
  [14.6092, 120.984, "Felix Huertas 3"],
  [14.6076, 120.984, "Sulu Manila"],
  [14.6073, 120.986, "Quezon Blvd / P. Paredes"],
  [14.6048, 120.985, "España Blvd / Quezon Blvd"],
  [14.6031, 120.985, "Claro M. Recto Ave / Quezon Blvd"],
  [14.6037, 120.983, "Recto LRT"],
];

// ── Corridor polyline ─────────────────────────────────────────────────────
import { CORRIDOR, RETURN_CORRIDOR } from "../data/corridor";

// Pick corridor from trip_id.
// New format: "2026-05-28_JEEP-006_RECTO-MALANDAY_xxxx" → contains "RECTO-MALANDAY"
// Old format: "ALANDAY_xxxx" → shorthand for Recto→Malanday (going to Malanday)
// Everything else → forward corridor MALANDAY-RECTO
function getCorridorForTrip(tripId) {
  if (!tripId) return CORRIDOR;
  if (tripId.includes("RECTO-MALANDAY")) return RETURN_CORRIDOR;  // new format
  if (tripId.startsWith("ALANDAY"))      return RETURN_CORRIDOR;  // old format
  return CORRIDOR;
}

// snapToRoad accepts corridor so it works for both directions
function snapToRoad(lat, lon, corridorRoute) {
  let bLat = lat, bLon = lon, bDist = Infinity;
  for (let i = 0; i < corridorRoute.length - 1; i++) {
    const [ax, ay] = corridorRoute[i];
    const [bx, by] = corridorRoute[i + 1];
    const dx = bx - ax, dy = by - ay;
    const t = (dx === 0 && dy === 0) ? 0
      : Math.max(0, Math.min(1,
          ((lat - ax) * dx + (lon - ay) * dy) / (dx * dx + dy * dy)));
    const sLat = ax + t * dx, sLon = ay + t * dy;
    const dLat = lat - sLat, dLon = lon - sLon;
    const d = Math.sqrt(dLat * dLat + dLon * dLon);
    if (d < bDist) { bDist = d; bLat = sLat; bLon = sLon; }
  }
  return { lat: bLat, lon: bLon };
}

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
export default function TripMap({ tripId, onClose }) {
  // Every log of the trip (quality=all), fetched once per trip. The quality
  // filter is applied in the browser below.
  const [allLogs,     setAllLogs]     = useState([]);
  const [overallLF,   setOverallLF]   = useState(null);
  const [clusterErr,  setClusterErr]  = useState(null);
  const [clusters,    setClusters]    = useState([]);
  const [loading,     setLoading]     = useState(true);
  const [error,       setError]       = useState(null);

  // Layer toggles
  const [showHeat,    setShowHeat]    = useState(true);
  const [showDots,    setShowDots]    = useState(false);
  const [showCluster, setShowCluster] = useState(true);
  const [showGT,      setShowGT]      = useState(false);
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
    if (!tripId) return;
    const { signal, isCurrent } = gate.begin();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true); setError(null); setClusterErr(null);

    const analyticsPromise = runAllAnalytics(tripId, 50, 5, { signal }).catch(e => {
      if (isCurrent() && !isAbortError(e)) {
        setClusterErr(
          e.response?.data?.detail ||
          "Cluster analysis failed — the trip may have too few logs."
        );
      }
      return null;
    });

    Promise.all([getRawLogs(tripId, "all", { signal }), analyticsPromise])
      .then(([logsRes, analyticsRes]) => {
        if (!isCurrent()) return;
        setAllLogs(logsRes.data || []);
        setClusters(analyticsRes?.data?.dbscan?.clusters || []);
        // overallLF: the trip-level load factor the backend already computes —
        // mean of occupancy / official_capacity across every GPS log. Read
        // straight from the run-all payload; nothing is recomputed here.
        setOverallLF(analyticsRes?.data?.load_factor?.overall?.avg_lf ?? null);
      })
      .catch(e => {
        if (isCurrent() && !isAbortError(e)) setError(e.response?.data?.detail || "Failed to load map data.");
      })
      .finally(() => { if (isCurrent()) setLoading(false); });
  }, [tripId, gate]);

  /** The logs for the selected quality: same set and order the endpoint
   *  returned for ?quality=good|poor (utils/logQuality.js). */
  const logs = useMemo(() => filterLogsByQuality(allLogs, qualFilter), [allLogs, qualFilter]);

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

    let distM = 0;
    for (let i = 1; i < raw.length; i++) {
      distM += haversineMeters(
        [raw[i - 1].lat, raw[i - 1].lon],
        [raw[i].lat, raw[i].lon]
      );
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
  }, [logs, clusters, overallLF, loading, error, allLogs.length]);

  // ── Derived: filtered logs for rendering ───────────────────────────────
  const filteredLogs = useMemo(() => logs.map(l => {
    const s = snapToRoad(l.lat, l.lon, getCorridorForTrip(tripId));
    return { ...l, lat: s.lat, lon: s.lon };
  }), [logs]);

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
    if (filteredLogs.length > 0) ends.push(filteredLogs[0]);
    if (filteredLogs.length > 1) ends.push(filteredLogs[filteredLogs.length - 1]);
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
  }, [clusters, filteredLogs, mapZoom]);

  // ── Derived: filtered clusters by demand tier ──────────────────────────
  const filteredClusters = useMemo(() => {
    const base = tierFilter === "all"
      ? clusters
      : clusters.filter(c => c.demand_tier === tierFilter);
    return base.map(c => {
      const s = snapToRoad(c.centroid_lat, c.centroid_lon, getCorridorForTrip(tripId));
      return { ...c, centroid_lat: s.lat, centroid_lon: s.lon };
    });
  }, [clusters, tierFilter]);

  if (!tripId) return null;

  return (
    <div className="tripmap-overlay">
      <div className="tripmap-container dark">

        {/* ── Header ─────────────────────────────────────────────────── */}
        <div className="tripmap-header">
          <div>
            <h2 className="tripmap-title">Trip Map · Inspection</h2>
            <p className="tripmap-subtitle">
              {tripId}
              <span style={{
                marginLeft: 10, fontSize: 11, padding: "2px 8px", borderRadius: 99,
                background: tripId?.includes("RECTO-MALANDAY")
                  ? "rgba(255,214,10,.15)" : "rgba(66,165,245,.15)",
                color: tripId?.includes("RECTO-MALANDAY") ? "#ffd60a" : "#42a5f5",
                fontWeight: 700, verticalAlign: "middle",
              }}>
                {(tripId?.includes("RECTO-MALANDAY") || tripId?.startsWith("ALANDAY")) ? "Return corridor" : "Forward corridor"}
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
                corridorRoute={showRoute ? getCorridorForTrip(tripId) : null}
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
                  positions={getCorridorForTrip(tripId)}
                  pathOptions={{
                    color: "#0d47a1",
                    weight: 12,
                    opacity: 0.10,
                  }}
                />
                <Polyline
                  positions={getCorridorForTrip(tripId)}
                  pathOptions={{
                    color: "#42a5f5",
                    weight: 4,
                    opacity: 0.90,
                  }}
                />
              </>)}

              {/* Trip path — dashed orange line */}
              {showTrace && filteredLogs.length > 1 && (
                <Polyline
                  positions={filteredLogs.map(l => [l.lat, l.lon])}
                  pathOptions={{
                    color: "#ff6f00",
                    weight: 3,
                    opacity: 0.90,
                    dashArray: "6,8",
                  }}
                />
              )}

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
                        <strong>C-{c.cluster_id} · {c.cluster_type.replace("_", " ")}</strong><br />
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

              {/* Ground truth stops */}
              {showGT && GROUND_TRUTH.map(([lat, lon, name], i) => (
                <CircleMarker
                  key={`gt-${i}`}
                  center={[lat, lon]}
                  radius={6}
                  pathOptions={{
                    color: "#4a148c",
                    fillColor: "#9c27b0",
                    fillOpacity: 0.85,
                    weight: 1.5,
                  }}
                >
                  <Tooltip direction="top">
                    <strong>GT-{i + 1}</strong> {name}
                  </Tooltip>
                </CircleMarker>
              ))}

              {/* Start marker */}
              {filteredLogs.length > 0 && (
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
              {filteredLogs.length > 1 && (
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
                  <button className="tlp-mini-toggle" onClick={() => setShowGT(v => !v)}>
                    GT Stops{" "}
                    <span style={{ color: showGT ? "#30d158" : "#888", fontWeight: 700 }}>
                      {showGT ? "ON" : "OFF"}
                    </span>
                  </button>
                </div>
                <div className="tlp-row">
                  <span style={{ width: 20, height: 3, background: "#42a5f5", display: "inline-block", borderRadius: 2, flexShrink: 0 }} />
                  <span style={{ marginLeft: 2 }}>Corridor</span>
                </div>
                <div className="tlp-row">
                  <span style={{ width: 20, height: 0, borderTop: "2px dashed #ff6f00", display: "inline-block", verticalAlign: "middle", flexShrink: 0 }} />
                  <span style={{ marginLeft: 2 }}>Trip Path</span>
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
