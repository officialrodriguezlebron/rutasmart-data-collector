/**
 * TripMap — RutaSmart trip and whole-day map (night mode only).
 *
 * Visual hierarchy (what the map must say in two seconds: where the jeep
 * went, where demand concentrated, which places matter):
 *
 *   PRIMARY    the route-constrained trip path · demand-intensity heat · named
 *              hotspots and verified stops · the selected hotspot
 *   SECONDARY  START / END, direction, trip boundaries (one path per trip)
 *   OFF        route line (backend display route), raw GPS readings, bounds —
 *              one click away in the toolbar / legend panel
 *
 * Two geometries, never mixed (app/analytics/route_display.py):
 *  - ANALYTICAL: the recorded GPS readings and DBSCAN centroids. Shown as
 *    recorded in the GPS detail layer and in every popup; never changed.
 *  - DISPLAY: the trip path drawn as the direction's route between the
 *    positions the readings project to (continuity-aware: no jumps between
 *    parts of the route, no reversing, spikes skipped, gaps and off-route
 *    stretches left as breaks), and hotspot / stop markers drawn on the
 *    route when within 50 / 100 m of it. Display only.
 *
 * Data rules (unchanged by this view):
 *  - Hotspot names come from the backend matcher via hotspotLabel(), the
 *    formatter shared with Demand Hotspots, Stop Zones and the Analytics
 *    Engine. Verified stops come from the same registry
 *    (GET /analytics/canonical-stops), for the trip's direction only.
 *  - Heat = demand intensity from trip-aware route segments: each trip's mean
 *    occupancy once per 50 m of route, averaged over trips, drawn on the
 *    route (utils/mapPresentation.js). Not GPS reading density.
 *  - Whole-day mode (tripIds + merged clusters): one direction, one path per
 *    trip, the clusters of the merged By Day run.
 *
 * Performance: one polyline per trip, one canvas heat layer, canvas-rendered
 * circle markers, and raw GPS readings only on request (sampled to at most
 * GPS_DETAIL_LIMIT), so tens of thousands of readings never become markers.
 */

import { useEffect, useMemo, useState } from "react";
import {
  MapContainer, TileLayer, CircleMarker, Polyline, Rectangle, Tooltip, Popup, Pane,
  useMap, useMapEvents, ZoomControl, ScaleControl,
} from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../config/basemap";
import { getCanonicalStops, getRawLogs, getRouteDisplay, runAllAnalytics } from "../services/api";
import { hotspotLabel } from "../utils/adminFormatters";
import { DIRECTION_OPTIONS, RM, directionForTrip, stopsForDirection, tracksByTrip } from "../utils/tripMapData";
import {
  LEGEND_SWATCH, ROUTE_HEAT_OPTIONS, STOP_STYLE, hotspotOutline, labelBudget, markerKind,
  markerPosition, samplePoints, segmentHeat,
} from "../utils/mapPresentation";
import { filterLogsByQuality } from "../utils/logQuality";
import { createLatestGate, isAbortError } from "../utils/latestRequest";
import HeatLayer from "../components/map/HeatLayer";
import MapLegend from "../components/map/MapLegend";
import { CORRIDOR, RETURN_CORRIDOR } from "../data/corridor";
import { useRouteLine } from "../components/map/useRouteLine";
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
const GPS_DETAIL_LIMIT = 2000;          // raw readings drawn at most, on request
const PATH_COLOR = "#fb923c";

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

const corridorFor = (direction) => (direction === RM ? RETURN_CORRIDOR : CORRIDOR);

/** Passenger-observations in a cluster: the ranking used for which names
 *  are shown first (same metric as the heat, aggregated). */
const clusterDemand = (c) => (Number(c.avg_occupancy) || 0) * (Number(c.point_count) || 0);

// ── Label decluttering ────────────────────────────────────────────────────
// Web Mercator pixel position at a given zoom (Leaflet CRS.EPSG3857 uses a
// 256 * 2^zoom world). Only the distance *between* labels matters, and that
// depends on zoom alone, so this stays a pure function.
function projectPx(lat, lon, zoom) {
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const s = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale;
  return { x, y };
}

