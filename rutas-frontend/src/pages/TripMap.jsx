/**
 * TripMap — one trip (or one day's trips) on the map, in the same app-style
 * layout as Demand Hotspots and Stop Zones: a title bar, one summary line,
 * tabs (Map / Stops / GPS), layer switches on the map and a one-line legend.
 *
 * Two geometries, never mixed (app/analytics/route_display.py):
 *  - ANALYTICAL: the recorded GPS readings and DBSCAN centroids. Shown as
 *    recorded in the GPS detail layer and in every popup; never changed.
 *  - DISPLAY: the trip path drawn as the direction's route between the
 *    positions the readings project to (continuity-aware: no jumps, no
 *    reversing, spikes skipped, gaps and off-route stretches left as breaks),
 *    and stop markers drawn on the route when within 50 / 100 m of it.
 *
 * Data rules:
 *  - Stop names come from the backend matcher via hotspotLabel(), shared with
 *    Demand Hotspots and Stop Zones. Verified stops come from the same
 *    registry (GET /analytics/canonical-stops), for the trip's direction only.
 *  - Stop colour = mean load there against seated capacity (capacityStatus),
 *    the same scale as the other maps; never a "demand tier".
 *  - Heat = occupancy along the route from trip-aware segments (each trip's
 *    mean once per 50 m), not GPS reading density.
 *  - GPS detail: the raw readings exactly as recorded (evenly sampled to at
 *    most GPS_DETAIL_LIMIT), coloured by GPS quality, with each reading's
 *    accuracy circle at street zoom. Never joined into a line.
 */

import { useEffect, useMemo, useState } from "react";
import {
  MapContainer, TileLayer, CircleMarker, Circle, Polyline, Tooltip, Popup, Pane,
  useMap, useMapEvents, ZoomControl, ScaleControl,
} from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../config/basemap";
import { getCanonicalStops, getRawLogs, getRouteDisplay, runAllAnalytics } from "../services/api";
import { hotspotLabel } from "../utils/adminFormatters";
import { DIRECTION_OPTIONS, RM, directionForTrip, stopsForDirection, tracksByTrip } from "../utils/tripMapData";
import {
  ROUTE_HEAT_OPTIONS, STOP_STYLE, hotspotOutline, labelBudget, markerKind,
  markerPosition, samplePoints, segmentHeat,
} from "../utils/mapPresentation";
import { createLatestGate, isAbortError } from "../utils/latestRequest";
import HeatLayer from "../components/map/HeatLayer";
import { routeLine as approvedRouteLine, ROUTE_CENTER, GPS_ENVELOPE } from "../data/routeGeometry";
import { haversineM as haversineMeters, lineLengthM } from "../utils/geo";
import { manilaTime, plural } from "../utils/serviceScope";
import { useRouteLine } from "../components/map/useRouteLine";
import {
  Tabs, TabPanel, MapAutoSize, LoadValue, capacityStatus, useFitHeight,
} from "../components/admin";
import "./admin/AdminMap.css";
import "./TripMap.css";

delete L.Icon.Default.prototype._getIconUrl;

// ── Constants ─────────────────────────────────────────────────────────────
const CORRIDOR_CENTER = ROUTE_CENTER;
const CORRIDOR_BOUNDS = GPS_ENVELOPE;
const GPS_DETAIL_LIMIT = 2000;          // raw readings drawn at most, on request
const ACCURACY_RING_ZOOM = 17;          // accuracy circles from this zoom
const PATH_COLOR = "#fb923c";

/** GPS quality: bright on the dark map, each with its meaning. */
const GPS_QUALITY = [
  { key: "GOOD",       label: "Good",       color: "#30d158", note: "≤ 20 m" },
  { key: "ACCEPTABLE", label: "Acceptable", color: "#ffd60a", note: "≤ 50 m" },
  { key: "POOR",       label: "Poor",       color: "#ff453a", note: "> 50 m, not used for stops" },
];
const QUALITY_COLOR = Object.fromEntries(GPS_QUALITY.map((q) => [q.key, q.color]));

