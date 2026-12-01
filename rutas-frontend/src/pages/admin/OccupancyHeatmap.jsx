import { useEffect, useMemo, useState } from "react";
import { MapContainer, TileLayer, Polyline, Tooltip, useMap } from "react-leaflet";
import L from "leaflet";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from "../../config/basemap";
import { ROUTE_CENTER } from "../../data/routeGeometry";
import { DIRECTION_LABEL, fmtDay, plural, daysBetween, MAX_DAYS, WINDOW_RANGE } from "../../utils/serviceScope";
import { OCC_BANDS, OCC_LOW, OCC_NONE, occBand, segmentPlace, segmentKm, occSentence, fmtSeconds } from "../../utils/occupancyView";
import {
  ErrorState, SkeletonMetrics, LoadValue, Segmented, DayPicker, MapAutoSize, useOccupancy, useFitHeight,
} from "../../components/admin";

/**
 * Historical occupancy (inside Demand Hotspots): along which parts of the
 * route recorded jeepneys were often at or above their recorded seats, per
 * direction, days and time window, across how many trips.
 *
 * Recorded passengers aboard, not boardings or demand; history, not a
 * prediction of the next jeep. Separate from the stop areas on the other
 * tabs, and never published to passengers.
 */

const WINDOW_OPTIONS = [
  { id: "ALL", label: "All day" },
  { id: "MORNING", label: "Morning" },
  { id: "MIDDAY", label: "Midday" },
  { id: "AFTERNOON", label: "Afternoon" },
  { id: "OFFPEAK", label: "Off-peak" },
];
const TOP_N = 10;
const WINDOW_NAME = { MORNING: "Morning Peak", MIDDAY: "Midday", AFTERNOON: "Afternoon Peak", OFFPEAK: "Off-Peak" };

function FitTo({ segments, focus }) {
  const map = useMap();
  useEffect(() => {
    if (focus) { map.flyToBounds(L.latLngBounds(focus.path), { padding: [80, 80], maxZoom: 17, duration: 0.7 }); return; }
    const pts = segments.flatMap((s) => s.path);
    if (pts.length > 1) map.fitBounds(L.latLngBounds(pts), { padding: [24, 24] });
  }, [map, segments, focus]);
  return null;
}

/** Days chosen in this view; defaults to the latest recorded day. */
function useDays(days) {
  const [choice, setChoice] = useState(undefined);       // undefined = default (latest day)
  const [hint, setHint] = useState(null);
  const latest = days[0]?.date ?? null;
  const cur = choice === undefined ? (latest ? { from: latest, to: latest } : null) : choice;
  const from = cur?.from ?? null;
  const to = cur?.to ?? null;
  return {
    from, to, hint,
    inRange: (d) => Boolean(from) && d >= from && d <= to,
    allDays: () => { setHint(null); setChoice({ from: null, to: null }); },
    pickDay: (d) => {
      if (from && from === to && d !== from) {
        const [x, y] = d < from ? [d, from] : [from, d];
        if (daysBetween(x, y) <= MAX_DAYS) { setHint(null); setChoice({ from: x, to: y }); return; }
        setHint(`A range can cover at most ${MAX_DAYS} days. Showing ${fmtDay(d)} only.`);
      } else setHint(null);
      setChoice({ from: d, to: d });
    },
    ready: choice !== undefined || latest != null,
  };
}

