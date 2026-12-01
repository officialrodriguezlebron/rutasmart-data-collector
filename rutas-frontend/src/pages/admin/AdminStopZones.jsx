import { useState, useEffect, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { MapContainer, TileLayer, CircleMarker, Polyline, Tooltip, useMap } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import StopZonePublishPreview from "../../components/StopZonePublishPreview";
import { getPublishedStops } from "../../services/api";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../../config/basemap";
import { useRouteLine } from "../../components/map/useRouteLine";
import { ROUTE_CENTER } from "../../data/routeGeometry";
import { hotspotLabel, phtDateStr, zoneDisplayName } from "../../utils/adminFormatters";
import { markerPosition } from "../../utils/mapPresentation";
import {
  DIRECTIONS, DIRECTION_LABEL, fmtDay, plural, windowLabel, daysBetween, MAX_DAYS,
  stopAreaFindings, stopAreaLabel, MIN_TRIPS_FOR_FINDING,
} from "../../utils/serviceScope";
import {
  EmptyState, ErrorState, SkeletonMetrics, capacityStatus, useStopAreas, LoadValue,
  Tabs, TabPanel, DirectionSwitch, MapAutoSize, useRefresh, useSummary, useFitHeight,
} from "../../components/admin";
import "../AdminDashboard.css";

/**
 * Stop Zones: "Where are repeatable stop areas?"
 *
 * A stop area is a group of nearby recorded stop locations (a DBSCAN cluster
 * of slow or stationary GPS readings) for ALL eligible trips of the chosen
 * days, one direction at a time. It is not a confirmed official stop and not
 * proof of passenger demand.
 *
 * Three tabs:
 *   Dates & map  every recorded service day with its trip count (all days by
 *                default; tap one day, or two to include the days between),
 *                then the map;
 *   Stop areas   the areas at verified stops and the inferred ones;
 *   Published    what the public passenger map shows, and the reviewed
 *                publish flow (StopZonePublishPreview), which runs its own
 *                detection over all completed trips per direction.
 */

const ROUTE_ID = "MR-001";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Fit the map to the stop areas; fly to one when it is picked from a list. */
function FitView({ points, focus }) {
  const map = useMap();
  useEffect(() => {
    if (focus) { map.flyTo(focus, 16, { duration: 0.8 }); return; }
    if (points.length >= 2) map.fitBounds(L.latLngBounds(points), { padding: [32, 32] });
  }, [map, points, focus]);
  return null;
}

function PublishedZones({ direction, token }) {
  const [state, setState] = useState({ key: null, data: null, error: null });
  const key = `${direction}|${token}`;
  useEffect(() => {
    let cancelled = false;
    getPublishedStops(ROUTE_ID, direction)
      .then((r) => { if (!cancelled) setState({ key, data: r.data, error: null }); })
      .catch(() => { if (!cancelled) setState({ key, data: null, error: "Published stop zones could not be loaded." }); });
    return () => { cancelled = true; };
  }, [direction, key]);
  if (state.key !== key) return <p className="rs-muted">Loading published stop zones…</p>;
  if (state.error) return <p className="rs-muted">{state.error}</p>;
  const d = state.data;
  if (!d?.published) return <p className="rs-muted">No stop zones are published for {DIRECTION_LABEL[direction]} yet.</p>;
  return (
    <>
      <p className="rs-card-note">
        {plural(d.stop_zones.length, "zone")} on the passenger map, published {phtDateStr(d.published_at)} from{" "}
        {plural(d.trips_analyzed, "trip")}.
      </p>
      <ol className="rs-list">
        {d.stop_zones.map((z) => (
          <li key={z.cluster_id} className="rs-item">
            <div className="rs-item-top">
              <span style={{ fontWeight: 650, color: "var(--rs-text)" }}>{z.rank}. {zoneDisplayName(z.name)}</span>
            </div>
            <p className="rs-item-meta">Mean load <LoadValue pct={z.load_factor_pct} /></p>
          </li>
        ))}
      </ol>
    </>
  );
}

function AreaList({ rows, dirTrips, onPick }) {
  return (
    <ol className="rs-list">
      {rows.map((f) => (
        <li key={f.cluster.cluster_id} className="rs-item">
          <button type="button" className="rs-item-name" onClick={() => onPick(f)}
            aria-label={`Show ${f.label.text} on the map`}>{f.label.text}</button>
          <p className="rs-item-meta">
            <b>{f.trips ?? "—"} of {dirTrips} trips</b>
            {f.vehicles != null && ` · ${plural(f.vehicles, "vehicle")}`}
            {f.visits != null && ` · ${plural(f.visits, "stop visit")}`}
          </p>
          <p className="rs-item-meta">
            {f.topWindow ? `Mostly ${windowLabel(f.topWindow.name)} · ` : ""}mean load <LoadValue pct={f.meanLoad} />
          </p>
          {f.caveats.length > 0 && <p className="rs-item-note">{f.caveats[0]}</p>}
        </li>
      ))}
    </ol>
  );
}

export default function AdminStopZones() {
  const [params, setParams] = useSearchParams();
  const [token, reload] = useRefresh();
  const [tab, setTab] = useState("map");
  const [showPreview, setShowPreview] = useState(false);
  const [published, setPublished] = useState(null);
  const [pubToken, setPubToken] = useState(0);
  const [focus, setFocus] = useState(null);
  const [hint, setHint] = useState(null);
  const [mapRef, mapHeight] = useFitHeight(40, 280);

  const from = DATE_RE.test(params.get("from") ?? "") ? params.get("from") : null;
  const to = DATE_RE.test(params.get("to") ?? "") && from && params.get("to") >= from ? params.get("to") : from;
  const direction = DIRECTIONS.includes(params.get("dir")) ? params.get("dir") : "MALANDAY-RECTO";

  // Every recorded service day (completed trips), newest first.
  const all = useSummary({ allDays: true, direction: "ALL" }, token);
  const days = all.data?.available_days ?? [];

  const scope = useMemo(() => (from ? { dateFrom: from, dateTo: to } : { allDays: true }), [from, to]);
  const s = useSummary({ ...scope, direction }, token);
  const summary = s.data;

  const setQuery = (next) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) { if (v) p.set(k, v); else p.delete(k); }
    setParams(p, { replace: true });
  };
  /** Tap a day for that day alone; with one day chosen, tap another to include the days between. */
  const pickDay = (d) => {
    setFocus(null);
    if (from && from === to && d !== from) {
      const [x, y] = d < from ? [d, from] : [from, d];
      if (daysBetween(x, y) <= MAX_DAYS) { setHint(null); setQuery({ from: x, to: y }); return; }
      setHint(`A range can cover at most ${MAX_DAYS} days. Showing ${fmtDay(d)} only.`);
    } else setHint(null);
    setQuery({ from: d, to: d });
  };
  const inRange = (d) => Boolean(from) && d >= from && d <= to;

  // Every eligible trip of this direction in the scope (GET /analytics/stop-areas).
  const a = useStopAreas(scope, direction, token);
  const summaryTrips = summary?.by_direction?.[direction]?.trips ?? 0;
  const dirTrips = a.coverage?.eligible_trips ?? summaryTrips;
  const routeLine = useRouteLine(direction);

  const findings = useMemo(() => stopAreaFindings(a.areas, {
    directionTrips: dirTrips,
    labelOf: (c) => stopAreaLabel(hotspotLabel(c.canonical_stop_match, c)),
  }), [a.areas, dirTrips]);
  const verified = findings.filter((f) => f.verified);
  const inferred = findings.filter((f) => !f.verified);
  const pick = (f) => { setFocus(f); setTab("map"); };
  const points = useMemo(() => findings.map((f) => markerPosition(f.cluster, "centroid_lat", "centroid_lon")), [findings]);
  const focusPos = useMemo(() => (focus ? markerPosition(focus.cluster, "centroid_lat", "centroid_lon") : null), [focus]);

  const rangeText = !from ? "All dates" : from === to ? fmtDay(from) : `${fmtDay(from)} to ${fmtDay(to)}`;
  const error = all.error || s.error;

  return (
    <div className="rs-app">
      <div className="rs-app-head">
        <h1>Stop Zones</h1>
        <button type="button" className="rs-btn" onClick={() => { reload(); setPubToken((n) => n + 1); }}
          disabled={s.loading}>
          {s.loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      {published && (
        <div className="rs-provenance" role="status"
          style={{ borderLeftColor: "var(--rs-fill-normal)", background: "rgba(48,209,88,0.07)", borderColor: "rgba(48,209,88,0.34)" }}>
          <div className="rs-provenance-body">{published}</div>
        </div>
      )}

      <Tabs label="Stop Zones views" value={tab} onChange={setTab} tabs={[
        { id: "map", label: "Dates & map" },
        { id: "areas", label: "Stop areas", count: a.data ? findings.length : null },
        { id: "published", label: "Published" },
      ]} />

      {tab === "map" && (
        <TabPanel id="map">
          <div className="rs-card rs-card--tight">
            <h2 className="rs-card-title">Which days?</h2>
            <p className="rs-card-note">Days with recorded trips. Tap a day, then another to include the days between.</p>
            {all.loading ? <p className="rs-muted">Loading recorded days…</p> : (
              <div className="rs-days" role="group" aria-label="Recorded service days">
                <button type="button" className="rs-day" aria-pressed={!from}
                  onClick={() => { setHint(null); setFocus(null); setQuery({ from: null, to: null }); }}>
                  All dates
                  <small>{plural(days.reduce((n, d) => n + d.trips, 0), "trip")}</small>
                </button>
                {days.map((d) => (
                  <button key={d.date} type="button" className="rs-day" aria-pressed={inRange(d.date)}
                    onClick={() => pickDay(d.date)}>
                    {fmtDay(d.date)}
                    <small>{plural(d.trips, "trip")}</small>
                  </button>
                ))}
              </div>
            )}
            {hint && <p className="rs-item-note" role="status">{hint}</p>}
            <div style={{ marginTop: 10 }}>
              <DirectionSwitch value={direction} onChange={(d) => { setFocus(null); setQuery({ dir: d }); }} />
            </div>
          </div>

          <p className="rs-app-line" role="status" aria-live="polite">
            <strong>{rangeText} · {DIRECTION_LABEL[direction]}</strong>
            {summary && ` · ${plural(dirTrips, "eligible trip")}`}
            {a.data && ` · ${plural(findings.length, "stop area")}, ${findings.filter((f) => f.strong).length} seen on ${MIN_TRIPS_FOR_FINDING}+ trips`}
          </p>

          {error && <ErrorState title="Summary unavailable" body={error} onRetry={reload} />}
          {all.data && days.length === 0 && (
            <EmptyState title="No completed trips recorded yet" body="Stop areas appear after conductors complete trip recordings." />
          )}
          {s.loading && !error && <SkeletonMetrics count={3} />}
          {summary && dirTrips === 0 && days.length > 0 && (
            <EmptyState
              title={`No recorded trips · ${DIRECTION_LABEL[direction]}`}
              body="No eligible completed trips in this direction on these days, so there are no stop areas to show."
            />
          )}

          {summary && dirTrips > 0 && (
            <>
              {a.error && <ErrorState title="Stop areas unavailable" body={a.error} onRetry={reload} />}
              {a.loading && <div className="admin-loading rs-app-map">Finding stop areas…</div>}
              {a.data && (
                <>
                  <div className="rs-app-map" ref={mapRef} style={mapHeight ? { height: mapHeight } : undefined}>
                    <MapContainer key={direction} center={ROUTE_CENTER} zoom={12} zoomControl>
                      <MapAutoSize />
                      <FitView points={points} focus={focusPos} />
                      <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} maxZoom={TILE_MAX_ZOOM} />
                      {routeLine && <Polyline positions={routeLine} pathOptions={{ color: "#42a5f5", opacity: 0.5, weight: 2.5 }} />}
                      {findings.map((f) => (
                        <CircleMarker
                          key={f.cluster.cluster_id}
                          center={markerPosition(f.cluster, "centroid_lat", "centroid_lon")}
                          radius={6 + Math.min(6, Math.round(((f.trips ?? 1) / Math.max(dirTrips, 1)) * 6))}
                          pathOptions={{
                            fillColor: capacityStatus(f.meanLoad).fill, fillOpacity: 0.85,
                            color: "rgba(229,231,235,0.9)", weight: f.verified ? 2 : 1.5,
                            dashArray: f.verified ? null : "3 3",
                          }}
                        >
                          <Tooltip direction="top">{f.label.text} · {f.trips ?? "—"} of {dirTrips} trips · {capacityStatus(f.meanLoad).label.toLowerCase()}</Tooltip>
                        </CircleMarker>
                      ))}
                    </MapContainer>
                  </div>
                  <div className="rs-legend-row" aria-label="Map legend">
                    {[[50, "Below 90% of seats"], [95, "90–100%"], [110, "Above 100%"]].map(([pct, t]) => (
                      <span key={pct}><span className="rs-legend-dot" style={{ background: capacityStatus(pct).fill }} aria-hidden="true" />{t}</span>
                    ))}
                    <span><span className="rs-legend-ring" aria-hidden="true" />Verified stop</span>
                    <span><span className="rs-legend-ring rs-legend-ring--dashed" aria-hidden="true" />Inferred</span>
                  </div>
                </>
              )}
            </>
          )}
        </TabPanel>
      )}

      {tab === "areas" && (
        <TabPanel id="areas">
          <p className="rs-app-line"><strong>{rangeText} · {DIRECTION_LABEL[direction]}</strong>{summary && ` · ${plural(dirTrips, "eligible trip")}`}</p>
          {a.error && <ErrorState title="Stop areas unavailable" body={a.error} onRetry={reload} />}
          {(a.loading || s.loading) && !a.error && <SkeletonMetrics count={3} />}
          {summary && dirTrips === 0 && <p className="rs-muted">No eligible trips in this direction on these days.</p>}
          {a.data && (
            <>
              <h2 className="rs-card-title">At verified stops <span className="rs-tab-count">{verified.length}</span></h2>
              {verified.length === 0
                ? <p className="rs-muted">None of these stop areas sits at a verified stop.</p>
                : <AreaList rows={verified} dirTrips={dirTrips} onPick={pick} />}

              <h2 className="rs-card-title" style={{ marginTop: 16 }}>Inferred stop areas <span className="rs-tab-count">{inferred.length}</span></h2>
              <p className="rs-card-note">Not at a verified stop: an informal stop, a terminal queue or traffic. Check on the route before acting.</p>
              {inferred.length === 0
                ? <p className="rs-muted">No inferred stop areas.</p>
                : <AreaList rows={inferred} dirTrips={dirTrips} onPick={pick} />}
            </>
          )}
        </TabPanel>
      )}

      {tab === "published" && (
        <TabPanel id="published">
          <div className="rs-card">
            <div className="rs-row" style={{ justifyContent: "space-between" }}>
              <h2 className="rs-card-title" style={{ margin: 0 }}>Passenger map · {DIRECTION_LABEL[direction]}</h2>
              <button type="button" className="rs-btn rs-btn--primary" onClick={() => setShowPreview(true)}>
                Review and publish
              </button>
            </div>
            <div style={{ marginTop: 10 }}>
              <DirectionSwitch value={direction} onChange={(d) => setQuery({ dir: d })} />
            </div>
          </div>
          <PublishedZones direction={direction} token={pubToken} />
        </TabPanel>
      )}

      {showPreview && (
        <StopZonePublishPreview
          routeId={ROUTE_ID}
          onClose={() => setShowPreview(false)}
          onSuccess={() => {
            setPublished("Stop zones published. The public passenger map now shows them.");
            setPubToken((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
