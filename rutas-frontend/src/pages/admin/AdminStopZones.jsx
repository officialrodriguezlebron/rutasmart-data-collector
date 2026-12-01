import { useState, useEffect, useMemo } from "react";
import { Link } from "react-router-dom";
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
  DIRECTION_LABEL, fmtPct, plural, windowLabel, describeScope, scopedPath,
  stopAreaFindings, stopAreaLabel, MIN_TRIPS_FOR_FINDING,
} from "../../utils/serviceScope";
import {
  AdminPageHeader, SectionHeader, EmptyState, ErrorState, SkeletonMetrics, capacityStatus,
  ScopeBar, useServiceScope, useStopAreas, HowCalculated, LoadValue,
} from "../../components/admin";
import "../AdminDashboard.css";

/**
 * Stop Zones: "Where are repeatable stop areas?"
 *
 * A stop area is a group of nearby recorded stop locations (a DBSCAN cluster
 * of slow or stationary GPS readings) for ALL eligible trips of the selected
 * service day(s), one direction at a time. It is not a confirmed official
 * stop and not proof of passenger demand.
 *
 * Shown per area: name (verified stop, "Near <stop>", road, or the stable
 * centroid label — all from hotspotLabel, the same as Demand Hotspots),
 * distinct supporting trips, distinct visits, GPS readings (kept apart:
 * a parked vehicle logs a reading every few seconds), the window most trips
 * stopped in, and mean occupancy. Verified-stop areas are listed apart from
 * inferred ones.
 *
 * Research diagnostics (silhouette, Davies–Bouldin, DBSCAN parameters,
 * precision/recall against ground truth) are no longer part of the
 * inspector view. The evaluation they came from was a single-trip run and
 * is not generalised here.
 *
 * Publishing to the public passenger map is unchanged
 * (StopZonePublishPreview). It runs its own detection over all completed
 * trips per direction with stricter settings, and the page says so, so the
 * published list is never mistaken for this day's stop areas.
 */

const ROUTE_ID = "MR-001";