export default function OccupancyHeatmap({ direction, days, daysLoading, token }) {
  const sel = useDays(days);
  const [win, setWin] = useState("ALL");
  const [selected, setSelected] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [mapRef, mapHeight] = useFitHeight(48, 300);

  const query = useMemo(() => (sel.ready
    ? { ...(sel.from ? { dateFrom: sel.from, dateTo: sel.to } : { allDays: true }), direction, window: win }
    : null), [sel.ready, sel.from, sel.to, direction, win]);
  const o = useOccupancy(query, token);
  const d = o.data;
  const segments = useMemo(() => d?.segments ?? [], [d]);
  const ranked = useMemo(() => (d?.ranked ?? []).map((i) => segments[i]), [d, segments]);
  const rankOf = useMemo(() => Object.fromEntries((d?.ranked ?? []).map((i, k) => [i, k + 1])), [d]);
  const sel2 = selected != null ? segments[selected] : null;
  const counts = useMemo(() => ({
    ok: segments.filter((s) => s.support === "ok").length,
    low: segments.filter((s) => s.support === "low").length,
    none: segments.filter((s) => s.support === "none").length,
  }), [segments]);
  const minTrips = d?.parameters?.min_trips_finding ?? 3;
  const rangeText = !sel.from ? "All dates" : sel.from === sel.to ? fmtDay(sel.from) : `${fmtDay(sel.from)} to ${fmtDay(sel.to)}`;
  const winText = win === "ALL" ? "All day" : `${WINDOW_NAME[win]} (${WINDOW_RANGE[WINDOW_NAME[win]]})`;
  const pick = (i) => setSelected((cur) => (cur === i ? null : i));
  const q = d?.quality;

  return (
    <>
      <div className="rs-card rs-card--tight">
        <DayPicker days={days} loading={daysLoading} sel={{
          ...sel,
          pickDay: (x) => { setSelected(null); sel.pickDay(x); },
          allDays: () => { setSelected(null); sel.allDays(); },
        }} />
        <div style={{ marginTop: 10 }}>
          <Segmented label="Time window (Manila)" value={win} onChange={(w) => { setSelected(null); setWin(w); }}
            options={WINDOW_OPTIONS} />
        </div>
      </div>

      <p className="rs-app-line" role="status" aria-live="polite">
        <strong>{rangeText} · {DIRECTION_LABEL[direction]} · {winText}</strong>
        {d && ` · ${plural(d.coverage.trips_included, "eligible trip")} on these days (${plural(d.coverage.vehicles, "vehicle")})`}
      </p>
      <p className="rs-card-note">
        Recorded passengers aboard against each trip&apos;s recorded seats, from GPS readings along the route.
        Not boardings or demand, and not a prediction for the next jeep.
      </p>

      {o.error && <ErrorState title="Occupancy not computed" body={o.error} />}
      {o.loading && !o.error && <SkeletonMetrics count={3} />}
      {d && d.coverage.trips_included === 0 && (
        <p className="rs-muted">No eligible completed trips in this direction on these days, so no observations.</p>
      )}

      {d && d.coverage.trips_included > 0 && (
        <>
          <div className="rs-app-map" ref={mapRef} style={mapHeight ? { height: mapHeight } : undefined}>
            <MapContainer key={direction} center={ROUTE_CENTER} zoom={12} className="admin-map-muted" zoomControl>
              <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} maxZoom={TILE_MAX_ZOOM} />
              <MapAutoSize />
              <FitTo segments={segments} focus={sel2} />
              {segments.map((s) => {
                const b = occBand(s);
                const on = selected === s.index;
                return (
                  <Polyline key={s.index} positions={s.path}
                    pathOptions={{
                      color: on ? "#ffffff" : b.color, weight: on ? b.weight + 3 : b.weight,
                      opacity: selected != null && !on ? 0.45 : 0.95, dashArray: b.dash ?? null, lineCap: "butt",
                    }}
                    eventHandlers={{ click: () => pick(s.index) }}
                  >
                    {rankOf[s.index] != null && rankOf[s.index] <= 5 ? (
                      <Tooltip permanent direction="right" offset={[8, 0]} className="occ-rank-tip">
                        {rankOf[s.index]}
                      </Tooltip>
                    ) : (
                      <Tooltip sticky>
                        {segmentPlace(s)} · {s.support === "ok" ? `${Math.round(s.at_capacity_pct)}% of observed time at seats` : b.label}
                      </Tooltip>
                    )}
                  </Polyline>
                );
              })}
            </MapContainer>
          </div>
          <div className="rs-legend-row occ-legend" role="group" aria-label="Legend: share of observed time at or above seated capacity">
            <b>Time at or above seats:</b>
            {[...OCC_BANDS, OCC_LOW, OCC_NONE].map((b) => (
              <span key={b.key}>
                <svg width="22" height="10" aria-hidden="true">
                  <line x1="1" y1="5" x2="21" y2="5" stroke={b.color} strokeWidth={Math.min(8, b.weight)}
                    strokeDasharray={b.dash ?? undefined} />
                </svg>
                {b.label}
              </span>
            ))}
            <span>Numbers on the map = rank below</span>
          </div>

          {sel2 && (
            <section className="rs-card occ-detail" aria-live="polite">
              <div className="rs-row" style={{ justifyContent: "space-between" }}>
                <h2 className="rs-card-title" style={{ margin: 0 }}>{segmentPlace(sel2)}</h2>
                <button type="button" className="rs-btn" onClick={() => setSelected(null)}>Close</button>
              </div>
              <p className="rs-card-note" style={{ margin: "4px 0 8px" }}>
                {DIRECTION_LABEL[direction]} · {segmentKm(sel2)} · {rangeText} · {winText}
              </p>
              <p style={{ margin: "0 0 8px", fontSize: 14 }}>{occSentence(sel2, minTrips)}</p>
              {sel2.support !== "none" && (
                <dl className="occ-facts">
                  <div><dt>Time at or above seats</dt><dd>{sel2.at_capacity_pct != null ? `${sel2.at_capacity_pct}%` : "No observations"}</dd></div>
                  <div><dt>Time above seats</dt><dd>{sel2.above_capacity_pct != null ? `${sel2.above_capacity_pct}%` : "—"}</dd></div>
                  <div><dt>Typical load</dt><dd>{sel2.typical_load_pct != null ? <LoadValue pct={sel2.typical_load_pct} /> : "—"}</dd></div>
                  <div><dt>Trips (enough readings)</dt><dd>{sel2.trips_supported} of {sel2.trips_observed} passing</dd></div>
                  <div><dt>Vehicles · service days</dt><dd>{sel2.vehicles} · {sel2.service_days}</dd></div>
                  <div><dt>Observed time</dt><dd>{fmtSeconds(sel2.observed_s)}</dd></div>
                  <div className="occ-wide"><dt>Trips by time window</dt>
                    <dd>{Object.entries(sel2.trips_by_window).map(([w, n]) => `${w} ${n}`).join(" · ")}</dd></div>
                </dl>
              )}
              <p className="rs-card-note" style={{ margin: "8px 0 0" }}>
                Each trip counts once: its own share of time at or above its recorded seats here, averaged over trips.
                Typical load is the median of each trip&apos;s time-weighted load. A reading above 100% shows more people
                recorded than seats; on its own it does not show standing passengers or a counting error.
                {sel2.trips_too_brief > 0 && ` ${plural(sel2.trips_too_brief, "trip")} passed with too few readings and ${sel2.trips_too_brief === 1 ? "is" : "are"} not counted.`}
              </p>
            </section>
          )}

          <h2 className="rs-card-title" style={{ marginTop: 14 }}>
            Ranked segments <span className="rs-tab-count">{ranked.length}</span>
          </h2>
          <p className="rs-card-note">
            Segments with at least {minTrips} trips with enough readings, most time at or above seats first.
            {counts.low > 0 && ` ${counts.low} more had too few trips.`}
            {counts.none > 0 && ` ${counts.none} had no observations.`}
          </p>
          {ranked.length === 0 ? (
            <p className="rs-muted">No segment has enough trips to rank in this selection.</p>
          ) : (
            <ol className="rs-sa-list" aria-label="Segments ranked by time at or above seated capacity">
              {(showAll ? ranked : ranked.slice(0, TOP_N)).map((s, k) => {
                const b = occBand(s);
                return (
                  <li key={s.index} className={`rs-sa${selected === s.index ? " is-open" : ""}`}>
                    <button type="button" className="rs-sa-main" aria-pressed={selected === s.index}
                      onClick={() => pick(s.index)}>
                      <span className="rs-sa-rank" style={{ background: b.color }} aria-hidden="true">{k + 1}</span>
                      <span className="rs-sa-body">
                        <span className="rs-sa-name">{segmentPlace(s)}</span>
                        <span className="rs-sa-bar" aria-hidden="true">
                          <span style={{ width: `${Math.min(100, s.at_capacity_pct)}%`, background: b.color }} />
                        </span>
                        <span className="rs-sa-meta">
                          {segmentKm(s)} · {s.trips_mostly_at_capacity} of {s.trips_supported} trips mostly at seats ·
                          typical load {Math.round(s.typical_load_pct)}%
                        </span>
                      </span>
                      <span className="rs-sa-load" style={{ color: b.color }}>
                        {Math.round(s.at_capacity_pct)}%<small>of time</small>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
          {ranked.length > TOP_N && (
            <button type="button" className="rs-btn" style={{ marginTop: 8 }} onClick={() => setShowAll((v) => !v)}
              aria-expanded={showAll}>
              {showAll ? `Show the top ${TOP_N} only` : `Show all ${ranked.length} ranked segments`}
            </button>
          )}

          {q && (
            <p className="rs-card-note" style={{ marginTop: 12 }}>
              Data used: {q.used.toLocaleString()} of {q.readings.toLocaleString()} readings.
              Not used: {q.poor.toLocaleString()} poor GPS (over 50 m), {q.off_route.toLocaleString()} off the route
              (over {d.parameters.max_offset_m} m){q.outside ? `, ${q.outside.toLocaleString()} outside Metro Manila` : ""}
              {q.gap_s ? `; ${fmtSeconds(q.gap_s)} of gaps over ${d.parameters.max_gap_s} s` : ""}. {d.method}
            </p>
          )}
        </>
      )}
    </>
  );
}
