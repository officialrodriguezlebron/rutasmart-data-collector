import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { useParams } from "react-router-dom";
import "./PublicDashboard.css";
import StopZoneMap from "./StopZoneMap";
import LiveRouteMap from "./LiveRouteMap";
import { createVisibilityPoller } from "../utils/visibilityPoller";
import { fetchWithTimeout } from "../utils/httpRetry";
import {
  DIR_LABEL, statusFor, hasPosition, freshnessOf, ageMs, agoText,
} from "./publicStatus";
import { createDemoPath, demoEnabled } from "../utils/demoJeep";

const DEMO_KEY = "rutasmart_demo_jeep";
function readStoredDemo() {
  try { return localStorage.getItem(DEMO_KEY); } catch { return null; }
}

const API     = import.meta.env.VITE_API_URL;
const POLL_MS = 5000;

function OccBar({ pct, color }) {
  return (
    <div className="pd-occbar">
      <div className="pd-occbar-fill"
        style={{ width: `${Math.min(100, pct)}%`, background: color }} />
    </div>
  );
}

/**
 * One vehicle, as a compact row beside the map.
 *
 * The cards this replaces showed "{gps_quality} GPS", which told a
 * passenger nothing they could act on and leaked an internal accuracy
 * flag. A rider wants the code, the direction, how full it is and how
 * fresh that is. trip_id stays out of the markup entirely; it is only a
 * React key.
 */
function JeepRow({ j }) {
  const st = statusFor(j);
  const stale = j._fresh === "stale";
  const offline = j._fresh === "offline";
  const located = hasPosition(j);
  const over = j.occupancy > j.capacity;
  return (
    <li className={`pd-row${stale ? " is-stale" : ""}`} style={{ "--status": st.color }}>
      <div className="pd-row-head">
        <span className="pd-row-code">{j.jeep_code}</span>
        <span className="pd-row-status" style={{ color: st.color }}>{st.label}</span>
      </div>
      <div className="pd-row-dir">{DIR_LABEL[j.direction] || j.direction}</div>
      <OccBar pct={j.occupancy_pct} color={st.color} />
      <div className="pd-row-counts">
        <strong>{j.occupancy} / {j.capacity}</strong> passengers
        <span className="pd-row-pct">{Math.round(j.occupancy_pct)}% full</span>
        {over && <span className="pd-row-over">{j.occupancy - j.capacity} over</span>}
      </div>
      <div className="pd-row-meta">
        <span>{offline || stale ? "Last seen" : "Updated"} {agoText(j._age)}</span>
        {!located && <span className="pd-row-flag">Waiting for location</span>}
        {located && stale && <span className="pd-row-flag">Not current - last known place shown</span>}
        {offline && <span className="pd-row-flag">Not reporting - not shown on the map</span>}
      </div>
    </li>
  );
}

