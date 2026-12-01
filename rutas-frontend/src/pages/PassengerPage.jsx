import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import "../components/admin/adminUi.css";
import "./PassengerPage.css";
import PassengerStopMap from "./PassengerStopMap";
import PassengerLiveMap from "./PassengerLiveMap";
import { Tabs, TabPanel, Segmented } from "../components/admin/AppView";
import { createVisibilityPoller } from "../utils/visibilityPoller";
import { fetchWithTimeout } from "../utils/httpRetry";
import {
  DIR_LABEL, statusFor, hasPosition, freshnessOf, ageMs, agoText,
} from "./passengerStatus";

/**
 * Public passenger page: live jeepneys and where they stop, in the same
 * app-style layout as the admin pages (one column, a status pill, tabs,
 * cards). Only real vehicles are shown; there is no simulated jeepney.
 */

const API     = import.meta.env.VITE_API_URL;
const POLL_MS = 5000;

/** One vehicle as a card: code, direction, how full, how fresh. trip_id is only a React key. */
function JeepRow({ j }) {
  const st = statusFor(j);
  const stale = j._fresh === "stale";
  const offline = j._fresh === "offline";
  const located = hasPosition(j);
  const over = j.occupancy > j.capacity;
  return (
    <li className={`pd-jeep${stale ? " is-stale" : ""}`} style={{ "--status": st.color }}>
      <div className="pd-jeep-top">
        <span className="pd-jeep-code">{j.jeep_code}</span>
        <span className="pd-jeep-status" style={{ color: st.color }}>{st.label}</span>
      </div>
      <div className="pd-jeep-dir">{DIR_LABEL[j.direction] || j.direction}</div>
      <div className="pd-occbar"><div className="pd-occbar-fill" style={{ width: `${Math.min(100, j.occupancy_pct)}%`, background: st.color }} /></div>
      <div className="pd-jeep-counts">
        <strong>{j.occupancy} / {j.capacity}</strong> passengers
        <span>{Math.round(j.occupancy_pct)}% full</span>
        {over && <span className="pd-jeep-over">{j.occupancy - j.capacity} over</span>}
      </div>
      <div className="pd-jeep-meta">
        <span>{offline || stale ? "Last seen" : "Updated"} {agoText(j._age)}</span>
        {!located && <span className="pd-jeep-flag">Waiting for location</span>}
        {located && stale && <span className="pd-jeep-flag">Not current: last known place shown</span>}
      </div>
    </li>
  );
}

