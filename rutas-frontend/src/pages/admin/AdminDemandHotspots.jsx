import { useState, useEffect, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { MapContainer, TileLayer, CircleMarker, Polyline, Popup, Tooltip, useMap, useMapEvents } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../../config/basemap";
import { useRouteLine } from "../../components/map/useRouteLine";
import { ROUTE_CENTER } from "../../data/routeGeometry";
import { hotspotLabel, HOTSPOT_LABEL_TONE } from "../../utils/adminFormatters";
import {
  ROUTE_HEAT_OPTIONS, hotspotOutline, markerKind, markerPosition, segmentHeat, GPS_QUALITY,
} from "../../utils/mapPresentation";
import {
  DIRECTIONS, DIRECTION_LABEL, fmtDay, fmtPct, plural, windowLabel, manilaTime,
  stopAreaFindings, stopAreaLabel, stopAreaSentence,
} from "../../utils/serviceScope";
import { viewStopAreas } from "../../utils/stopAreaView";
import { downloadCsv } from "../../utils/csv";
import HeatLayer from "../../components/map/HeatLayer";
import GpsReadingsLayer, { ACCURACY_RING_ZOOM } from "../../components/map/GpsReadingsLayer";
import { useTripReadings, READINGS_MAX_TRIPS } from "../../components/map/useTripReadings";
import {
  EmptyState, ErrorState, SkeletonMetrics, capacityStatus, useStopAreas,
  Tabs, TabPanel, Segmented, DirectionSwitch, WindowCards, StopAreaRows, MapAutoSize,
  useRefresh, useSummary, useFitHeight,
} from "../../components/admin";
import "../AdminDashboard.css";
import OccupancyHeatmap from "./OccupancyHeatmap";
import "./AdminDemandHotspots.css";

/**
 * Demand Hotspots: "Where and when should I investigate service?"
 *
 * Scope: every eligible completed trip of one direction over every recorded
 * service day, or one trip on its own (?trip=<id>). No date filter. The two
 * directions stop at different places, so stop areas are never merged across
 * them.
 *
 * Three tabs over one response set: Map (stop areas + route heat), Findings
 * (stop areas ranked by distinct trips or by load, verified / inferred) and
 * Time windows (reading-weighted mean occupancy by window, the Manila time
 * range as the headline).
 *
 * The app records the passenger count aboard, not boardings, so stop areas
 * are places vehicles of distinct trips stopped and the colour is their mean
 * occupancy band against seated capacity, never a "demand tier".
 */

delete L.Icon.Default.prototype._getIconUrl;

/** Occupancy bands for the marker colour (the shared capacityStatus scale). */
const OCCUPANCY_BANDS = [
  { pct: 50,  band: "Below 90% of seats" },
  { pct: 95,  band: "90–100%" },
  { pct: 110, band: "Above 100%" },
];

const TABS = [
  { id: "map", label: "Map" },
  { id: "findings", label: "Findings" },
  { id: "windows", label: "Time windows" },
  { id: "occupancy", label: "Occupancy" },
];

function BoundsFitter({ points }) {
  const map = useMap();
  useEffect(() => {
    if (points.length < 2) return;
    map.fitBounds(L.latLngBounds(points.map((c) => [c.centroid_lat, c.centroid_lon])), { padding: [32, 32] });
  }, [points, map]);
  return null;
}

function ZoomWatcher({ onZoom }) {
  const map = useMapEvents({ zoomend: () => onZoom(map.getZoom()) });
  return null;
}

function FlyToController({ target }) {
  const map = useMap();
  useEffect(() => {
    if (target) map.flyTo([target.lat, target.lon], 16, { animate: true, duration: 1 });
  }, [target, map]);
  return null;
}

/** The one label call for a stop area: marker, popup, list and finding. */
const labelOf = (c) => stopAreaLabel(hotspotLabel(c.canonical_stop_match, c));

const tripOption = (t) =>
  `${fmtDay(t.service_day)} · ${manilaTime(t.start_time)} · ${DIRECTION_LABEL[t.direction] ?? t.direction} · ${t.vehicle || "—"}`;

export default function AdminDemandHotspots() {
  const [params, setParams] = useSearchParams();
  const [token, reload] = useRefresh();
  const [tab, setTab] = useState("map");

  // Every recorded trip (for the trip picker), both directions.
  const all = useSummary({ allDays: true, direction: "ALL" }, token);
  const counted = useMemo(() => (all.data?.trips ?? []).filter((t) => t.eligible), [all.data]);
  const tripId = params.get("trip");
  const trip = tripId ? counted.find((t) => t.trip_id === tripId) ?? null : null;
  const waiting = Boolean(tripId) && !all.data && !all.error;
  const dirParam = DIRECTIONS.includes(params.get("dir")) ? params.get("dir") : "MALANDAY-RECTO";
  const direction = trip?.direction ?? dirParam;

  const scope = useMemo(
    () => (waiting ? null : trip ? { tripId: trip.trip_id } : { allDays: true }),
    [waiting, trip],
  );
  const s = useSummary(scope ? { ...scope, direction } : null, token);
  const summary = s.data;

  const setTrip = (id) => {
    const p = new URLSearchParams(params);
    if (id) p.set("trip", id); else p.delete("trip");
    setParams(p, { replace: true });
  };
  const setDirection = (d) => {
    const p = new URLSearchParams(params);
    p.set("dir", d); p.delete("trip");
    setParams(p, { replace: true });
  };

  const [flyTarget, setFlyTarget] = useState(null);
  const [showHeat, setShowHeat] = useState(true);
  const [showHotspots, setShowHotspots] = useState(true);
  const [showCorridor, setShowCorridor] = useState(true);
  const [selectedId, setSelectedId] = useState(null);
  const [mapZoom, setMapZoom] = useState(13);
  const [mapRef, mapHeight] = useFitHeight(40, 280);
  // Raw GPS readings of the trips in view (newest first, capped and sampled).
  const [showGps, setShowGps] = useState(false);
  const [gpsShow, setGpsShow] = useState({ GOOD: true, ACCEPTABLE: true, POOR: true });
  const [kind, setKind] = useState("all");
  const [sort, setSort] = useState("trips");

  // Stop areas + heat for EVERY eligible trip of this direction in the scope.
  const a = useStopAreas(scope, direction, token);
  const summaryTrips = summary?.by_direction?.[direction]?.trips ?? 0;
  // The denominator is the stop-area run's own eligible-trip count (same rule
  // as the summary); if data changed between the two requests they can differ.
  const dirTrips = a.coverage?.eligible_trips ?? summaryTrips;
  const dirStats = summary?.by_direction?.[direction] ?? null;

  const corridorPath  = useRouteLine(direction);
  const corridorColor = direction === "MALANDAY-RECTO" ? "#42a5f5" : "#00b4d8";

  const hotspots = useMemo(() => a.areas.filter(
    (c) => c.centroid_lat != null && c.centroid_lon != null,
  ), [a.areas]);

  const findings = useMemo(
    () => stopAreaFindings(hotspots, { directionTrips: dirTrips, labelOf }),
    [hotspots, dirTrips],
  );

  /** Route heat: each trip's mean occupancy once per 50 m, averaged over
      every eligible trip — not GPS reading density. Same response as the
      stop areas. */
  const heat = useMemo(() => segmentHeat(a.segments, mapZoom), [a.segments, mapZoom]);
  const gpsTripIds = trip ? [trip.trip_id] : summary?.eligible_trip_ids;
  const gps = useTripReadings(gpsTripIds, showGps);
  const toggleGps = () => {
    // The readings read best without the occupancy glow over them.
    if (!showGps) setShowHeat(false);
    setShowGps(!showGps);
  };
  const listed = useMemo(() => viewStopAreas(findings, { kind, sort }), [findings, kind, sort]);
  const verifiedCount = findings.filter((f) => f.verified).length;

  const scopeText = trip ? `Trip ${tripOption(trip)}` : `All trips · ${DIRECTION_LABEL[direction]}`;
  const showOnMap = (c) => {
    setTab("map");
    setFlyTarget((prev) => ({ lat: c.centroid_lat, lon: c.centroid_lon, tick: (prev?.tick ?? 0) + 1 }));
  };

  const exportCsv = () => {
    const rows = [
      ["Scope", scopeText, "Times in Manila (Asia/Manila)"],
      ["Stop areas", `All ${a.coverage?.trips_included ?? dirTrips} eligible trips in this direction`, a.data?.method ?? ""],
      [],
      ["Time window", "Range (Manila)", "Direction", "Trips", "Vehicles", "Readings",
        "Mean load factor (% of seats)", "Readings above seated capacity (%)", "Most aboard"],
      ...(summary?.windows ?? []).filter((w) => w.direction === direction).map((w) => [
        w.window, w.range, DIRECTION_LABEL[w.direction], w.trips, w.vehicles, w.readings,
        w.mean_load_factor_pct ?? "No observations", w.above_capacity_pct ?? "No observations",
        w.max_occupancy ?? "",
      ]),
      [],
      ["Stop area", "Named by a verified stop", "Direction", "Trips that stopped", "Eligible trips in direction",
        "Vehicles", "Stop visits", "GPS readings", "Most common window", "Mean load factor (% of seats)",
        "Latitude", "Longitude", "Caveats"],
      ...findings.map((f) => [
        f.label.text, f.verified ? "yes" : "no (inferred)", DIRECTION_LABEL[direction], f.trips ?? "",
        dirTrips, f.vehicles ?? "", f.visits ?? "", f.readings, f.topWindow ? windowLabel(f.topWindow.name) : "",
        f.meanLoad ?? "", f.cluster.centroid_lat, f.cluster.centroid_lon, f.caveats.join(" "),
      ]),
    ];
    downloadCsv(`rutasmart_hotspots_${trip ? trip.trip_id : "all-trips"}_${direction}.csv`, rows);
  };

  const mapLoading = a.loading;
  const error = all.error || s.error;
  const noTrips = all.data && counted.length === 0;

  return (
    <div className="rs-app admin-map-page">
      <div className="rs-app-head">
        <h1>Demand Hotspots</h1>
        <button type="button" className="rs-btn" onClick={reload} disabled={s.loading || all.loading}>
          {s.loading || all.loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      <div className="rs-card rs-card--tight">
        <div className="rs-controls-2">
          <div className="rs-field">
            <label className="rs-sr" htmlFor="hs-trip">Trips</label>
            <select id="hs-trip" className="rs-select" value={trip?.trip_id ?? ""}
              onChange={(e) => setTrip(e.target.value || null)} disabled={!all.data}>
              <option value="">All trips{all.data ? ` (${counted.length})` : ""}</option>
              {counted.map((t) => <option key={t.trip_id} value={t.trip_id}>{tripOption(t)}</option>)}
            </select>
          </div>
          <DirectionSwitch value={direction} onChange={setDirection} disabled={Boolean(trip)} />
        </div>
        {tripId && all.data && !trip && (
          <p className="rs-card-note" role="note" style={{ margin: "8px 0 0" }}>
            Trip <code>{tripId}</code> is not a counted trip. Showing all trips.
          </p>
        )}
      </div>

      {summary && (
        <p className="rs-app-line" role="status" aria-live="polite">
          <strong>{trip ? "One trip" : "All trips"} · {DIRECTION_LABEL[direction]}</strong>
          {" · "}{plural(dirTrips, "trip")} · {plural(dirStats?.vehicles ?? 0, "vehicle")} ·{" "}
          {(dirStats?.readings ?? 0).toLocaleString()} readings
        </p>
      )}

      {error && <ErrorState title="Summary unavailable" body={error} onRetry={reload} />}
      {noTrips && <EmptyState title="No completed trips recorded yet" body="Hotspots appear after conductors complete trip recordings." />}
      {(s.loading || waiting) && !error && <SkeletonMetrics count={3} />}
      {summary && !noTrips && dirTrips === 0 && (
        <EmptyState
          title={`No recorded trips · ${DIRECTION_LABEL[direction]}`}
          body="No eligible completed trips in this direction. That means no data, not zero demand."
        />
      )}

      {summary && dirTrips > 0 && (
        <>
          <Tabs label="Demand Hotspots views" value={tab} onChange={setTab}
            tabs={TABS.map((t) => (t.id === "findings" && a.data ? { ...t, count: findings.length } : t))} />

          {tab === "map" && (
            <TabPanel id="map">
              {a.error ? (
                /* A refused or failed request is NOT "no stop areas". */
                <ErrorState title="Stop areas unavailable" body={a.error} onRetry={reload} />
              ) : mapLoading ? (
                <div className="admin-loading rs-app-map">Finding stop areas…</div>
              ) : (
                <>
                  <div className="rs-app-map" ref={mapRef} style={mapHeight ? { height: mapHeight } : undefined}>
                    <div className="rs-map-overlay" role="group" aria-label="Map layers">
                      {[
                        ["Occupancy", showHeat, setShowHeat],
                        ["Stop areas", showHotspots, setShowHotspots],
                        ["Route", showCorridor, setShowCorridor],
                      ].map(([label, on, set]) => (
                        <button key={label} type="button" aria-pressed={on} className="rs-chip" onClick={() => set(!on)}>
                          {label}
                        </button>
                      ))}
                      <button type="button" aria-pressed={showGps} className="rs-chip rs-chip-gps" onClick={toggleGps}>
                        GPS
                      </button>
                    </div>
                    <MapContainer
                      key={`${direction}|${trip?.trip_id ?? "all"}`}
                      center={ROUTE_CENTER}
                      zoom={13}
                      className="admin-map-muted"
                      zoomControl
                    >
                      <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} maxZoom={TILE_MAX_ZOOM} />
                      <MapAutoSize />
                      <BoundsFitter points={hotspots} />
                      <ZoomWatcher onZoom={setMapZoom} />
                      <FlyToController target={flyTarget} />

                      {showCorridor && corridorPath && (
                        <Polyline positions={corridorPath} pathOptions={{ color: corridorColor, opacity: selectedId != null ? 0.25 : 0.5, weight: 2.5 }} />
                      )}

                      <HeatLayer points={heat.points} options={ROUTE_HEAT_OPTIONS} visible={showHeat} />
                      {showGps && <GpsReadingsLayer readings={gps.readings} zoom={mapZoom} show={gpsShow} />}

                      {showHotspots && findings.map((f) => {
                        const c = f.cluster;
                        const hl = f.label;
                        const { kind, type } = markerKind(hl);
                        const outline = hotspotOutline(kind);
                        const selected = selectedId === c.cluster_id;
                        const dim = selectedId != null && !selected;
                        const st = capacityStatus(c.mean_load_factor_pct);
                        return (
                          <CircleMarker
                            key={`hs-${c.cluster_id}`}
                            center={markerPosition(c, "centroid_lat", "centroid_lon")}
                            /* Size carries distinct trips (never GPS points). */
                            radius={selected ? 12 : 6 + Math.min(6, Math.round(((f.trips ?? 1) / Math.max(dirTrips, 1)) * 6))}
                            pathOptions={{
                              fillColor: st.fill,
                              fillOpacity: dim ? 0.2 : showGps && !selected ? 0.3 : 0.85,
                              opacity: dim ? 0.35 : showGps && !selected ? 0.55 : 1,
                              color: selected ? "#ffffff" : "rgba(229,231,235,0.9)",
                              weight: selected ? 3 : outline.weight,
                              dashArray: selected ? null : outline.dashArray,
                            }}
                            eventHandlers={{
                              popupopen: () => setSelectedId(c.cluster_id),
                              popupclose: () => setSelectedId((id) => (id === c.cluster_id ? null : id)),
                            }}
                          >
                            <Tooltip direction="top" offset={[0, -8]}>
                              {hl.text} · {f.trips ?? "—"} of {dirTrips} trips · {st.label.toLowerCase()}
                            </Tooltip>
                            <Popup className="admin-map-popup" autoPanPaddingTopLeft={[10, 56]} autoPanPaddingBottomRight={[10, 10]}>
                              <div className="admin-map-popup-inner">
                                <div className="admin-map-popup-name">{hl.text}</div>
                                <div className="admin-map-popup-id">{type} · Stop area {c.cluster_id}</div>
                                <div style={{ fontSize: 12, color: "rgba(255,255,255,0.82)", lineHeight: 1.6 }}>
                                  {stopAreaSentence(f, dirTrips)}
                                  {f.vehicles != null && ` ${plural(f.vehicles, "vehicle")}, ${plural(f.visits ?? 0, "stop visit")}.`}
                                  {` Mean recorded occupancy during these stops ${fmtPct(c.mean_load_factor_pct)} of seats (${st.label.toLowerCase()}).`}
                                </div>
                                {f.caveats.map((t) => (
                                  <div key={t} style={{ fontSize: 11.5, color: "var(--rs-on-moderate)", marginTop: 4 }}>{t}</div>
                                ))}
                                <div style={{ fontSize: 11, color: "rgba(255,255,255,0.6)", marginTop: 6 }}>
                                  Stop area centre (mean of the stop visits) {Number(c.centroid_lat).toFixed(5)}, {Number(c.centroid_lon).toFixed(5)}
                                  {c.display_latitude != null
                                    ? (c.route_offset_m > 3 ? ` · marker drawn on the route ${Math.round(c.route_offset_m)} m away` : "")
                                    : (c.route_offset_m != null ? ` · ${Math.round(c.route_offset_m)} m from the route` : "")}
                                </div>
                                <div style={{
                                  marginTop: 8, paddingTop: 8, borderTop: "1px solid rgba(255,255,255,0.12)",
                                  fontSize: 11, lineHeight: 1.5, color: HOTSPOT_LABEL_TONE[hl.tone],
                                }}>
                                  {`${hl.detail}.`}
                                  {hl.alternative && ` Also close to ${hl.alternative}.`}
                                  {hl.contested && " Another stop area sits closer to this stop."}
                                </div>
                              </div>
                            </Popup>
                          </CircleMarker>
                        );
                      })}
                    </MapContainer>
                  </div>
                  {showGps ? (
                    <div className="tm-gpsbar" role="group" aria-label="GPS readings shown">
                      {GPS_QUALITY.map(({ key, label, color }) => (
                        <button key={key} type="button" className="rs-chip" aria-pressed={gpsShow[key]}
                          onClick={() => setGpsShow((g) => ({ ...g, [key]: !g[key] }))}>
                          <span className="rs-legend-dot" style={{ background: color }} aria-hidden="true" />
                          {label} {gps.counts[key].toLocaleString()}
                        </button>
                      ))}
                      <span className="tm-gpsbar-note">
                        {gps.loading ? "Loading GPS readings…"
                          : `${gps.readings.length.toLocaleString()} of ${gps.total.toLocaleString()} readings from ${plural(gps.trips, "trip")}`
                            + (gps.readings.length < gps.total ? " (evenly sampled)" : "")
                            + (gps.capped ? ` · newest ${READINGS_MAX_TRIPS} trips only` : "")
                            + (mapZoom < ACCURACY_RING_ZOOM ? " · zoom in for accuracy circles" : " · circle = reported accuracy")}
                        {gps.error && ` · ${gps.error}`}
                      </span>
                    </div>
                  ) : (
                  <div className="rs-legend-row" role="group" aria-label="Map legend">
                    {OCCUPANCY_BANDS.map(({ pct, band }) => (
                      <span key={pct}>
                        <span className="rs-legend-dot" style={{ background: capacityStatus(pct).fill }} aria-hidden="true" />
                        {band}
                      </span>
                    ))}
                    <span><span className="rs-legend-line" style={{ background: corridorColor }} aria-hidden="true" />Route</span>
                  </div>
                  )}
                  {findings.length === 0 && (
                    <p className="rs-card-note" style={{ marginTop: 8 }}>No repeated stop areas were found for these trips.</p>
                  )}
                </>
              )}
            </TabPanel>
          )}

          {tab === "findings" && (
            <TabPanel id="findings">
              <div className="rs-toolbar">
                <Segmented label="Show" value={kind} onChange={setKind} options={[
                  { id: "all", label: "All", count: findings.length },
                  { id: "verified", label: "Verified", count: verifiedCount },
                  { id: "inferred", label: "Inferred", count: findings.length - verifiedCount },
                ]} />
                <label className="rs-sr" htmlFor="hs-sort">Order</label>
                <select id="hs-sort" className="rs-select" value={sort} onChange={(e) => setSort(e.target.value)}>
                  <option value="trips">Most trips</option>
                  <option value="load">Fullest</option>
                </select>
                <button type="button" className="rs-btn" onClick={exportCsv} disabled={!a.data}
                  title={a.data ? undefined : "Available once stop areas are computed"}>
                  CSV
                </button>
              </div>
              {a.error ? (
                <p className="rs-thin" role="alert" style={{ whiteSpace: "normal" }}>
                  Stop areas were not computed: {a.error} The Time windows tab is unaffected.
                </p>
              ) : mapLoading ? (
                <p className="rs-muted">Finding stop areas…</p>
              ) : findings.length === 0 ? (
                <p className="rs-muted">No repeated stop areas were found for these trips.</p>
              ) : listed.length === 0 ? (
                <p className="rs-muted">None of this kind.</p>
              ) : (
                <>
                  <p className="rs-card-note">
                    Bar: share of the {dirTrips} trips that stopped there. Number colour: mean load. Tap a row for details.
                  </p>
                  <StopAreaRows findings={listed} dirTrips={dirTrips} onShow={(f) => showOnMap(f.cluster)} />
                </>
              )}
            </TabPanel>
          )}

          {tab === "occupancy" && (
            <TabPanel id="occupancy">
              {trip && (
                <p className="rs-card-note" role="note">
                  Historical occupancy uses every eligible trip of the chosen days, not only the trip picked above.
                </p>
              )}
              <OccupancyHeatmap direction={direction} days={all.data?.available_days ?? []}
                daysLoading={all.loading} token={token} />
            </TabPanel>
          )}

          {tab === "windows" && (
            <TabPanel id="windows">
              <WindowCards summary={summary} direction={direction} stretches={a.data?.crowded_stretches} />
              <p className="rs-card-note" style={{ marginTop: 8 }}>
                Manila time. A window with fewer than 3 trips describes those trips only.
              </p>
            </TabPanel>
          )}
        </>
      )}
    </div>
  );
}