// Reports the live zoom level so label collisions can be recomputed, and
// clears the selection on a click on empty map. State is set from Leaflet
// event callbacks, never from an effect.
function MapEvents({ onZoom, onBackgroundClick }) {
  const map = useMapEvents({
    zoomend: () => onZoom(map.getZoom()),
    moveend: () => onZoom(map.getZoom()),
    click:   () => onBackgroundClick(),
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

// ── Auto-fit to the actual trip geometry (the corridor only as a fallback) ─
function FitToData({ logs, fallback, fitTrigger }) {
  const map = useMap();
  useEffect(() => {
    const pts = [];
    for (const log of logs || []) {
      if (typeof log.lat === "number" && typeof log.lon === "number") pts.push([log.lat, log.lon]);
    }
    if (pts.length === 0 && fallback?.length) pts.push(...fallback);
    if (pts.length === 0) return;
    const bounds = L.latLngBounds(pts);
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [48, 48], maxZoom: 16, animate: true });
  }, [map, logs, fallback, fitTrigger]);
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
  // The route line: the backend's display route, the same geometry the trip
  // paths are cut from and the markers sit on (and the Demand Hotspots map
  // draws). The analytical corridor is only a fallback for fitting the view.
  const routeLine = useRouteLine(direction);
  const corridorPath = routeLine || corridorFor(direction);
  // Every log of the trip (quality=all), fetched once per trip. The quality
  // filter is applied in the browser below.
  const [logsByTrip,  setLogsByTrip]  = useState({});
  const [tripLF,      setTripLF]      = useState(null);
  const [clusterErr,  setClusterErr]  = useState(null);
  const [tripClusters, setTripClusters] = useState([]);
  const [stops,       setStops]       = useState([]);
  const [routeDisplay, setRouteDisplay] = useState(null);   // display geometry + demand segments
  const [routeErr,    setRouteErr]    = useState(null);
  const [loading,     setLoading]     = useState(true);
  const [error,       setError]       = useState(null);

  // Layer toggles — calm by default: path, heat, hotspots, verified stops.
  const [showHeat,    setShowHeat]    = useState(true);
  const [showTrace,   setShowTrace]   = useState(true);
  const [showCluster, setShowCluster] = useState(true);
  const [showStops,   setShowStops]   = useState(true);
  const [showRoute,   setShowRoute]   = useState(false);   // corridor reference
  const [showDots,    setShowDots]    = useState(false);   // raw GPS readings
  const [showBBox,    setShowBBox]    = useState(false);

  // Filters
  const [qualFilter,  setQualFilter]  = useState("all");
  const [tierFilter,  setTierFilter]  = useState("all");
  const [intensity,   setIntensity]   = useState(1.0);

  // View
  const [fitTrigger,      setFitTrigger]      = useState(0);
  const [showLegendPanel, setShowLegendPanel] = useState(false);
  const [mapZoom,         setMapZoom]         = useState(13);
  const [selectedId,      setSelectedId]      = useState(null);

  // ── Load data ──────────────────────────────────────────────────────────
  // Depends on the trip set only: the quality filter is applied in the
  // browser, so toggling it never re-runs DBSCAN or re-downloads logs.
  const [gate] = useState(createLatestGate);
  useEffect(() => () => gate.cancel(), [gate]);

  useEffect(() => {
    if (!idsKey) return;
    const { signal, isCurrent } = gate.begin();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true); setError(null); setClusterErr(null); setSelectedId(null); setRouteErr(null);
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
    // Display geometry and demand segments. On failure no trip line is drawn
    // (never the raw GPS joined point to point); GPS detail still shows the
    // recorded readings.
    const displayPromise = getRouteDisplay(list.join(","), { signal }).catch(e => {
      if (isCurrent() && !isAbortError(e)) setRouteErr("Route-constrained path unavailable — no trip line is drawn. Turn on GPS detail to see the recorded readings.");
      return null;
    });

    Promise.all([logsPromise, analyticsPromise, displayPromise])
      .then(([pairs, analyticsRes, displayRes]) => {
        if (!isCurrent()) return;
        setLogsByTrip(Object.fromEntries(pairs));
        setRouteDisplay(displayRes?.data || null);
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

  // ── Trip-level stats, from the logs on screen ──────────────────────────
  const stats = useMemo(() => {
    if (!allLogs.length && (loading || error)) return null;
    const raw = logs;
    const clusterList = clusters;
    let good = 0, acc = 0, poor = 0, maxOcc = 0, outOfCorridor = 0;
    const [[minLat, minLon], [maxLat, maxLon]] = CORRIDOR_BOUNDS;
    for (const l of raw) {
      if (l.quality === "GOOD") good++;
      else if (l.quality === "ACCEPTABLE") acc++;
      else if (l.quality === "POOR") poor++;
      if ((l.occupancy ?? 0) > maxOcc) maxOcc = l.occupancy ?? 0;
      if (l.lat < minLat || l.lat > maxLat || l.lon < minLon || l.lon > maxLon) outOfCorridor++;
    }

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
    // avgStopOcc: unweighted mean of the per-cluster load factor across the
    // detected stop clusters. It covers dwell points only, so it is NOT the
    // trip's load factor and must not be labelled as one.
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

  // ── Derived layers (memoised: no rebuild on popup / zoom / selection) ──
  // The recorded positions, as recorded. Never snapped to the corridor.
  const filteredLogs = logs;
  // DISPLAY path: route pieces per trip from the backend (route_display.py).
  const displayPieces = useMemo(
    () => (routeDisplay?.trips || []).flatMap(t => (t.pieces || []).map((piece, i) => ({ key: `${t.trip_id}-${i}`, piece }))),
    [routeDisplay]);
  const fitPoints = useMemo(() => (displayPieces.length
    ? displayPieces.flatMap(p => p.piece.map(([lat, lon]) => ({ lat, lon })))
    : filteredLogs), [displayPieces, filteredLogs]);
  // Demand heat from trip-aware route segments, grouped at the current zoom.
  const heat = useMemo(() => segmentHeat(routeDisplay?.segments, mapZoom), [routeDisplay, mapZoom]);
  const detailPoints = useMemo(
    () => (showDots ? samplePoints(filteredLogs, GPS_DETAIL_LIMIT) : []), [showDots, filteredLogs]);

  // Labelled clusters, filtered by tier. The DBSCAN centroid is the hotspot's
  // coordinate: drawn exactly as returned, never moved to a stop.
  const labelled = useMemo(() => clusters
    .filter(c => tierFilter === "all" || c.demand_tier === tierFilter)
    .map(c => {
      const hl = hotspotLabel(c.canonical_stop_match, c);
      return { c, hl, pos: markerPosition(c, "centroid_lat", "centroid_lon"), ...markerKind(hl) };
    }), [clusters, tierFilter]);

  // ── Which names are shown permanently ──────────────────────────────────
  // A zoom-dependent budget of the strongest hotspots (by passenger-
  // observations), placed greedily without overlap; START / END reserved
  // first. Verified-stop names join only at street zoom (>= 16). Every other
  // name is one hover away.
  const { permanentClusterIds, permanentStopIds } = useMemo(() => {
    const CL_W = 150, CL_H = 22, ST_W = 140, ST_H = 20, GAP = 4;
    const PIN_W = 78, PIN_H = 26, PIN_R = 11;
    const placed = [];
    const fits = (box) => !placed.some(q => box.x1 < q.x2 && box.x2 > q.x1 && box.y1 < q.y2 && box.y2 > q.y1);
    const ends = [];
    if (!dayMode && filteredLogs.length > 0) ends.push(filteredLogs[0]);
    if (!dayMode && filteredLogs.length > 1) ends.push(filteredLogs[filteredLogs.length - 1]);
    for (const e of ends) {
      const p = projectPx(e.lat, e.lon, mapZoom);
      placed.push({ x1: p.x - PIN_W / 2 - GAP, x2: p.x + PIN_W / 2 + GAP,
                    y1: p.y - PIN_R - PIN_H - 12 - GAP, y2: p.y - PIN_R - 12 + GAP });
    }
    const keepC = new Set();
    const budget = labelBudget(mapZoom);
    const ordered = labelled.slice().sort((a, b) => clusterDemand(b.c) - clusterDemand(a.c));
    for (const { c, pos } of ordered) {
      if (keepC.size >= budget) break;
      const p = projectPx(pos[0], pos[1], mapZoom);
      const box = { x1: p.x - CL_W / 2 - GAP, x2: p.x + CL_W / 2 + GAP, y1: p.y - 14 - CL_H - GAP, y2: p.y - 14 + GAP };
      if (fits(box)) { placed.push(box); keepC.add(c.cluster_id); }
    }
    const keepS = new Set();
    if (mapZoom >= 16) {
      for (const s of stops) {
        const sp = markerPosition(s, "latitude", "longitude");
        const p = projectPx(sp[0], sp[1], mapZoom);
        const box = { x1: p.x + 6, x2: p.x + 6 + ST_W, y1: p.y - ST_H / 2, y2: p.y + ST_H / 2 };
        if (fits(box)) { placed.push(box); keepS.add(s.canonical_stop_id); }
      }
    }
    return { permanentClusterIds: keepC, permanentStopIds: keepS };
  }, [labelled, stops, filteredLogs, mapZoom, dayMode]);

  if (!idsKey) return null;
  const dirText = DIRECTION_OPTIONS.find(o => o.value === direction)?.label || direction;
  const anySelected = selectedId != null;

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
          <div className="tripmap-toggles" role="group" aria-label="Map layers">
            {[
              { key: "trace",   label: dayMode ? "Trip paths" : "Trip path", state: showTrace, setter: setShowTrace,
                hint: "Route-constrained path: the readings projected onto the route (display only). Raw readings: GPS detail" },
              { key: "heat",    label: "Demand heat", state: showHeat,    setter: setShowHeat,
                hint: "Passengers on board along the route, each trip counted once per 50 m" },
              { key: "cluster", label: "Hotspots",    state: showCluster, setter: setShowCluster,
                hint: "Detected demand hotspots (DBSCAN centroids)" },
              { key: "stops",   label: "Verified stops", state: showStops, setter: setShowStops,
                hint: "Canonical stop registry, this direction" },
              { key: "route",   label: "Route line",  state: showRoute,   setter: setShowRoute,
                hint: "The direction's route geometry (same line as the Demand Hotspots map; not the recorded path)" },
              { key: "dots",    label: "GPS detail",  state: showDots,    setter: setShowDots,
                hint: `Raw GPS readings as recorded (diagnostic; at most ${GPS_DETAIL_LIMIT.toLocaleString()}, evenly sampled)` },
            ].map(({ key, label, state, setter, hint }) => (
              <button
                key={key}
                className={`tripmap-toggle ${state ? "active" : ""}`}
                onClick={() => setter(!state)}
                aria-pressed={state}
                title={hint}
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
                  aria-label="Heat intensity"
                />
                <span className="rs-intensity-value">{intensity.toFixed(1)}×</span>
              </div>
            )}
          </div>
        ) : null}

        {clusterErr && (
          <div className="rs-banner rs-banner-warn">⚠️ {clusterErr}</div>
        )}
        {routeErr && (
          <div className="rs-banner rs-banner-warn">⚠️ {routeErr}</div>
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
            <>
            <MapContainer
              center={CORRIDOR_CENTER}
              zoom={13}
              zoomControl={false}
              preferCanvas
              style={{ width: "100%", height: "100%" }}
            >
              <TileLayer
                attribution={TILE_ATTRIBUTION}
                url={TILE_URL}
                maxZoom={TILE_MAX_ZOOM}
              />
              <MapEvents onZoom={setMapZoom} onBackgroundClick={() => setSelectedId(null)} />
              <ZoomControl position="bottomright" />
              <ScaleControl position="bottomleft" imperial={false} />

              <FitToData logs={fitPoints} fallback={corridorPath} fitTrigger={fitTrigger} />

              {/* Corridor bbox (legend panel) */}
              {showBBox && (
                <Rectangle
                  bounds={CORRIDOR_BOUNDS}
                  pathOptions={{ color: "#7b1fa2", weight: 2, fillOpacity: 0.03, fillColor: "#7b1fa2", dashArray: "10,8" }}
                />
              )}

              {/* Route reference line — off by default, thin and faint so it
                  never competes with the trip path. Only the backend route. */}
              {showRoute && routeLine && (
                <Polyline positions={routeLine}
                  pathOptions={{ color: "#42a5f5", weight: 2, opacity: 0.45, dashArray: "2,6" }} />
              )}

              {/* Trip path, in a pane BELOW the heat (paths 380 < heat 390 <
                  markers 400). DISPLAY geometry: the route between the
                  positions the readings project to, one line per run, never
                  joined across trips or across GPS gaps. Raw GPS is never
                  drawn as a line (GPS detail shows the readings as dots). */}
              <Pane name="rs-paths" style={{ zIndex: 380 }}>
              {showTrace && displayPieces.map(({ key, piece }) => piece.length > 1 && (
                <Polyline
                  key={`trace-${key}`}
                  positions={piece}
                  interactive={false}
                  pathOptions={{
                    color: PATH_COLOR,
                    weight: dayMode ? 2.5 : 3.5,
                    opacity: anySelected ? 0.3 : (dayMode ? 0.55 : 0.8),
                    lineJoin: "round",
                  }}
                />
              ))}
              </Pane>

              {/* Demand intensity */}
              <HeatLayer points={heat.points} options={ROUTE_HEAT_OPTIONS}
                         intensity={intensity} visible={showHeat} />

              {/* Raw GPS readings — on request only, evenly sampled, canvas. */}
              {detailPoints.map((log, i) => {
                const isPoor = log.quality === "POOR";
                return (
                  <CircleMarker
                    key={i}
                    center={[log.lat, log.lon]}
                    radius={3}
                    pathOptions={{
                      color: QUALITY_COLORS[log.quality] || "#888",
                      fillColor: QUALITY_COLORS[log.quality] || "#888",
                      fillOpacity: isPoor ? 0.5 : 0.8,
                      weight: 0,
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

              {/* Verified canonical stops of this direction (registry): small
                  white-ringed violet dots, one per physical stop. Reference
                  only — they never move or rename a hotspot. */}
              {showStops && stops.map(st => (
                <CircleMarker
                  key={`stop-${st.canonical_stop_id}`}
                  center={markerPosition(st, "latitude", "longitude")}
                  radius={4.5}
                  pathOptions={{ ...STOP_STYLE, fillOpacity: anySelected ? 0.45 : 1, opacity: anySelected ? 0.45 : 1 }}
                >
                  <Tooltip
                    key={permanentStopIds.has(st.canonical_stop_id) ? "p" : "h"}
                    permanent={permanentStopIds.has(st.canonical_stop_id)}
                    direction="right" offset={[6, 0]}
                    className="rs-stop-label"
                  >
                    <strong>{st.canonical_name}</strong>
                    {!permanentStopIds.has(st.canonical_stop_id) && (
                      <><br /><span style={{ fontSize: 11, color: "#666" }}>
                        Verified stop · {st.canonical_stop_id}
                        {st.display_latitude != null && st.route_offset_m > 5 && ` · drawn on the route, ${Math.round(st.route_offset_m)} m from the stop`}
                      </span></>
                    )}
                  </Tooltip>
                </CircleMarker>
              ))}

              {/* Hotspots: one circle each on the DBSCAN centroid, fill = demand
                  tier, solid outline when a verified stop names it, dashed for
                  road / generic hotspots so they never read as stops. */}
              {showCluster && labelled.map(({ c, hl, pos, kind, type }) => {
                const tierColor = DEMAND_COLORS[c.demand_tier] || "#555";
                const outline = hotspotOutline(kind);
                const selected = selectedId === c.cluster_id;
                const dim = anySelected && !selected;
                const radius = Math.max(7, Math.min(16, 5 + Math.sqrt(c.point_count || 0)));
                const lf = typeof c.load_factor_pct === "number" ? c.load_factor_pct.toFixed(0) + "%" : "N/A";
                const permanent = permanentClusterIds.has(c.cluster_id) && !selected;
                return (
                  <CircleMarker
                    key={`hs-${c.cluster_id}`}
                    center={pos}
                    radius={selected ? radius + 3 : radius}
                    pathOptions={{
                      color: selected ? "#ffffff" : "#e5e7eb",
                      weight: selected ? 3 : outline.weight,
                      dashArray: selected ? null : outline.dashArray,
                      fillColor: tierColor,
                      fillOpacity: dim ? 0.18 : 0.72,
                      opacity: dim ? 0.35 : 0.95,
                    }}
                    eventHandlers={{
                      click: (e) => { L.DomEvent.stopPropagation(e); setSelectedId(c.cluster_id); },
                      popupclose: () => setSelectedId(id => (id === c.cluster_id ? null : id)),
                    }}
                  >
                    <Tooltip
                      key={permanent ? "p" : "h"}
                      permanent={permanent}
                      direction="top"
                      offset={[0, -radius]}
                      className="rs-hotspot-label"
                    >
                      {permanent ? hl.text : (
                        <>
                          <strong>{hl.text}</strong><br />
                          <span style={{ fontSize: 11, color: "#666" }}>{type} · {c.demand_tier} demand</span>
                        </>
                      )}
                    </Tooltip>
                    <Popup className="rs-hotspot-popup" maxWidth={280}>
                      <div className="rs-pop-name">{hl.text}</div>
                      <div className="rs-pop-type">{type} · {hl.detail}</div>
                      <div className="rs-pop-demand">
                        <span className="rs-pop-tier" style={{ background: tierColor }}>{c.demand_tier} demand</span>
                        peak {c.max_occupancy ?? "—"} · mean {Number(c.avg_occupancy ?? 0).toFixed(1)} passengers · LF {lf}
                      </div>
                      <div className="rs-pop-meta">
                        {dirText}{c.peak_period ? ` · busiest ${c.peak_period}` : ""}
                      </div>
                      <div className="rs-pop-sub">
                        C-{c.cluster_id} · {(c.cluster_type || "TRUE_STOP").replace("_", " ")} ·{" "}
                        {c.point_count} readings · {Number(c.avg_velocity_ms ?? 0).toFixed(2)} m/s
                        <br />Analytical centroid {c.centroid_lat.toFixed(5)}, {c.centroid_lon.toFixed(5)}
                        {c.display_latitude != null
                          ? (c.route_offset_m > 3 ? ` · marker drawn on the route ${Math.round(c.route_offset_m)} m away` : "")
                          : (c.route_offset_m != null ? ` · ${Math.round(c.route_offset_m)} m from the route (drawn at the centroid)` : "")}
                      </div>
                    </Popup>
                  </CircleMarker>
                );
              })}

              {/* Start / end — single trip only (direction of travel), at the
                  start / end of the drawn path. */}
              {!dayMode && filteredLogs.length > 0 && (
                <CircleMarker
                  center={displayPieces.length ? displayPieces[0].piece[0] : [filteredLogs[0].lat, filteredLogs[0].lon]}
                  radius={8}
                  pathOptions={{ color: "#1b5e20", fillColor: "#2e7d32", fillOpacity: 1, weight: 2 }}
                >
                  <Tooltip permanent direction="top" offset={[0, -10]}>
                    <strong style={{ color: "#2e7d32" }}>▶ START</strong>
                  </Tooltip>
                </CircleMarker>
              )}
              {!dayMode && filteredLogs.length > 1 && (
                <CircleMarker
                  center={displayPieces.length
                    ? displayPieces[displayPieces.length - 1].piece.at(-1)
                    : [filteredLogs[filteredLogs.length - 1].lat, filteredLogs[filteredLogs.length - 1].lon]}
                  radius={8}
                  pathOptions={{ color: "#7f0000", fillColor: "#c62828", fillOpacity: 1, weight: 2 }}
                >
                  <Tooltip permanent direction="top" offset={[0, -10]}>
                    <strong style={{ color: "#c62828" }}>■ END</strong>
                  </Tooltip>
                </CircleMarker>
              )}
            </MapContainer>

            {/* Compact legend: what the heat measures + what each marker is. */}
            <MapLegend
              heat={showHeat ? "route" : null}
              range={showHeat ? heat : null}
              items={[
                showTrace && displayPieces.length > 0 && { key: "path",
                  label: dayMode ? "Route-constrained trip paths" : "Route-constrained trip path", swatch: LEGEND_SWATCH.path },
                showRoute && routeLine && { key: "routeline", label: "Route line", swatch: LEGEND_SWATCH.corridor },
                showDots && { key: "raw", label: "Raw GPS readings (as recorded)", swatch: LEGEND_SWATCH.raw },
                showCluster && { key: "named", label: "Hotspot named by a verified stop", swatch: LEGEND_SWATCH.named },
                showCluster && { key: "fallback", label: "Road / unnamed hotspot", swatch: LEGEND_SWATCH.fallback },
                showStops && { key: "stop", label: "Verified stop", swatch: LEGEND_SWATCH.verified },
              ].filter(Boolean)}
            />
            </>
          )}

          {/* ── Legend FAB ──────────────────────────────────────────── */}
          <button
            className="tripmap-legend-fab"
            onClick={() => setShowLegendPanel(p => !p)}
          >
            {showLegendPanel ? "✕ Close" : "📋 Details"}
          </button>

          {/* ── Collapsible right-side details panel ─────────────────── */}
          {showLegendPanel && (
            <div className="tripmap-legend-panel">

              <div className="tlp-section">
                <div className="tlp-title">Hotspot fill = demand tier</div>
                {Object.entries(DEMAND_COLORS).map(([tier, color]) => (
                  <div key={tier} className="tlp-row">
                    <span className="tlp-dot" style={{ background: color }} />
                    <span className="tlp-pill" style={{ background: color + "22", color, border: `1px solid ${color}55` }}>
                      {tier}
                    </span>
                  </div>
                ))}
              </div>

              <div className="tlp-section">
                <div className="tlp-title">Cluster types</div>
                {Object.entries(CLUSTER_COLORS).map(([type, color]) => (
                  <div key={type} className="tlp-row">
                    <span className="tlp-dot" style={{ background: color }} />
                    <span>{type.replace("_", " ")}</span>
                  </div>
                ))}
              </div>

              <div className="tlp-section">
                <div className="tlp-title">GPS quality (GPS detail layer)</div>
                {Object.entries(QUALITY_COLORS).map(([q, color]) => (
                  <div key={q} className="tlp-row">
                    <span className="tlp-dot" style={{ background: color }} />
                    <span>{q}</span>
                  </div>
                ))}
              </div>

              <div className="tlp-section">
                <div className="tlp-title">More layers</div>
                <div className="tlp-row">
                  <span className="tlp-dot" style={{ background: "#7b1fa2" }} />
                  <button className="tlp-mini-toggle" onClick={() => setShowBBox(v => !v)}>
                    Corridor bounds{" "}
                    <span style={{ color: showBBox ? "#30d158" : "#888", fontWeight: 700 }}>
                      {showBBox ? "ON" : "OFF"}
                    </span>
                  </button>
                </div>
                <div className="tlp-row">
                  <span className="tlp-dot" style={{ background: "#7c3aed" }} />
                  <span>Verified stops: {stops.length}</span>
                </div>
              </div>

              {stats && (
                <div className="tlp-section">
                  <div className="tlp-title">GPS Logs</div>
                  <div className="tlp-stat-row"><span style={{ color: "#2e7d32" }}>{stats.good}</span><span>GOOD</span></div>
                  <div className="tlp-stat-row"><span style={{ color: "#f9a825" }}>{stats.acc}</span><span>ACCEPTABLE</span></div>
                  <div className="tlp-stat-row"><span style={{ color: "#c62828" }}>{stats.poor}</span><span>POOR</span></div>
                  <div className="tlp-stat-row"><span style={{ color: "#7b1fa2" }}>{stats.outOfCorridor}</span><span>Off-Corridor</span></div>
                </div>
              )}

              {stats && (
                <div className="tlp-section">
                  <div className="tlp-title">Cluster Breakdown</div>
                  <div className="tlp-stat-row"><span style={{ color: "#1565c0" }}>{stats.trueStops}</span><span>True Stops</span></div>
                  <div className="tlp-stat-row"><span style={{ color: "#ef6c00" }}>{stats.queues}</span><span>Queues</span></div>
                  <div className="tlp-stat-row"><span style={{ color: "#c62828" }}>{stats.moving}</span><span>Moving</span></div>
                </div>
              )}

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