export default function PassengerPage() {
  const { routeId = "MR-001" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [data,      setData]      = useState(null);
  const [error,     setError]     = useState(null);
  const [dirFilter, setDirFilter] = useState("all");
  const [mapDir,    setMapDir]    = useState("MALANDAY-RECTO");
  const [tab,       setTab]       = useState("live");
  const [updating,  setUpdating]  = useState(false);
  /** Device time when the current data arrived (ages server values between polls). */
  const [receivedAt, setReceivedAt] = useState(null);
  /** Guards against a slow poll overlapping the next tick. */
  const inFlight = useRef(false);
  /** Set on unmount so a late response cannot touch state. */
  const deadRef = useRef(false);

  /** Back to the previous page in the app, or to the start page when opened directly. */
  const goBack = () => (location.key !== "default" ? navigate(-1) : navigate("/"));

  const fetchData = useCallback(async () => {
    if (inFlight.current) return;          // previous poll still running
    inFlight.current = true;
    setUpdating(true);
    try {
      // 10 s timeout: a hung request fails, finally{} clears the guard, and
      // the next tick polls normally.
      const json = await fetchWithTimeout(`${API}/public/route/${routeId}`, {
        read: (res) => {
          if (!res.ok) throw new Error(`Server error ${res.status}`);
          return res.json();
        },
      });
      if (deadRef.current) return;
      setData(json);
      setReceivedAt(Date.now());
      setError(null);
    } catch (e) {
      if (!deadRef.current) setError(e.message);
    } finally {
      inFlight.current = false;
      if (!deadRef.current) setUpdating(false);
    }
  }, [routeId]);

  useEffect(() => {
    deadRef.current = false;
    // Poll only while the tab is visible; refresh at once when shown again.
    const poller = createVisibilityPoller({ poll: fetchData, intervalMs: POLL_MS });
    poller.start();
    return () => {
      deadRef.current = true;
      poller.stop();
    };
  }, [fetchData]);

  /** Re-render once a second so "Updated 12 seconds ago" and the stale threshold stay honest. */
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  /** Every ACTIVE trip with a reading, classified now: live / stale / offline. */
  const all = useMemo(() => (data?.jeepneys || []).map((j) => ({
    ...j,
    _fresh: freshnessOf(j, nowMs, receivedAt, data?.freshness_rule),
    _age: ageMs(j, nowMs, receivedAt),
  })), [data, nowMs, receivedAt]);
  /** Jeepneys with a current or last-seen position. */
  const jeepneys  = useMemo(() => all.filter((j) => j._fresh !== "offline"), [all]);
  const offlineList = useMemo(() => all.filter((j) => j._fresh === "offline"), [all]);
  const filtered  = useMemo(
    () => (dirFilter === "all" ? jeepneys : jeepneys.filter(j => j.direction === dirFilter)),
    [jeepneys, dirFilter],
  );
  const mapped    = useMemo(() => filtered.filter(hasPosition), [filtered]);
  const awaiting  = filtered.length - mapped.length;
  const total     = jeepneys.length;
  const countMR   = jeepneys.filter(j => j.direction === "MALANDAY-RECTO").length;
  const countRM   = jeepneys.filter(j => j.direction === "RECTO-MALANDAY").length;
  // Seat availability only from CURRENT positions: a last-seen jeepney's
  // passenger count is as old as its position.
  const current   = jeepneys.filter(j => j._fresh === "live");
  const withSeats = current.filter(j => ["available", "near"].includes(statusFor(j).key)).length;
  const fullOrOver = current.filter(j => ["full", "over"].includes(statusFor(j).key)).length;
  const staleCount = jeepneys.filter(j => j._fresh === "stale").length;
  const liveCount = total - staleCount;

  /** One honest line about the feed: "Live" only while real positions arrive. */
  const feed = error ? { key: "error", label: "Connection problem" }
    : !data ? { key: "loading", label: "Loading" }
      : updating ? { key: "updating", label: "Updating" }
        : liveCount === 0 ? { key: "idle", label: total ? "No current positions" : "No jeepneys active" }
          : { key: "live", label: "Live" };

  return (
    <div className="pd-shell">
      <div className="rs-app pd-app">

        <div className="pd-top">
          <button type="button" className="rs-btn pd-back" onClick={goBack} aria-label="Go back">
            <span aria-hidden="true">←</span> Back
          </button>
          <span className={`pd-feed pd-feed-${feed.key}`} role="status" aria-live="polite">
            <span className="pd-feed-dot" aria-hidden="true" />{feed.label}
          </span>
        </div>

        <div className="rs-app-head">
          <div>
            <h1>Malanday – Recto</h1>
            <p className="pd-sub">RutaSmart · live jeepneys and where they stop</p>
          </div>
        </div>

        <p className="rs-app-line">
          {!data ? "Loading live jeepney positions…"
            : total === 0 ? "No jeepney is reporting a position right now."
              : <><strong>{total} on the route</strong> · {withSeats} with seats · {fullOrOver} full or over</>}
        </p>

        <Tabs label="Passenger views" value={tab} onChange={setTab} tabs={[
          { id: "live", label: "Live jeepneys", count: data ? total : null },
          { id: "stops", label: "Where jeepneys stop" },
        ]} />

        {tab === "live" && (
          <TabPanel id="live">
            <div style={{ marginBottom: 10 }}>
              <Segmented label="Direction" value={dirFilter} onChange={setDirFilter} options={[
                { id: "all", label: "All", count: total },
                { id: "MALANDAY-RECTO", label: "To Recto", count: countMR },
                { id: "RECTO-MALANDAY", label: "To Malanday", count: countRM },
              ]} />
            </div>

            <PassengerLiveMap jeepneys={mapped} direction={dirFilter} />

            {error && (
              <div className="pd-note pd-note--error" role="alert">
                Could not reach the server. Retrying every {POLL_MS / 1000} seconds.
              </div>
            )}
            {staleCount > 0 && (
              <div className="pd-note">
                {staleCount} jeepney{staleCount > 1 ? "s have" : " has"} not reported for over
                {" "}{data?.freshness_rule?.live_max_age_s ?? 90} seconds. Their last known place is shown faded, labelled &quot;last seen&quot;.
              </div>
            )}
            {offlineList.length > 0 && (
              <div className="pd-note">
                {offlineList.length} active trip{offlineList.length > 1 ? "s have" : " has"} stopped reporting
                and {offlineList.length > 1 ? "are" : "is"} not shown on the map.
              </div>
            )}

            {data && total === 0 && (
              <div className="rs-card pd-empty">
                <h2 className="rs-card-title">No jeepneys active right now</h2>
                <p className="rs-card-note" style={{ margin: 0 }}>
                  No conductor is reporting a position on this route. Jeepneys appear here within seconds of a trip starting.
                </p>
              </div>
            )}

            {data && total > 0 && (
              <>
                {awaiting > 0 && (
                  <p className="rs-card-note">
                    {awaiting} jeepney{awaiting > 1 ? "s are" : " is"} waiting for a location fix and listed without a map marker.
                  </p>
                )}
                {filtered.length === 0 ? (
                  <div className="rs-card pd-empty">
                    <h2 className="rs-card-title">No jeepneys in this direction</h2>
                    <p className="rs-card-note" style={{ margin: 0 }}>Choose &quot;All&quot; to see every active jeepney.</p>
                  </div>
                ) : (
                  <ul className="pd-jeeps">
                    {filtered.map(j => <JeepRow key={j.trip_id} j={j} />)}
                  </ul>
                )}
              </>
            )}
          </TabPanel>
        )}

        {tab === "stops" && (
          <TabPanel id="stops">
            <div style={{ marginBottom: 10 }}>
              <Segmented label="Direction" value={mapDir} onChange={setMapDir} options={[
                { id: "MALANDAY-RECTO", label: "Going to Recto" },
                { id: "RECTO-MALANDAY", label: "Going to Malanday" },
              ]} />
            </div>
            <PassengerStopMap routeId={routeId} direction={mapDir} />
          </TabPanel>
        )}

        <p className="pd-foot">
          Positions and passenger counts update every {POLL_MS / 1000} seconds from conductor devices · RutaSmart 2026
        </p>
      </div>
    </div>
  );
}
