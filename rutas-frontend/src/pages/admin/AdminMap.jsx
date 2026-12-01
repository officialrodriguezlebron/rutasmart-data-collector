import { useState, useEffect, useMemo } from "react";
import { Link } from "react-router-dom";
import { MapContainer, TileLayer, CircleMarker, Polyline, Popup, Tooltip, useMap, useMapEvents } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../../config/basemap";
import { useRouteLine } from "../../components/map/useRouteLine";
import { ROUTE_CENTER } from "../../data/routeGeometry";
import { hotspotLabel, HOTSPOT_LABEL_TONE } from "../../utils/adminFormatters";
import { LEGEND_SWATCH, ROUTE_HEAT_OPTIONS, hotspotOutline, markerKind, markerPosition, segmentHeat } from "../../utils/mapPresentation";
import {
  DIRECTION_LABEL, fmtPct, plural, windowLabel, isSingleDay, scopedPath,
  stopAreaFindings, stopAreaLabel, stopAreaSentence, stopAreaFollowUp, describeScope, TIME_WINDOWS,
} from "../../utils/serviceScope";
import { downloadCsv } from "../../utils/csv";
import HeatLayer from "../../components/map/HeatLayer";
import MapLegend from "../../components/map/MapLegend";
import {
  SectionHeader, EmptyState, ErrorState, capacityStatus,
  ScopeBar, useServiceScope, useStopAreas, WindowTable, DailyTable, HowCalculated, LoadValue,
} from "../../components/admin";
import "../AdminDashboard.css";
import "./AdminMap.css";

/**
 * Demand Hotspots: "Where and when should I investigate service?"
 *
 * Scope: ALL eligible completed trips of the selected service day(s) in one
 * direction (the two sides of the road stop at different places, so stop
 * areas are never merged across directions). The default is the latest
 * service day with completed trips. A multi-day range is shown day by day
 * and labelled as combined; it is never called "a day".
 *
 * What is measured, and what is not
 * ---------------------------------
 * The app records the passenger count aboard, not boardings or alightings.
 * So this page shows two honest proxies and labels them as such:
 *   - time windows: reading-weighted mean occupancy as % of seats
 *     (GET /analytics/service-summary, shared with Overview);
 *   - stop areas: places where vehicles of distinct trips stopped, over
 *     EVERY eligible trip of the direction in the scope
 *     (GET /analytics/stop-areas), ranked by distinct trips, never readings.
 * The route heat comes from the same stop-areas response, so the map,
 * the list and the findings all describe the same trips.
 * Marker colour is the stop area's mean occupancy band against seated
 * capacity, never a "demand tier": the old Normal / Moderate / High /
 * Critical tiers classified each reading's occupancy, which is not a demand
 * distribution.
 */

delete L.Icon.Default.prototype._getIconUrl;

/** Occupancy bands for the marker colour (the shared capacityStatus scale). */
const OCCUPANCY_BANDS = [
  { pct: 50,  band: "below 90% of seats" },
  { pct: 95,  band: "90–100% of seats" },
  { pct: 110, band: "above 100% of seats" },
];