export default function PublicDashboard() {
  const { routeId = "MR-001" } = useParams();
  const [data,      setData]      = useState(null);
  const [error,     setError]     = useState(null);
  const [lastPoll,  setLastPoll]  = useState(null);
  const [dirFilter, setDirFilter] = useState("all");
  const [mapDir,    setMapDir]    = useState("MALANDAY-RECTO");

  const [updating, setUpdating] = useState(false);
  /** Device time when the current data arrived (ages server values between polls). */
  const [receivedAt, setReceivedAt] = useState(null);

  // Simulated jeepney (demonstration only; never a vehicle, never counted).
  const demoPath = useMemo(() => createDemoPath(), []);
  const [demoPref, setDemoPref] = useState(readStoredDemo);
  const demoOn = demoEnabled({
    env: import.meta.env.VITE_PUBLIC_DEMO_JEEP,
    search: typeof window !== "undefined" ? window.location.search : "",
    stored: demoPref,
  });
  const toggleDemo = () => {
    const next = demoOn ? "off" : "on";
    try { localStorage.setItem(DEMO_KEY, next); } catch { /* storage blocked: this visit only */ }
    setDemoPref(next);
  };
  const demo = useMemo(() => ({ enabled: demoOn, path: demoPath }), [demoOn, demoPath]);
  /** Guards against a slow poll overlapping the next tick. */
  const inFlight = useRef(false);
  /** Set on unmount so a late response cannot touch state. */
  const deadRef = useRef(false);

  const fetchData = useCallback(async () => {
    if (inFlight.current) return;          // previous poll still running
    inFlight.current = true;
    setUpdating(true);
    try {
      // 10 s timeout (R7). Without it one hung request kept inFlight set
      // and silently stopped every later poll; now it fails, finally{}
      // clears the guard, and the next tick polls normally.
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
      setLastPoll(new Date());
    } catch (e) {
      if (!deadRef.current) setError(e.message);
    } finally {
      inFlight.current = false;
      if (!deadRef.current) setUpdating(false);
    }
  }, [routeId]);

  useEffect(() => {
    deadRef.current = false;
    // Poll only while the tab is visible. A passenger tab left open in the
    // background used to poll every 5 s indefinitely; now it stops when
    // hidden and refreshes immediately when shown again.
    const poller = createVisibilityPoller({ poll: fetchData, intervalMs: POLL_MS });
    poller.start();
    return () => {
      deadRef.current = true;
      poller.stop();
    };
  }, [fetchData]);

  /**
   * Re-render once a second so "Updated 12 seconds ago" and the stale
   * threshold stay honest between five-second polls. Cheap: it only moves
   * a clock the derived values read.
   */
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
  /** Real jeepneys with a current or last-seen position (never the demo). */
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
  const available = current.filter(j => statusFor(j).key === "available").length;
  const filling   = current.filter(j => ["near", "full"].includes(statusFor(j).key)).length;
  const overcrowd = current.filter(j => statusFor(j).key === "over").length;
  const staleCount = jeepneys.filter(j => j._fresh === "stale").length;
  const liveCount = total - staleCount;

  /**
   * One honest line about the feed. "LIVE" used to be a static badge that
   * said LIVE whether or not anything was arriving.
   */
  const feed = error ? { key: "error", label: "Connection problem" }
    : !data ? { key: "loading", label: "Loading" }
      : updating ? { key: "updating", label: "Updating" }
        : liveCount === 0 ? { key: "idle", label: total ? "No current positions" : "No real jeepneys active" }
          : { key: "live", label: "Live" };

  return (
    <div className="pd-page">

      {/* ── Header ──────────────────────────────────────────────── */}
      <div className="pd-header">
        <div className="pd-header-top">
          <div>
            <h1 className="pd-title">RutaSmart</h1>
            <p className="pd-subtitle">Malanday — Recto · Live Jeepney Status</p>
          </div>
          <div style={{ display:"flex", flexDirection:"column", alignItems:"flex-end", gap:8 }}>
            <div className={`pd-live-dot pd-feed-${feed.key}`} role="status" aria-live="polite">
              <span className="pd-live-ring"/>
              {feed.label}
            </div>
            <a href="/" style={{ fontSize:11, color:"rgba(255,255,255,0.50)", textDecoration:"none", fontWeight:600 }}>
              ⌂ Home
            </a>
          </div>
        </div>

        {/* Stats strip — three states: counters / offline message / nothing (loading) */}
        {data && total > 0 ? (
          <div className="pd-summary">
            {[
              { val:total,            label:"REAL JEEPNEYS",      color:"#42a5f5" },
              { val:available+filling,label:"AVAILABLE / FILLING",color:"#30d158" },
              { val:overcrowd,        label:"FULL / OVERCROWDED", color:"#ff453a" },
            ].map(({ val, label, color }) => (
              <div key={label} className="pd-summary-item">
                <span className="pd-summary-value" style={{ color }}>{val}</span>
                <span className="pd-summary-label">{label}</span>
              </div>
            ))}
          </div>
        ) : data && total === 0 ? (
          <div style={{ textAlign:"center", padding:"10px 0",
            fontSize:12, color:"rgba(255,255,255,0.40)", fontWeight:600, letterSpacing:"0.3px" }}>
            No real jeepney is reporting a position right now
          </div>
        ) : null}
      </div>

      {/* ── Content ─────────────────────────────────────────────── */}
      <div className="pd-content">

        {/* ── Direction filter — drives BOTH the map and the list ────── */}
        <div className="pd-dir-filter" style={{ padding: 0 }}>
          {[
            { key: "all",            label: "All directions",   count: total   },
            { key: "MALANDAY-RECTO", label: "Malanday to Recto", count: countMR },
            { key: "RECTO-MALANDAY", label: "Recto to Malanday", count: countRM },
          ].map(({ key, label, count }) => (
            <button key={key} type="button" onClick={() => setDirFilter(key)} aria-pressed={dirFilter === key}
              className={`pd-dir-btn ${dirFilter === key ? "active" : ""}`}>
              {label}
              <span className="pd-dir-count">{count}</span>
            </button>
          ))}
        </div>

        {/* ── The map comes first ─────────────────────────────────────
            A passenger wants to see where the jeepneys are before
            reading about them. The list below carries the same facts in
            text for anyone who cannot use a map. */}
        <LiveRouteMap jeepneys={mapped} direction={dirFilter} demo={demo} />

        <div className="pd-demo-bar">
          {demoPath.ok ? (
            <>
              <span className="pd-demo-text">
                {demoOn
                  ? <>The purple <strong>DEMO</strong> marker is a simulated jeepney, shown for demonstration only. It is not a vehicle and is never counted.</>
                  : <>The demonstration jeepney is hidden.</>}
              </span>
              <button type="button" className="pd-demo-btn" onClick={toggleDemo} aria-pressed={demoOn}>
                {demoOn ? "Hide demo" : "Show demo"}
              </button>
            </>
          ) : (
            <span className="pd-demo-text">Demo unavailable: the route line could not be validated ({demoPath.reason}).</span>
          )}
        </div>

        {error && (
          <div className="pd-error">
            Could not reach the server — retrying every {POLL_MS / 1000} seconds.
            <br /><small style={{ opacity: 0.7 }}>{error}</small>
          </div>
        )}

        {!data && !error && (
          <div className="pd-loading">
            <div className="pd-spinner" />
            <p style={{ margin: 0, fontSize: 13, color: "rgba(255,255,255,0.50)" }}>
              Loading live jeepney positions…
            </p>
          </div>
        )}

        {staleCount > 0 && (
          <div className="pd-stale-note">
            {staleCount} jeepney{staleCount > 1 ? "s have" : " has"} not reported for over
            {" "}{data?.freshness_rule?.live_max_age_s ?? 90} seconds. Their last known place is shown
            faded and dashed, labelled &quot;last seen&quot;.
          </div>
        )}

        {offlineList.length > 0 && (
          <div className="pd-stale-note">
            {offlineList.length} active trip{offlineList.length > 1 ? "s have" : " has"} stopped
            reporting (no update for over {Math.round((data?.freshness_rule?.stale_max_age_s ?? 600) / 60)} minutes)
            and {offlineList.length > 1 ? "are" : "is"} not shown on the map.
          </div>
        )}

        {data && total === 0 && (
          <div className="pd-empty">
            <span className="pd-empty-icon">🚌</span>
            <h3>No real jeepneys active right now</h3>
            <p>No conductor is currently reporting a position on this route.<br />
              Real jeepneys appear here within seconds of a trip starting.
              {demoOn && demoPath.ok && <><br />The moving DEMO marker is a simulation, not a jeepney.</>}</p>
          </div>
        )}

        {data && total > 0 && (
          <>
            {awaiting > 0 && (
              <p className="pd-awaiting">
                {awaiting} jeepney{awaiting > 1 ? "s are" : " is"} waiting for a location fix and
                {awaiting > 1 ? " are" : " is"} listed below without a map marker.
              </p>
            )}

            {filtered.length === 0 ? (
              <div className="pd-empty" style={{ padding: "32px 20px" }}>
                <span className="pd-empty-icon" style={{ fontSize: 36 }}>🚌</span>
                <h3>No jeepneys in this direction</h3>
                <p>Switch to "All directions" to see every active jeepney.</p>
              </div>
            ) : (
              <ul className="pd-rows">
                {filtered.map(j => <JeepRow key={j.trip_id} j={j} />)}
              </ul>
            )}

            <p className="pd-hint">
              Positions and passenger counts update every {POLL_MS / 1000} seconds from
              conductor devices.
            </p>
          </>
        )}

        {/* ── Where jeepneys stop: the published stop zones (observed vehicle stops) */}
        <div className="pd-stops">
          <h2 className="pd-stops-title">Where jeepneys stop</h2>
          <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
            {[
              { key: "MALANDAY-RECTO", label: "Going to Recto" },
              { key: "RECTO-MALANDAY", label: "Going to Malanday" },
            ].map(({ key, label }) => (
              <button key={key} onClick={() => setMapDir(key)} className={
                `pd-dir-btn ${mapDir === key ? "active" : ""}`}>{label}</button>
            ))}
          </div>
          <StopZoneMap routeId={routeId} direction={mapDir} />
        </div>

      </div>

      {/* ── Footer — minimal, no jeepney legend ─────────────────── */}
      <div className="pd-footer">
        <p className="pd-footer-note">
          Updates every 5 seconds · Data from conductor PWA · <strong>RutaSmart 2026</strong>
          {lastPoll && <> · {lastPoll.toLocaleTimeString()}</>}
        </p>
      </div>

    </div>
  );
}