/** Fit the map to the stop areas; fly to one when it is picked from a table. */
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
      <p className="rs-scope-rule">
        {plural(d.stop_zones.length, "zone")} on the passenger map for {DIRECTION_LABEL[direction]}, published{" "}
        {phtDateStr(d.published_at)} from {plural(d.trips_analyzed, "trip")} (all completed trips at the time).
      </p>
      <div className="rs-tablewrap">
        <table className="rs-table rs-table--readable">
          <caption className="rs-sr">Published stop zones</caption>
          <thead><tr><th scope="col">#</th><th scope="col">Zone</th><th scope="col">Mean load (% of seats)</th></tr></thead>
          <tbody>
            {d.stop_zones.map((z) => (
              <tr key={z.cluster_id}>
                <td data-label="#" className="rs-rank">{z.rank}</td>
                <td data-label="Zone">{zoneDisplayName(z.name)}</td>
                <td data-label="Mean load"><LoadValue pct={z.load_factor_pct} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function AreaTable({ rows, dirTrips, onPick, caption }) {
  return (
    <div className="rs-tablewrap">
      <table className="rs-table rs-table--readable">
        <caption className="rs-sr">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Stop area</th>
            <th scope="col" className="rs-num">Trips that stopped</th>
            <th scope="col" className="rs-num">Vehicles</th>
            <th scope="col" className="rs-num">Stop visits</th>
            <th scope="col" className="rs-num">GPS readings</th>
            <th scope="col">Most common window</th>
            <th scope="col">Mean load (% of seats)</th>
            <th scope="col">Location</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((f, i) => (
            <tr key={f.cluster.cluster_id}>
              <td data-label="#" className="rs-rank">{i + 1}</td>
              <td data-label="Stop area">
                <button type="button" className="rs-finding-name" onClick={() => onPick(f)}
                  aria-label={`Show ${f.label.text} on the map`}>{f.label.text}</button>
                {f.caveats.length > 0 && <div className="rs-thin" style={{ whiteSpace: "normal" }}>{f.caveats[0]}</div>}
              </td>
              <td data-label="Trips that stopped" className="rs-num">
                {f.trips ?? "—"}<span className="rs-muted"> of {dirTrips}</span>
              </td>
              <td data-label="Vehicles" className="rs-num">{f.vehicles ?? "—"}</td>
              <td data-label="Stop visits" className="rs-num">{f.visits ?? "—"}</td>
              <td data-label="GPS readings" className="rs-num rs-muted">{f.readings.toLocaleString()}</td>
              <td data-label="Most common window">{f.topWindow ? `${windowLabel(f.topWindow.name)} · ${f.topWindow.trips} trips` : "—"}</td>
              <td data-label="Mean load"><LoadValue pct={f.meanLoad} /></td>
              <td data-label="Location">
                <details>
                  <summary className="rs-muted">Coordinates</summary>
                  <span style={{ fontFamily: "var(--mono)", fontSize: 12 }}>
                    {Number(f.cluster.centroid_lat).toFixed(5)}, {Number(f.cluster.centroid_lon).toFixed(5)}
                  </span>
                </details>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function AdminStopZones() {
  const { scope, setScope, availableDays, summary, error, loading, noDays, reload, token } =
    useServiceScope({ allowAll: false, defaultDirection: "MALANDAY-RECTO" });
  const direction = scope.direction;
  const [showPreview, setShowPreview] = useState(false);
  const [published, setPublished] = useState(null);
  const [pubToken, setPubToken] = useState(0);
  const [focus, setFocus] = useState(null);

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
  const queues = a.areas.filter((c) => c.cluster_type === "CREEPING_QUEUE").length;
  const pick = (f) => {
    setFocus(f);
    // The admin main column is the scroll container on desktop; the window on phones.
    const main = document.querySelector(".admin-main");
    if (main && main.scrollHeight > main.clientHeight) main.scrollTo({ top: 0, behavior: "smooth" });
    else window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const points = useMemo(() => findings.map((f) => markerPosition(f.cluster, "centroid_lat", "centroid_lon")), [findings]);
  const focusPos = useMemo(() => (focus ? markerPosition(focus.cluster, "centroid_lat", "centroid_lon") : null), [focus]);

  return (
    <div>
      <AdminPageHeader
        title="Stop Zones"
        subtitle={
          "Where vehicles of different trips stopped, over every eligible trip in the selected days. " +
          "A stop area is a group of nearby recorded stops — not a confirmed official stop and " +
          "not proof of passenger demand."
        }
        actions={
          <>
            <Link className="rs-btn" to={scopedPath("/admin/map", scope)}>Demand Hotspots</Link>
            <button type="button" className="rs-btn rs-btn--primary" onClick={() => setShowPreview(true)}>
              Review and publish to passenger map
            </button>
          </>
        }
      />

      <ScopeBar
        scope={scope} setScope={setScope} availableDays={availableDays} summary={summary}
        allowAll={false} onRefresh={() => { reload(); setPubToken((n) => n + 1); }} refreshing={loading}
      />

      {published && (
        <div className="rs-provenance" role="status"
          style={{ borderLeftColor: "var(--rs-fill-normal)", background: "rgba(48,209,88,0.07)", borderColor: "rgba(48,209,88,0.34)" }}>
          <div className="rs-provenance-body">{published}</div>
        </div>
      )}

      {error && <ErrorState title="Summary unavailable" body={error} onRetry={reload} />}
      {noDays && <EmptyState title="No completed trips recorded yet" body="Stop areas appear after conductors complete trip recordings." />}
      {loading && !error && !noDays && <SkeletonMetrics count={3} />}
      {summary && dirTrips === 0 && (
        <EmptyState
          title={`No recorded trips · ${DIRECTION_LABEL[direction]}`}
          body="No eligible completed trips in this direction for these days, so there are no stop areas to show."
        />
      )}

      {summary && dirTrips > 0 && (
        <>
          {a.error && <ErrorState title="Stop areas unavailable" body={a.error} onRetry={reload} />}
          {a.loading && <SkeletonMetrics count={3} />}

          {a.data && (
            <>
              <div className="rs-kpis">
                <div className="rs-kpi">
                  <div className="rs-kpi-label">Stop areas found</div>
                  <div className="rs-kpi-value">{findings.length}</div>
                  <div className="rs-kpi-sub">{verified.length} at a verified stop · {inferred.length} inferred{queues ? ` · ${queues} slow-moving queues` : ""}</div>
                </div>
                <div className="rs-kpi">
                  <div className="rs-kpi-label">Seen on {MIN_TRIPS_FOR_FINDING}+ trips</div>
                  <div className="rs-kpi-value">{findings.filter((f) => f.strong).length}</div>
                  <div className="rs-kpi-sub">Repeatable enough to look into. The rest are leads only.</div>
                </div>
                <div className="rs-kpi">
                  <div className="rs-kpi-label">Trips in this direction</div>
                  <div className="rs-kpi-value">{dirTrips}</div>
                  <div className="rs-kpi-sub">The denominator for “trips that stopped”.{a.coverage ? (a.coverage.trips_included === 1 ? " That one trip is included." : ` All ${a.coverage.trips_included} are included.`) : ""}</div>
                </div>
              </div>

              <div className="rs-panel" style={{ marginTop: 16, padding: 0, overflow: "hidden" }}>
                <div className="rs-map">
                  <MapContainer key={direction} center={ROUTE_CENTER} zoom={12} zoomControl>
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
                <p className="rs-scope-rule" style={{ padding: "8px 14px" }}>
                  Marker size: trips that stopped. Colour: mean occupancy there (green below 90% of seats,
                  yellow 90–100%, red above 100%). Solid outline: at a verified stop; dashed: inferred location.
                </p>
              </div>

              <SectionHeader
                title="At verified stops"
                note={`Stop areas named by a verified stop in the registry · ${describeScope(scope)}`}
              />
              {verified.length === 0
                ? <p className="rs-muted">None of this day's stop areas sits at a verified stop.</p>
                : <div className="rs-panel rs-panel--flush"><AreaTable rows={verified} dirTrips={dirTrips} onPick={pick} caption="Stop areas at verified stops" /></div>}

              <SectionHeader
                title="Inferred stop areas"
                note="Not at a verified stop. Could be an informal boarding point, a terminal queue or traffic — verify on the route before acting."
              />
              {inferred.length === 0
                ? <p className="rs-muted">No inferred stop areas.</p>
                : <div className="rs-panel rs-panel--flush"><AreaTable rows={inferred} dirTrips={dirTrips} onPick={pick} caption="Inferred stop areas" /></div>}

              <p className="rs-scope-rule" style={{ marginTop: 10 }}>
                Trips that stopped and stop visits are the evidence; GPS readings are shown only for reference,
                since a vehicle waiting at one place logs a reading every few seconds. Mean load is recorded
                occupancy as % of each trip's recorded seats over the readings taken during those stops
                ({fmtPct(summary.totals.mean_load_factor_pct)} over all readings in this selection). {a.data?.method}
              </p>
            </>
          )}
        </>
      )}

      <SectionHeader
        title="Published to the passenger map"
        note="The public map shows reviewed, published zones. Publishing runs its own detection over ALL completed trips per direction with stricter settings, so it will not match one day's stop areas."
      />
      <div className="rs-panel">
        <PublishedZones direction={direction} token={pubToken} />
      </div>

      <HowCalculated
        keys={["stopArea", "eligibility", "serviceDay", "reading", "loadFactor"]}
        extra={<li>A stop visit is one continuous stay of one trip in a stop area; a gap of more than 3 minutes starts a new visit.</li>}
      />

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