/** Canvas cannot paint "var(--x)": resolve a CSS custom property to its value. */
function canvasColor(c) {
  const m = typeof c === "string" && c.match(/^var\((--[\w-]+)\)$/);
  if (!m || typeof document === "undefined") return c;
  return getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim() || "#9ca3af";
}

const corridorFor = (direction) => approvedRouteLine(direction === RM ? RM : "MALANDAY-RECTO");

/** Readings at a stop × mean aboard: the ranking for which names show first. */
const clusterWeight = (c) => (Number(c.avg_occupancy) || 0) * (Number(c.point_count) || 0);

// Web Mercator pixel position at a zoom (for label decluttering only).
function projectPx(lat, lon, zoom) {
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const s = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function MapEvents({ onZoom, onBackgroundClick }) {
  const map = useMapEvents({
    zoomend: () => onZoom(map.getZoom()),
    moveend: () => onZoom(map.getZoom()),
    click:   () => onBackgroundClick(),
  });
  return null;
}

/** Fit to the trip's drawn geometry (the corridor only as a fallback). */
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
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16, animate: true });
  }, [map, logs, fallback, fitTrigger]);
  return null;
}

/** Fly to a picked stop. */
function FlyTo({ target }) {
  const map = useMap();
  useEffect(() => {
    if (target) map.flyTo(target.pos, 17, { duration: 0.8 });
  }, [map, target]);
  return null;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// ══════════════════════════════════════════════════════════════════════════
export default function TripMap({
  tripId, onClose,
  direction: directionProp,
  // Whole-day mode: the trips of one day and direction, with the clusters
  // and overall load factor of their merged run.
  tripIds, clusters: dayClusters, overallLF: dayOverallLF, title,
}) {
  const dayMode = Array.isArray(tripIds) && tripIds.length > 0;
  const ids = useMemo(() => (dayMode ? tripIds : tripId ? [tripId] : []), [dayMode, tripIds, tripId]);
  const idsKey = ids.join(",");
  const direction = directionForTrip(dayMode ? undefined : tripId, directionProp);
  const routeLine = useRouteLine(direction);
  const corridorPath = routeLine || corridorFor(direction);

  const [logsByTrip,   setLogsByTrip]   = useState({});
  const [tripLF,       setTripLF]       = useState(null);
  const [clusterErr,   setClusterErr]   = useState(null);
  const [tripClusters, setTripClusters] = useState([]);
  const [stops,        setStops]        = useState([]);
  const [routeDisplay, setRouteDisplay] = useState(null);
  const [routeErr,     setRouteErr]     = useState(null);
  const [loading,      setLoading]      = useState(true);
  const [error,        setError]        = useState(null);

  // Layers — calm by default: path, occupancy heat, stops, verified stops.
  const [showHeat,    setShowHeat]    = useState(true);
  const [showTrace,   setShowTrace]   = useState(true);
  const [showCluster, setShowCluster] = useState(true);
  const [showStops,   setShowStops]   = useState(true);
  const [showRoute,   setShowRoute]   = useState(false);
  const [showDots,    setShowDots]    = useState(false);   // raw GPS readings
  const [dotQual,     setDotQual]     = useState({ GOOD: true, ACCEPTABLE: true, POOR: true });

  const [tab,        setTab]        = useState("map");
  const [fitTrigger, setFitTrigger] = useState(0);
  const [mapZoom,    setMapZoom]    = useState(13);
  const [selectedId, setSelectedId] = useState(null);
  const [flyTarget,  setFlyTarget]  = useState(null);
  const [mapRef, mapHeight] = useFitHeight(44, 300);

  // ── Load data ──────────────────────────────────────────────────────────
  const [gate] = useState(createLatestGate);
  useEffect(() => () => gate.cancel(), [gate]);

  useEffect(() => {
    if (!idsKey) return;
    const { signal, isCurrent } = gate.begin();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true); setError(null); setClusterErr(null); setSelectedId(null); setRouteErr(null);
    const list = idsKey.split(",");

    const analyticsPromise = dayMode ? Promise.resolve(null)
      : runAllAnalytics(list[0], 50, 5, { signal }).catch(e => {
          if (isCurrent() && !isAbortError(e)) {
            setClusterErr(e.response?.data?.detail || "Stop detection failed — the trip may have too few readings.");
          }
          return null;
        });
    const logsPromise = Promise.all(list.map(id =>
      getRawLogs(id, "all", { signal }).then(r => [id, r.data || []])));
    // Display geometry and occupancy segments. On failure no trip line is
    // drawn (never the raw GPS joined point to point).
    const displayPromise = getRouteDisplay(list.join(","), { signal }).catch(e => {
      if (isCurrent() && !isAbortError(e)) setRouteErr("Route-constrained path unavailable, so no trip line is drawn. Turn on GPS detail to see the recorded readings.");
      return null;
    });

    Promise.all([logsPromise, analyticsPromise, displayPromise])
      .then(([pairs, analyticsRes, displayRes]) => {
        if (!isCurrent()) return;
        setLogsByTrip(Object.fromEntries(pairs));
        setRouteDisplay(displayRes?.data || null);
        setTripClusters(analyticsRes?.data?.dbscan?.clusters || []);
        setTripLF(analyticsRes?.data?.load_factor?.overall?.avg_lf ?? null);
      })
      .catch(e => {
        if (isCurrent() && !isAbortError(e)) setError(e.response?.data?.detail || "Failed to load map data.");
      })
      .finally(() => { if (isCurrent()) setLoading(false); });
  }, [idsKey, dayMode, gate]);

  // Verified canonical stops for this direction (optional context).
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

  const tracks = useMemo(() => tracksByTrip(Object.fromEntries(ids.map(id => [id, logsByTrip[id] || []]))),
    [ids, logsByTrip]);
  const logs = useMemo(() => tracks.flatMap(t => t.points), [tracks]);

  // ── Stats from the readings ────────────────────────────────────────────
  const stats = useMemo(() => {
    if (!logs.length) return null;
    const q = { GOOD: 0, ACCEPTABLE: 0, POOR: 0 };
    let maxOcc = 0, outOfCorridor = 0;
    const acc = [];
    const [[minLat, minLon], [maxLat, maxLon]] = CORRIDOR_BOUNDS;
    for (const l of logs) {
      if (q[l.quality] != null) q[l.quality]++;
      if ((l.occupancy ?? 0) > maxOcc) maxOcc = l.occupancy ?? 0;
      if (Number.isFinite(l.accuracy)) acc.push(l.accuracy);
      if (l.lat < minLat || l.lat > maxLat || l.lon < minLon || l.lon > maxLon) outOfCorridor++;
    }
    let distM = 0;
    const gaps = [];
    for (const t of tracks) {
      for (let i = 1; i < t.points.length; i++) {
        distM += haversineMeters([t.points[i - 1].lat, t.points[i - 1].lon], [t.points[i].lat, t.points[i].lon]);
        const a = Date.parse(t.points[i - 1].timestamp), b = Date.parse(t.points[i].timestamp);
        if (Number.isFinite(a) && Number.isFinite(b)) gaps.push((b - a) / 1000);
      }
    }
    const times = logs.map(l => l.timestamp).filter(Boolean).sort();
    return {
      total: logs.length, quality: q, maxOcc, outOfCorridor,
      distanceKm: distM / 1000,
      medianAccuracy: median(acc),
      medianGapS: median(gaps),
      longGaps: gaps.filter(g => g > 60).length,
      first: times[0], last: times.at(-1),
      stops: clusters.filter(c => c.cluster_type === "TRUE_STOP").length,
      queues: clusters.filter(c => c.cluster_type === "CREEPING_QUEUE").length,
      overallLF,
    };
  }, [logs, tracks, clusters, overallLF]);

  // ── Derived layers ─────────────────────────────────────────────────────
  // The recorded positions, as recorded. Never snapped to the corridor.
  const filteredLogs = logs;
  const displayPieces = useMemo(
    () => (routeDisplay?.trips || []).flatMap(t => (t.pieces || []).map((piece, i) => ({ key: `${t.trip_id}-${i}`, piece }))),
    [routeDisplay]);
  const fitPoints = useMemo(() => (displayPieces.length
    ? displayPieces.flatMap(p => p.piece.map(([lat, lon]) => ({ lat, lon })))
    : filteredLogs), [displayPieces, filteredLogs]);
  const heat = useMemo(() => segmentHeat(routeDisplay?.segments, mapZoom), [routeDisplay, mapZoom]);
  // Distance along the drawn route path; summing raw readings counts every
  // GPS wobble (a 15 km trip can add up to 50 km), so it is only a fallback.
  const pathKm = useMemo(() => (displayPieces.length
    ? displayPieces.reduce((s, p) => s + lineLengthM(p.piece), 0) / 1000
    : null), [displayPieces]);
  const sampled = useMemo(
    () => (showDots ? samplePoints(filteredLogs, GPS_DETAIL_LIMIT) : []), [showDots, filteredLogs]);
  const detailPoints = useMemo(() => sampled.filter(l => dotQual[l.quality] ?? true), [sampled, dotQual]);
  const dotRadius = mapZoom >= 17 ? 5 : mapZoom >= 15 ? 4 : 3;

  // Stops: DBSCAN centroids, labelled by the shared formatter.
  const labelled = useMemo(() => clusters
    .filter(c => c.cluster_type !== "MOVING")
    .map(c => {
      const hl = hotspotLabel(c.canonical_stop_match, c);
      return { c, hl, pos: markerPosition(c, "centroid_lat", "centroid_lon"), ...markerKind(hl) };
    })
    .sort((a, b) => clusterWeight(b.c) - clusterWeight(a.c)), [clusters]);

  // Names shown permanently: a zoom-dependent budget placed without overlap.
  const { permanentClusterIds, permanentStopIds } = useMemo(() => {
    const CL_W = 150, CL_H = 22, ST_W = 140, ST_H = 20, GAP = 4;
    const placed = [];
    const fits = (box) => !placed.some(q => box.x1 < q.x2 && box.x2 > q.x1 && box.y1 < q.y2 && box.y2 > q.y1);
    const keepC = new Set();
    const budget = labelBudget(mapZoom);
    for (const { c, pos } of labelled) {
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
  }, [labelled, stops, mapZoom]);

  if (!idsKey) return null;
  const dirText = DIRECTION_OPTIONS.find(o => o.value === direction)?.label || direction;
  const anySelected = selectedId != null;
  const toggleDots = () => {
    // GPS detail reads best without the occupancy glow under it.
    if (!showDots) setShowHeat(false);
    setShowDots(!showDots);
  };
  const showStop = (item) => {
    setTab("map");
    setSelectedId(item.c.cluster_id);
    setFlyTarget({ pos: item.pos, n: (flyTarget?.n ?? 0) + 1 });
  };
  const q = stats?.quality;
  const pct = (n) => (stats?.total ? Math.round((n / stats.total) * 100) : 0);

  return (
    <div className="tripmap-overlay" role="dialog" aria-modal="true" aria-label="Trip map">
      <div className="tm-sheet rs-app">

        <div className="rs-app-head">
          <div style={{ minWidth: 0 }}>
            <h1>{dayMode ? (title || "Day map") : "Trip map"}</h1>
            <p className="tm-sub">
              <span className={`tm-dir${direction === RM ? " is-rm" : ""}`}>{dirText}</span>
              <span className="tm-id">{dayMode ? plural(ids.length, "trip") : tripId}</span>
            </p>
          </div>
          <button type="button" className="rs-btn" onClick={onClose}>Close</button>
        </div>

        {stats && (
          <p className="rs-app-line">
            <strong>{stats.first ? `${manilaTime(stats.first)}–${manilaTime(stats.last)}` : dirText}</strong>
            {" · "}{stats.total.toLocaleString()} readings · {(pathKm ?? stats.distanceKm).toFixed(1)} km
            {" · "}{plural(stats.stops, "stop")} · most aboard {stats.maxOcc}
            {stats.overallLF != null && <> · mean load <LoadValue pct={stats.overallLF} /></>}
          </p>
        )}

        <Tabs label="Trip map views" value={tab} onChange={setTab} tabs={[
          { id: "map", label: "Map" },
          { id: "stops", label: "Stops", count: labelled.length || null },
          { id: "gps", label: "GPS", count: stats ? `${pct((q?.GOOD ?? 0) + (q?.ACCEPTABLE ?? 0))}%` : null },
        ]} />

        {clusterErr && <div className="rs-banner rs-banner-warn">{clusterErr}</div>}
        {routeErr && <div className="rs-banner rs-banner-warn">{routeErr}</div>}

        {tab === "map" && (
          <TabPanel id="map">
            <div className="rs-app-map tm-map" ref={mapRef} style={mapHeight ? { height: mapHeight } : undefined}>
              {loading && (
                <div className="tripmap-loading"><div className="tripmap-spinner" /><p>Loading trip data…</p></div>
              )}
              {error && <div className="tripmap-error">{error}</div>}

              {!loading && !error && (
                <>
                  <div className="rs-map-overlay" role="group" aria-label="Map layers">
                    {[
                      ["Path", showTrace, () => setShowTrace(!showTrace)],
                      ["Occupancy", showHeat, () => setShowHeat(!showHeat)],
                      ["Stops", showCluster, () => setShowCluster(!showCluster)],
                      ["Verified", showStops, () => setShowStops(!showStops)],
                      ["Route", showRoute, () => setShowRoute(!showRoute)],
                      ["GPS detail", showDots, toggleDots],
                    ].map(([label, on, flip]) => (
                      <button key={label} type="button" aria-pressed={on}
                        className={`rs-chip${label === "GPS detail" ? " tm-chip-gps" : ""}`} onClick={flip}>
                        {label}
                      </button>
                    ))}
                    <button type="button" className="rs-chip" onClick={() => setFitTrigger(t => t + 1)}
                      title="Zoom to the whole trip">Fit</button>
                  </div>

                  <MapContainer center={CORRIDOR_CENTER} zoom={13} zoomControl={false} preferCanvas
                    className="admin-map-muted">
                    <TileLayer attribution={TILE_ATTRIBUTION} url={TILE_URL} maxZoom={TILE_MAX_ZOOM} />
                    <MapAutoSize />
                    <MapEvents onZoom={setMapZoom} onBackgroundClick={() => setSelectedId(null)} />
                    <ZoomControl position="bottomright" />
                    <ScaleControl position="bottomleft" imperial={false} />
                    <FitToData logs={fitPoints} fallback={corridorPath} fitTrigger={fitTrigger} />
                    <FlyTo target={flyTarget} />

                    {showRoute && routeLine && (
                      <Polyline positions={routeLine}
                        pathOptions={{ color: "#42a5f5", weight: 2, opacity: 0.5, dashArray: "2,6" }} />
                    )}

                    {/* Trip path (DISPLAY geometry), below the heat and markers. */}
                    <Pane name="rs-paths" style={{ zIndex: 380 }}>
                      {showTrace && displayPieces.map(({ key, piece }) => piece.length > 1 && (
                        <Polyline
                          key={`trace-${key}`}
                          positions={piece}
                          interactive={false}
                          pathOptions={{
                            color: PATH_COLOR,
                            weight: dayMode ? 2.5 : 4,
                            opacity: showDots || anySelected ? 0.35 : (dayMode ? 0.55 : 0.85),
                            lineJoin: "round",
                          }}
                        />
                      ))}
                    </Pane>

                    <HeatLayer points={heat.points} options={ROUTE_HEAT_OPTIONS} visible={showHeat} />

                    {/* GPS detail: every sampled reading as recorded, coloured by
                        quality, dark-outlined so it reads over the path; its
                        accuracy circle at street zoom. */}
                    <Pane name="rs-gps" style={{ zIndex: 395 }}>
                      {mapZoom >= ACCURACY_RING_ZOOM && detailPoints.map((log, i) => Number.isFinite(log.accuracy) && (
                        <Circle key={`acc-${i}`} center={[log.lat, log.lon]} radius={log.accuracy} interactive={false}
                          pathOptions={{ color: QUALITY_COLOR[log.quality] || "#9ca3af", weight: 1, opacity: 0.35,
                            fillOpacity: 0.06 }} />
                      ))}
                      {detailPoints.map((log, i) => (
                        <CircleMarker
                          key={`gps-${i}`}
                          center={[log.lat, log.lon]}
                          radius={dotRadius}
                          pathOptions={{
                            color: "#0b1220", weight: 1,
                            fillColor: QUALITY_COLOR[log.quality] || "#9ca3af",
                            fillOpacity: log.quality === "POOR" ? 0.75 : 0.95,
                          }}
                        >
                          <Tooltip sticky className="tm-gps-tip">
                            <strong>{manilaTime(log.timestamp)}</strong> · {log.quality}
                            <br />±{Number.isFinite(log.accuracy) ? log.accuracy.toFixed(0) : "?"} m · {log.occupancy} aboard
                            {log.quality === "POOR" && <><br />Not used for stop detection</>}
                          </Tooltip>
                        </CircleMarker>
                      ))}
                    </Pane>

                    {/* Verified stops of this direction (registry), reference only. */}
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
                            <><br /><span className="tm-tip-sub">
                              Verified stop
                              {st.display_latitude != null && st.route_offset_m > 5 && ` · drawn on the route, ${Math.round(st.route_offset_m)} m from the stop`}
                            </span></>
                          )}
                        </Tooltip>
                      </CircleMarker>
                    ))}

                    {/* Stops found on this trip: fill = mean load band; solid
                        outline when a verified stop names it, dashed otherwise. */}
                    {showCluster && labelled.map(({ c, hl, pos, kind, type }) => {
                      const st = capacityStatus(c.load_factor_pct);
                      const outline = hotspotOutline(kind);
                      const selected = selectedId === c.cluster_id;
                      const dim = anySelected && !selected;
                      const radius = Math.max(7, Math.min(15, 5 + Math.sqrt(c.point_count || 0)));
                      // With GPS detail on, stops step back so the readings read first.
                      const permanent = permanentClusterIds.has(c.cluster_id) && !selected && !showDots;
                      const quiet = showDots && !selected;
                      return (
                        <CircleMarker
                          key={`hs-${c.cluster_id}`}
                          center={pos}
                          radius={selected ? radius + 3 : quiet ? 6 : radius}
                          pathOptions={{
                            color: selected ? "#ffffff" : "#e5e7eb",
                            weight: selected ? 3 : outline.weight,
                            dashArray: selected ? null : outline.dashArray,
                            fillColor: canvasColor(st.fill),
                            fillOpacity: dim || quiet ? 0.15 : 0.8,
                            opacity: dim || quiet ? 0.4 : 0.95,
                          }}
                          eventHandlers={{
                            click: (e) => { L.DomEvent.stopPropagation(e); setSelectedId(c.cluster_id); },
                            popupclose: () => setSelectedId(id => (id === c.cluster_id ? null : id)),
                          }}
                        >
                          <Tooltip key={permanent ? "p" : "h"} permanent={permanent} direction="top"
                            offset={[0, -radius]} className="rs-hotspot-label">
                            {permanent ? hl.text : (
                              <><strong>{hl.text}</strong><br /><span className="tm-tip-sub">{type} · {st.label.toLowerCase()}</span></>
                            )}
                          </Tooltip>
                          <Popup className="rs-hotspot-popup" maxWidth={280} autoPanPaddingTopLeft={[10, 56]}>
                            <div className="rs-pop-name">{hl.text}</div>
                            <div className="rs-pop-type">{type} · {hl.detail}</div>
                            <div className="rs-pop-demand">
                              Mean load <LoadValue pct={c.load_factor_pct} /> · most aboard {c.max_occupancy ?? "—"}
                            </div>
                            <div className="rs-pop-meta">
                              {dirText}{c.peak_period ? ` · ${c.peak_period}` : ""} · {c.point_count} readings
                              {c.visit_count > 1 ? ` · ${c.visit_count} visits` : ""}
                            </div>
                            <div className="rs-pop-sub">
                              {(c.cluster_type || "TRUE_STOP") === "CREEPING_QUEUE" ? "Slow-moving queue" : "Stop"} · stop area {c.cluster_id}
                              <br />Analytical centroid {c.centroid_lat.toFixed(5)}, {c.centroid_lon.toFixed(5)}
                              {c.display_latitude != null
                                ? (c.route_offset_m > 3 ? ` · drawn on the route ${Math.round(c.route_offset_m)} m away` : "")
                                : (c.route_offset_m != null ? ` · ${Math.round(c.route_offset_m)} m from the route` : "")}
                            </div>
                          </Popup>
                        </CircleMarker>
                      );
                    })}

                    {/* Start / end of the drawn path (single trip). */}
                    {!dayMode && filteredLogs.length > 0 && (
                      <CircleMarker
                        center={displayPieces.length ? displayPieces[0].piece[0] : [filteredLogs[0].lat, filteredLogs[0].lon]}
                        radius={8} pathOptions={{ color: "#0b1220", fillColor: "#30d158", fillOpacity: 1, weight: 2 }}>
                        <Tooltip permanent direction="top" offset={[0, -10]} className="tm-end-tip">Start</Tooltip>
                      </CircleMarker>
                    )}
                    {!dayMode && filteredLogs.length > 1 && (
                      <CircleMarker
                        center={displayPieces.length
                          ? displayPieces[displayPieces.length - 1].piece.at(-1)
                          : [filteredLogs[filteredLogs.length - 1].lat, filteredLogs[filteredLogs.length - 1].lon]}
                        radius={8} pathOptions={{ color: "#0b1220", fillColor: "#ff453a", fillOpacity: 1, weight: 2 }}>
                        <Tooltip permanent direction="top" offset={[0, -10]} className="tm-end-tip">End</Tooltip>
                      </CircleMarker>
                    )}
                  </MapContainer>
                </>
              )}
            </div>

            {showDots && stats ? (
              <div className="tm-gpsbar" role="group" aria-label="GPS readings shown">
                {GPS_QUALITY.map(({ key, label, color }) => (
                  <button key={key} type="button" className="rs-chip" aria-pressed={dotQual[key]}
                    onClick={() => setDotQual(d => ({ ...d, [key]: !d[key] }))}>
                    <span className="rs-legend-dot" style={{ background: color }} aria-hidden="true" />
                    {label} {q[key].toLocaleString()}
                  </button>
                ))}
                <span className="tm-gpsbar-note">
                  {detailPoints.length.toLocaleString()} of {stats.total.toLocaleString()} readings shown
                  {stats.total > GPS_DETAIL_LIMIT ? " (evenly sampled)" : ""}
                  {mapZoom < ACCURACY_RING_ZOOM ? " · zoom in for accuracy circles" : " · circle = reported accuracy"}
                </span>
              </div>
            ) : (
              <div className="rs-legend-row" aria-label="Map legend">
                {showTrace && <span><span className="rs-legend-line" style={{ background: PATH_COLOR }} aria-hidden="true" />Trip path</span>}
                {showCluster && [[50, "Below 90% of seats"], [95, "90–100%"], [110, "Above 100%"]].map(([p, t]) => (
                  <span key={p}><span className="rs-legend-dot" style={{ background: capacityStatus(p).fill }} aria-hidden="true" />{t}</span>
                ))}
                {showStops && <span><span className="rs-legend-dot" style={{ background: STOP_STYLE.fillColor, border: "1.5px solid #fff" }} aria-hidden="true" />Verified stop</span>}
              </div>
            )}
          </TabPanel>
        )}

        {tab === "stops" && (
          <TabPanel id="stops">
            {loading ? <p className="rs-muted">Loading…</p> : labelled.length === 0 ? (
              <p className="rs-muted">No stops were detected on this trip.</p>
            ) : (
              <>
                <p className="rs-card-note">Where this trip stopped, longest and fullest first. Tap a stop to see it on the map.</p>
                <ol className="rs-sa-list">
                  {labelled.map((item, i) => {
                    const { c, hl, type } = item;
                    const st = capacityStatus(c.load_factor_pct);
                    return (
                      <li key={c.cluster_id} className="rs-sa">
                        <button type="button" className="rs-sa-main" onClick={() => showStop(item)}>
                          <span className={`rs-sa-rank${hl.source === "VERIFIED_STOP" ? "" : " is-inferred"}`}
                            style={{ background: st.fill }} aria-hidden="true">{i + 1}</span>
                          <span className="rs-sa-body">
                            <span className="rs-sa-name">{hl.text}</span>
                            <span className="rs-sa-meta">
                              {type} · {c.point_count} readings{c.peak_period ? ` · ${c.peak_period}` : ""}
                              {c.cluster_type === "CREEPING_QUEUE" ? " · slow queue" : ""}
                            </span>
                          </span>
                          <span className="rs-sa-load" style={{ color: st.on }}>
                            {c.load_factor_pct != null ? `${Math.round(c.load_factor_pct)}%` : "—"}<small>of seats</small>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ol>
              </>
            )}
          </TabPanel>
        )}

        {tab === "gps" && (
          <TabPanel id="gps">
            {!stats ? <p className="rs-muted">{loading ? "Loading…" : "No readings."}</p> : (
              <>
                <section className="rs-card">
                  <h2 className="rs-card-title">GPS quality</h2>
                  <div className="tm-qbar" aria-hidden="true">
                    {GPS_QUALITY.map(({ key, color }) => (
                      <span key={key} style={{ width: `${pct(q[key])}%`, background: color }} />
                    ))}
                  </div>
                  <ul className="tm-qlist">
                    {GPS_QUALITY.map(({ key, label, color, note }) => (
                      <li key={key}>
                        <span className="rs-legend-dot" style={{ background: color }} aria-hidden="true" />
                        <b>{label}</b> <span className="rs-muted">{note}</span>
                        <span className="tm-qnum">{q[key].toLocaleString()} · {pct(q[key])}%</span>
                      </li>
                    ))}
                  </ul>
                </section>
                <div className="rs-tiles">
                  <div className="rs-tile"><div className="rs-tile-label">Typical accuracy</div>
                    <div className="rs-tile-value">{stats.medianAccuracy != null ? `±${Math.round(stats.medianAccuracy)} m` : "—"}</div>
                    <div className="rs-tile-sub">Median reported by the phone</div></div>
                  <div className="rs-tile"><div className="rs-tile-label">Reading every</div>
                    <div className="rs-tile-value">{stats.medianGapS != null ? `${Math.round(stats.medianGapS)} s` : "—"}</div>
                    <div className="rs-tile-sub">{plural(stats.longGaps, "gap")} over a minute</div></div>
                  <div className="rs-tile"><div className="rs-tile-label">Outside the corridor</div>
                    <div className="rs-tile-value">{stats.outOfCorridor}</div>
                    <div className="rs-tile-sub">Shown on the map; not used for stops</div></div>
                  <div className="rs-tile"><div className="rs-tile-label">Recorded</div>
                    <div className="rs-tile-value" style={{ fontSize: 18 }}>
                      {stats.first ? `${manilaTime(stats.first)}–${manilaTime(stats.last)}` : "—"}
                    </div>
                    <div className="rs-tile-sub">Manila time</div></div>
                </div>
                <button type="button" className="rs-btn rs-btn--primary"
                  onClick={() => { setTab("map"); if (!showDots) toggleDots(); }}>
                  Show every reading on the map
                </button>
              </>
            )}
          </TabPanel>
        )}
      </div>
    </div>
  );
}