function BoundsFitter({ points }) {
  const map = useMap();
  useEffect(() => {
    if (points.length < 2) return;
    map.fitBounds(L.latLngBounds(points.map((c) => [c.centroid_lat, c.centroid_lon])), { padding: [48, 48] });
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

export default function AdminMap() {
  const { scope, setScope, availableDays, summary, error, loading: sumLoading, noDays, reload, token } =
    useServiceScope({ allowAll: false, defaultDirection: "MALANDAY-RECTO" });
  const direction = scope.direction;

  const [flyTarget, setFlyTarget] = useState(null);
  const [showHeat, setShowHeat] = useState(true);
  const [showHotspots, setShowHotspots] = useState(true);
  const [showCorridor, setShowCorridor] = useState(true);
  const [selectedId, setSelectedId] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [mapZoom, setMapZoom] = useState(13);

  // Stop areas + heat for EVERY eligible trip of this direction in the scope.
  const a = useStopAreas(scope, direction, token);
  const summaryTrips = summary?.by_direction?.[direction]?.trips ?? 0;
  // The denominator is the stop-area run's own eligible-trip count (same rule
  // as the summary); if data changed between the two requests they can differ.
  const dirTrips = a.coverage?.eligible_trips ?? summaryTrips;
  const countsDiffer = a.coverage && a.coverage.eligible_trips !== summaryTrips;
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

  const PREVIEW_ROWS = 6;
  const shown = expanded ? findings : findings.slice(0, PREVIEW_ROWS);
  const multiDay = summary && summary.scope.service_days.length > 1;

  const exportCsv = () => {
    const scopeText = describeScope(scope);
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
    downloadCsv(`rutasmart_hotspots_${scope.dateFrom}_${scope.dateTo}_${direction}.csv`, rows);
  };

  const mapLoading = a.loading;

  return (
    <div className="admin-map-page">
      <div className="admin-map-head">
        <h1>Demand Hotspots</h1>
        <p className="admin-map-subtitle">
          Where and when to investigate service: time windows by occupancy, and the places
          vehicles of different trips stopped. Every eligible completed trip in the selected days is included.
        </p>
        <ScopeBar
          scope={scope} setScope={setScope} availableDays={availableDays} summary={summary}
          allowAll={false} onRefresh={reload} refreshing={sumLoading}
        />
      </div>

      <div className="admin-map-content">
        {error && <ErrorState title="Summary unavailable" body={error} onRetry={reload} />}
        {noDays && <EmptyState title="No completed trips recorded yet" body="Hotspots appear after conductors complete trip recordings." />}
        {summary && dirTrips === 0 && (
          <EmptyState
            title={`No recorded trips · ${DIRECTION_LABEL[direction]}`}
            body="No eligible completed trips in this direction for these days. That means no data, not zero demand."
          />
        )}
      </div>

      {summary && dirTrips > 0 && (
        <>
          <div className="admin-map-body">
            <div className="admin-map-wrap">
              {mapLoading ? (
                <div className="admin-loading" style={{ minHeight: 380 }}>Finding stop areas…</div>
              ) : a.error ? (
                <div className="admin-map-content"><ErrorState title="Stop areas unavailable" body={a.error} onRetry={reload} /></div>
              ) : (
                <>
                  <div className="admin-map-layers" role="group" aria-label="Map layers">
                    {[
                      ["Occupancy along route", showHeat, setShowHeat],
                      ["Stop areas", showHotspots, setShowHotspots],
                      ["Route line", showCorridor, setShowCorridor],
                    ].map(([label, on, set]) => (
                      <button key={label} type="button" aria-pressed={on}
                        className={`admin-map-layer${on ? " is-on" : ""}`} onClick={() => set(!on)}>
                        {label}
                      </button>
                    ))}
                  </div>
                  <MapContainer
                    key={direction}
                    center={ROUTE_CENTER}
                    zoom={13}
                    style={{ width: "100%" }}
                    className="admin-map-muted"
                    zoomControl
                  >
                    <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} maxZoom={TILE_MAX_ZOOM} />
                    <BoundsFitter points={hotspots} />
                    <ZoomWatcher onZoom={setMapZoom} />
                    <FlyToController target={flyTarget} />

                    {showCorridor && corridorPath && (
                      <Polyline positions={corridorPath} pathOptions={{ color: corridorColor, opacity: selectedId != null ? 0.25 : 0.5, weight: 2.5 }} />
                    )}

                    <HeatLayer points={heat.points} options={ROUTE_HEAT_OPTIONS} visible={showHeat} />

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
                            fillOpacity: dim ? 0.2 : 0.85,
                            opacity: dim ? 0.35 : 1,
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
                          <Popup className="admin-map-popup">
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

                  <div className="admin-map-legend" role="group" aria-label="Map legend">
                    <div className="admin-map-legend-title">Stop area colour: mean occupancy there (% of seats)</div>
                    <div className="admin-map-legend-items">
                      {OCCUPANCY_BANDS.map(({ pct, band }) => {
                        const st = capacityStatus(pct);
                        return (
                          <span className="admin-map-legend-item" key={st.key}>
                            <span className="admin-map-legend-dot" style={{ background: st.fill }} aria-hidden="true" />
                            <span>{st.label}<span className="admin-map-legend-band"> · {band}</span></span>
                          </span>
                        );
                      })}
                      <span className="admin-map-legend-item">
                        <span className="admin-map-legend-line" style={{ background: corridorColor }} aria-hidden="true" />
                        <span>Route line</span>
                      </span>
                    </div>
                    <p className="admin-map-legend-note">
                      Marker size: share of the {dirTrips} eligible trips that stopped there (larger = more).
                      Colour band is also written in each marker's tooltip and popup and in the list. A stop
                      area is where vehicles stopped, not a counted boarding point.
                    </p>
                    <MapLegend
                      className="rs-maplegend--inline"
                      heat={showHeat ? "route" : null}
                      range={showHeat ? heat : null}
                      items={[
                        { key: "named", label: "Named by a verified stop (solid outline)", swatch: LEGEND_SWATCH.named },
                        { key: "fallback", label: "Inferred location — verify on route (dashed outline)", swatch: LEGEND_SWATCH.fallback },
                      ]}
                    />
                  </div>
                </>
              )}
            </div>

            <aside className="admin-map-panel" aria-label="Stop areas">
              <div className="admin-map-scope">
                <div className="admin-map-scope-dir" style={{ color: corridorColor }}>{DIRECTION_LABEL[direction]}</div>
                <div className="admin-map-scope-sub">
                  {plural(dirTrips, "eligible trip")} · {plural(dirStats?.vehicles ?? 0, "vehicle")} ·{" "}
                  {(dirStats?.readings ?? 0).toLocaleString()} readings
                  {multiDay ? ` · ${summary.scope.service_days.length} service days combined` : ""}
                </div>
                {a.coverage && (
                  <div className="admin-map-scope-note">
                    Stop areas and route colour include {a.coverage.trips_included === 1 ? "the one eligible trip" : `all ${a.coverage.trips_included} eligible trips`}.
                  </div>
                )}
                {countsDiffer && (
                  <div className="admin-map-scope-note" role="note">
                    Trip counts changed between requests (new data?). Use Refresh.
                  </div>
                )}
              </div>
              <div className="admin-map-zone-list">
                <h2 className="admin-map-list-title">Stop areas, by trips that stopped</h2>
                {a.error ? (
                  /* A refused or failed request is NOT "no stop areas". */
                  <p className="admin-map-list-empty" role="alert">Stop areas not computed: {a.error}</p>
                ) : mapLoading ? (
                  <p className="admin-map-list-empty">Finding stop areas…</p>
                ) : findings.length === 0 ? (
                  <p className="admin-map-list-empty">No repeated stop areas were found for these trips.</p>
                ) : (
                  <div className="admin-map-rows">
                    {shown.map((f) => {
                      const c = f.cluster;
                      return (
                        <button
                          key={`hsrow-${c.cluster_id}`}
                          type="button"
                          onClick={() => setFlyTarget({ lat: c.centroid_lat, lon: c.centroid_lon, tick: Date.now() })}
                          className="admin-map-row"
                          aria-label={`Show ${f.label.text} on the map: ${f.trips ?? "unknown"} of ${dirTrips} trips stopped here`}
                        >
                          <span className="admin-map-row-dot" style={{ background: capacityStatus(c.mean_load_factor_pct).fill }} aria-hidden="true" />
                          <span className="admin-map-row-name">
                            <span className="admin-map-row-kind admin-map-row-fieldstop" style={{ color: HOTSPOT_LABEL_TONE[f.label.tone] }}>
                              {f.label.text}
                            </span>
                            <span className="admin-map-row-peak">
                              {f.trips ?? "—"} of {dirTrips} trips{f.topWindow ? ` · mostly ${f.topWindow.name}` : ""}
                            </span>
                          </span>
                          <span className="admin-map-row-plain">{fmtPct(c.mean_load_factor_pct)} of seats</span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {findings.length > PREVIEW_ROWS && (
                  <button type="button" className="admin-map-more" onClick={() => setExpanded((v) => !v)}>
                    {expanded ? `Show top ${PREVIEW_ROWS} only` : `View all ${findings.length} stop areas`}
                  </button>
                )}
              </div>
            </aside>
          </div>

          <div className="admin-map-content">
            <SectionHeader
              title="Findings"
              note={`Stop areas ranked by distinct trips that stopped there, out of ${dirTrips} eligible trips · ${describeScope(scope)}`}
              actions={
                <button type="button" className="rs-btn" onClick={exportCsv} disabled={!a.data}
                  title={a.data ? undefined : "Available once stop areas are computed for this selection"}>
                  Download CSV
                </button>
              }
            />
            {a.error ? (
              <p className="rs-thin" role="alert" style={{ whiteSpace: "normal" }}>
                Stop areas were not computed for this selection: {a.error} The time windows below are unaffected.
              </p>
            ) : mapLoading ? (
              <p className="rs-muted">Finding stop areas…</p>
            ) : findings.length === 0 ? (
              <p className="rs-muted">No repeated stop areas were found for these trips.</p>
            ) : (
              <ol className="rs-findings">
                {findings.slice(0, 8).map((f, i) => (
                  <li key={f.cluster.cluster_id} className="rs-finding">
                    <div className="rs-finding-top">
                      <span className="rs-finding-rank">#{i + 1}</span>
                      <button type="button" className="rs-finding-name"
                        onClick={() => setFlyTarget({ lat: f.cluster.centroid_lat, lon: f.cluster.centroid_lon, tick: Date.now() })}>
                        {f.label.text}
                      </button>
                      <span className={`rs-finding-kind${f.verified ? "" : " rs-finding-kind--inferred"}`}>
                        {f.verified ? "Verified stop" : "Inferred location"}
                      </span>
                    </div>
                    <p>{stopAreaSentence(f, dirTrips)}</p>
                    <p className="rs-finding-facts">
                      {f.vehicles != null ? `${plural(f.vehicles, "vehicle")} · ` : ""}
                      {f.visits != null ? `${plural(f.visits, "stop visit")} · ` : ""}
                      {f.readings.toLocaleString()} GPS readings · mean occupancy <LoadValue pct={f.meanLoad} />
                    </p>
                    {f.caveats.map((t) => <p key={t} className="rs-finding-caveat">{t}</p>)}
                    <p><b>Possible follow-up:</b> {stopAreaFollowUp(f)}</p>
                  </li>
                ))}
              </ol>
            )}

            <SectionHeader
              title="Time windows"
              note={`Mean occupancy by window, ${DIRECTION_LABEL[direction]}${multiDay ? `, ${summary.scope.service_days.length} days combined` : ""}. Manila time.`}
            />
            <div className="rs-panel rs-panel--flush">
              <WindowTable summary={summary} directions={[direction]} />
            </div>
            <p className="rs-scope-rule" style={{ marginTop: 8 }}>
              Windows: {TIME_WINDOWS.map((w) => `${w.name} ${w.range}`).join(" · ")}.
              A window with readings from fewer than 3 trips describes those trips only.
            </p>

            {multiDay && (
              <>
                <SectionHeader
                  title="Day by day"
                  note="Each service day separately, so a busy day is not hidden in the combined figures."
                />
                <div className="rs-panel rs-panel--flush"><DailyTable summary={summary} /></div>
              </>
            )}
            {!multiDay && isSingleDay(scope) && (
              <p className="rs-scope-rule" style={{ marginTop: 12 }}>
                One service day. Choose “Date range” above to compare days.{" "}
                <Link className="rs-attn-link" to={scopedPath("/admin/stop-zones", scope)}>Stop area details on Stop Zones →</Link>
              </p>
            )}

            <HowCalculated keys={["eligibility", "serviceDay", "reading", "occupancy", "loadFactor", "aggregation", "windows", "stopArea"]} />
          </div>
        </>
      )}
    </div>
  );
}
