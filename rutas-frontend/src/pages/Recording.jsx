import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { logGPS, logGPSBatch, endTrip as endTripAPI, SESSION_EXPIRED_EVENT } from "../services/api";
import { createGpsUploader } from "../services/gpsUploadQueue.js";
import { createSeqCounter } from "../utils/seqCounter.js";
import { tripService } from "../services/tripService.js";
import { getOrCreateDeviceId, toEpochMillis } from "../utils/deviceId.js";
import { useBackendHealth } from "../hooks/useBackendHealth.js";
import "./Recording.css";

function Recording() {
  const navigate = useNavigate();
  const activeTrip = tripService.getActiveTrip();
  // get-or-create, never a bare read: a null device_id fails backend
  // validation (min_length 3) and every GPS log is rejected with 422.
  const deviceId = getOrCreateDeviceId();
  const backendStatus = useBackendHealth({ intervalMs: 30000 });
  const isEndingRef   = useRef(false); // prevents guard from redirecting to /dashboard during end-trip

  useEffect(() => {
    if (!activeTrip && !isEndingRef.current) {
      navigate("/dashboard", { replace: true });
    }
  }, [activeTrip, navigate]);

  const QUEUE_KEY = activeTrip
    ? `gps_offline_queue_${activeTrip.tripId}`
    : null;


  const initialOccupancy =
    activeTrip?.liveOccupancy ??
    activeTrip?.startingOccupancy ??
    activeTrip?.occupancy ??
    0;

  const [occupancy, setOccupancy] = useState(initialOccupancy);
  const [logsSent, setLogsSent] = useState(0);
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [queueCount, setQueueCount] = useState(0);
  const [debugLog, setDebugLog] = useState([]);

  // Number of logs that could not be uploaded when End Trip was pressed.
  // Non-zero means the trip deliberately stayed active rather than finishing
  // with unsent GPS data.
  const [endBlocked, setEndBlocked] = useState(0);
  const [retrying, setRetrying] = useState(false);

  // Set when the session expires while this screen is mounted. Capture and
  // queueing are local and keep running; only uploading needs a session.
  const [sessionLost, setSessionLost] = useState(false);

  const [gpsData, setGpsData] = useState({
    latitude: null,
    longitude: null,
    accuracy: null,
    status: navigator.geolocation
      ? "Waiting for GPS..."
      : "Geolocation not supported",
  });

  const watchIdRef = useRef(null);
  const intervalRef = useRef(null);
  const latestGpsRef = useRef(gpsData);
  const latestOccupancyRef = useRef(initialOccupancy);
  const logsSentRef = useRef(0);
  const wakeLockRef = useRef(null);   // Screen Wake Lock sentinel

  // ── Wake Lock support detection ──────────────────────────────────────────
  // "wakeLock" = API supported and lock acquired
  // "unsupported" = browser doesn't support Wake Lock (iOS < 16.4 in browser)
  // "failed" = supported but acquisition failed (permissions, battery saver)
  const [wakeLockStatus, setWakeLockStatus] = useState("pending");

  // ── KPI instrumentation refs ─────────────────────────────────────────────
  // clientSeqRef: increments by 1 for every payload the interval constructs,
  //   regardless of network state. Gaps in the DB sequence = confirmed lost
  //   logs (KPI #5). Persisted per trip (utils/seqCounter.js) so a reload
  //   mid-trip continues the sequence instead of reusing numbers the backend
  //   already stored, which it would treat as replays and drop.
  const clientSeqRef = useRef(0);
  const seqCounterRef = useRef(null);

  // onlineEventAtRef: set to Date.now() ISO string when the browser fires the
  //   'online' event. Attached to the first log after reconnect so the backend
  //   can compute flush latency (KPI #6). Cleared after first use.
  const onlineEventAtRef = useRef(null);

  // ── Screen Wake Lock ──────────────────────────────────────────────────────
  // Requests the Wake Lock API to prevent the screen from sleeping during
  // an active recording session. Without this, iOS/Android may suspend
  // JavaScript execution when the screen locks, stopping GPS logging.
  //
  // Support matrix:
  //   Android Chrome/Firefox/Samsung : ✅ Full support
  //   iOS Safari 16.4+ (PWA mode)    : ✅ Supported
  //   iOS Safari < 16.4              : ❌ Not supported — user must keep screen on
  //
  // Re-acquisition on visibilitychange handles the case where the conductor
  // briefly switches apps and comes back — the lock is automatically restored.
  useEffect(() => {
    let cancelled = false;

    const acquireWakeLock = async () => {
      if (!("wakeLock" in navigator)) {
        setWakeLockStatus("unsupported");
        return;
      }
      try {
        wakeLockRef.current = await navigator.wakeLock.request("screen");
        if (!cancelled) setWakeLockStatus("wakeLock");

        wakeLockRef.current.addEventListener("release", () => {
          if (!cancelled) setWakeLockStatus("released");
        });
      } catch {
        if (!cancelled) setWakeLockStatus("failed");
      }
    };

    // Re-acquire when the page becomes visible again (conductor switches back)
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        acquireWakeLock();
      }
    };

    acquireWakeLock();
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      // Release the lock when the recording screen unmounts (trip ended)
      if (wakeLockRef.current) {
        wakeLockRef.current.release().catch(() => {});
        wakeLockRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    latestGpsRef.current = gpsData;
  }, [gpsData]);

  useEffect(() => {
    latestOccupancyRef.current = occupancy;
  }, [occupancy]);

  const addDebug = (msg) => {
    const time = new Date().toLocaleTimeString();
    setDebugLog((prev) => [`[${time}] ${msg}`, ...prev].slice(0, 20));
  };

  const getQueue = () => {
    if (!QUEUE_KEY) return [];
    try {
      return JSON.parse(localStorage.getItem(QUEUE_KEY)) || [];
    } catch {
      return [];
    }
  };

  const saveQueue = (queue) => {
    if (!QUEUE_KEY) return;
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    setQueueCount(queue.length);
  };

  const clearQueue = () => {
    if (!QUEUE_KEY) return;
    localStorage.removeItem(QUEUE_KEY);
    setQueueCount(0);
  };

  const addToQueue = (log) => {
    const queue = getQueue();
    queue.push(log);
    saveQueue(queue);
    addDebug(`Queued. Queue size: ${queue.length}`);
  };

  // Readings the server refused for good (invalid, or a sequence conflict).
  // Kept per trip for review instead of being retried forever.
  const FAILED_KEY = activeTrip ? `gps_failed_${activeTrip.tripId}` : null;
  const readFailed = () => {
    if (!FAILED_KEY) return [];
    try { return JSON.parse(localStorage.getItem(FAILED_KEY)) || []; } catch { return []; }
  };
  const writeFailed = (items) => {
    if (FAILED_KEY) localStorage.setItem(FAILED_KEY, JSON.stringify(items));
  };

  /**
   * Batched, paced upload of the offline queue (services/gpsUploadQueue.js).
   *
   * Replaces the loop that sent every queued point as its own request on
   * every 3 s tick and retried a 429 on the very next tick. Now: up to 100
   * points per POST /log/batch, at most one batch per 5 s, Retry-After
   * honoured, exponential backoff on server or network errors, nothing sent
   * while offline, and only points the server confirmed are removed.
   */
  const uploaderRef = useRef(null);
  if (uploaderRef.current == null) {
    uploaderRef.current = createGpsUploader({
      readQueue: () => getQueue(),
      writeQueue: (q) => saveQueue(q),
      readFailed,
      writeFailed,
      sendBatch: async (items) => {
        const res = await logGPSBatch(items);
        const accepted = (res.data?.results || [])
          .filter((r) => r.status === "accepted" || r.status === "duplicate").length;
        if (accepted) {
          logsSentRef.current += accepted;
          setLogsSent(logsSentRef.current);
        }
        addDebug(`Batch of ${items.length}: ${res.data?.accepted ?? 0} stored, ` +
                 `${res.data?.duplicate ?? 0} already stored, ` +
                 `${(res.data?.rejected ?? 0) + (res.data?.conflict ?? 0)} refused`);
        return res.data;
      },
      sendSingle: async (item) => {
        await logGPS(item);
        logsSentRef.current += 1;
        setLogsSent(logsSentRef.current);
      },
      isOnline: () => navigator.onLine,
      takeOnlineStamp: () => {
        const s = onlineEventAtRef.current;
        onlineEventAtRef.current = null;
        return s;
      },
      log: addDebug,
    });
  }

  /** One paced upload step; returns how many logs are still queued. */
  const flushQueue = async () => {
    const r = await uploaderRef.current.flush();
    return r.remaining;
  };

  /** Upload until empty or paused (End Trip, manual retry). */
  const drainQueue = async () => {
    const r = await uploaderRef.current.drain();
    if (r.skipped === "paused") {
      addDebug(`Uploads paused for ${Math.ceil(uploaderRef.current.pausedForMs() / 1000)} s ` +
               `(${uploaderRef.current.pauseReason() || "server busy"}).`);
    }
    return r.remaining;
  };

  /** Manual retry offered when End Trip is blocked by unsent logs. */
  const handleRetryUpload = async () => {
    setRetrying(true);
    addDebug("Manual retry — flushing queue...");
    const remaining = await drainQueue();
    setEndBlocked(remaining);
    addDebug(remaining === 0
      ? "All queued logs uploaded. You can end the trip now."
      : `${remaining} log(s) still unsent.`);
    setRetrying(false);
  };

  useEffect(() => {
    if (QUEUE_KEY) {
      setQueueCount(getQueue().length);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The session can expire mid-trip. api.js deliberately does not navigate
  // away while a trip is active, so this screen stays mounted and keeps
  // capturing and queueing — neither needs a token. Show the state instead.
  useEffect(() => {
    const onExpired = () => {
      setSessionLost(true);
      addDebug("Signed out — logs are still being saved locally.");
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  useEffect(() => {
    if (!navigator.geolocation) return;

    watchIdRef.current = navigator.geolocation.watchPosition(
      (position) => {
        setGpsData({
          latitude:  position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy:  position.coords.accuracy,
          // GeolocationPosition.timestamp is epoch-ms — store it so every
          // payload can carry the exact fix time (KPI #7 inter-arrival jitter)
          fixTimestamp: position.timestamp,
          status: "Active",
        });
      },
      (err) => {
        setGpsData((prev) => ({
          ...prev,
          status: `GPS Error: ${err.message}`,
        }));
      },
      {
        enableHighAccuracy: true,
        timeout: 15000,
        // Accept a cached fix up to 2 seconds old. Setting this to 0 forces
        // a fresh hardware fix every interval, which (a) drains battery
        // significantly faster and (b) causes missed updates when the GPS
        // chip is slow to lock. 2 s keeps the data fresh enough for a 3-second
        // logging cadence while letting the OS cache work for us.
        maximumAge: 2000,
      }
    );

    return () => {
      if (watchIdRef.current) {
        navigator.geolocation.clearWatch(watchIdRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const goOnline = async () => {
      setIsOnline(true);
      // Record the exact moment the browser came back online. This ISO string
      // will be attached to the first log flushed after reconnect so the
      // backend can compute flush latency (KPI #6).
      onlineEventAtRef.current = new Date().toISOString();
      uploaderRef.current.onOnline();     // drop network backoff, keep a 429 pause
      addDebug("Back online — flushing queue");
      await flushQueue();
    };

    const goOffline = () => {
      setIsOnline(false);
      addDebug("Went offline");
    };

    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);

    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  useEffect(() => {
    if (!activeTrip) return;

    addDebug("Interval started");

    intervalRef.current = setInterval(async () => {
      const gps = latestGpsRef.current;
      const occ = latestOccupancyRef.current;

      if (gps.latitude === null || gps.accuracy === null) {
        addDebug("Skipped — GPS not ready");
        return;
      }

      // Increment sequence counter BEFORE building the payload so the very
      // first log is seq=1. Gaps in the DB sequence confirm lost logs (KPI #5).
      if (!seqCounterRef.current) {
        seqCounterRef.current = createSeqCounter(activeTrip.tripId, localStorage, getQueue());
      }
      clientSeqRef.current = seqCounterRef.current.next();

      const payload = {
        trip_id:        activeTrip.tripId,
        device_id:      deviceId,
        latitude:       gps.latitude,
        longitude:      gps.longitude,
        accuracy:       gps.accuracy,
        occupancy_count: occ,
        // KPI instrumentation — all three fields
        // position.timestamp is a DOMHighResTimeStamp (a double); the backend
        // field is Optional[int] and rejects a fractional value. See
        // toEpochMillis for why rounding is safe for KPI #7.
        gps_timestamp:  toEpochMillis(gps.fixTimestamp),   // epoch-ms (KPI #7)
        client_seq:     clientSeqRef.current,        // sequence number (KPI #5)
        client_online_event_at: null,                // set on first post-reconnect flush only
      };

      // Live points stay single requests: the backend stamps each with its
      // receive time, which the analytics use as the observation time.
      // While uploads are paused (rate limited, backing off) or the browser
      // is offline, the point goes straight to the queue without a request.
      const uploader = uploaderRef.current;
      if (uploader.isPaused() || !navigator.onLine) {
        addToQueue(payload);
      } else {
        try {
          await logGPS(payload);
          uploader.noteSuccess();
          logsSentRef.current += 1;
          setLogsSent(logsSentRef.current);
          addDebug(`Log sent. seq=${clientSeqRef.current} total=${logsSentRef.current}`);
        } catch (err) {
          // Direct send failed — queue it (offline queue is the only localStorage
          // write for GPS data; tripService.addLog removed to avoid quota bloat)
          addDebug(`Direct send failed (${err?.message || "error"}) — queuing`);
          addToQueue(payload);
          uploader.noteFailure(err);
        }
      }

      await flushQueue();
    }, 3000);

    return () => {
      addDebug("Interval cleared");
      clearInterval(intervalRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleBoard = () => {
    setOccupancy((prev) => {
      const newValue = prev + 1;
      tripService.updateActiveTrip({ liveOccupancy: newValue });
      return newValue;
    });
  };

  const handleAlight = () => {
    setOccupancy((prev) => {
      const newValue = prev > 0 ? prev - 1 : 0;
      tripService.updateActiveTrip({ liveOccupancy: newValue });
      return newValue;
    });
  };

  const handleEndTrip = async () => {
    if (!activeTrip) return;

    const confirmEnd = window.confirm(
      "Are you sure you want to end this trip?"
    );
    if (!confirmEnd) return;

    isEndingRef.current = true; // suppress the activeTrip guard redirect

    try {
      // Capture stable references BEFORE any async calls
      const finalLogsSent = logsSentRef.current;
      const tripSnapshot   = { ...activeTrip }; // snapshot in case localStorage is cleared

      // Flush first, and only dismantle GPS capture once the trip can really
      // be closed. Tearing down before the flush would leave the jeepney
      // untracked while the trip is still, in fact, active.
      addDebug("Trip ending — final flush...");
      const remaining = await drainQueue();

      if (remaining > 0) {
        // Do not finish a trip while GPS data is still undelivered: the queue,
        // active_trip and the recording screen all stay exactly as they are.
        isEndingRef.current = false;
        setEndBlocked(remaining);
        addDebug(`End blocked — ${remaining} log(s) could not be uploaded.`);
        return;
      }

      setEndBlocked(0);
      clearInterval(intervalRef.current);

      if (watchIdRef.current) {
        navigator.geolocation.clearWatch(watchIdRef.current);
      }

      clearQueue();   // safe: the flush above confirmed nothing is left
      seqCounterRef.current?.clear();   // this trip will never log again

      let endTripSucceeded = false;
      const RETRY_DELAYS_MS = [0, 2000, 5000];
      for (const delay of RETRY_DELAYS_MS) {
        if (delay > 0) await new Promise(r => setTimeout(r, delay));
        try {
          await endTripAPI(tripSnapshot.tripId);
          endTripSucceeded = true;
          addDebug("End-trip confirmed by backend.");
          break;
        } catch (err) {
          const status = err?.response?.status;
          // Retry only on network errors (no response) or 5xx server errors.
          // 4xx (404 trip not found, 409 already completed, 422 validation)
          // are not transient — retrying just delays the user. We treat
          // 404/409 as "trip is already ended on the server" → success.
          if (status === 404 || status === 409) {
            endTripSucceeded = true;
            addDebug(`End-trip returned ${status} — treating as already ended.`);
            break;
          }
          if (status && status < 500) {
            addDebug(`End-trip failed with ${status} — not retrying.`);
            break;
          }
          addDebug(`End-trip retry failed: ${err.message || "network error"}`);
        }
      }
      if (!endTripSucceeded) {
        console.warn(
          "Backend endTrip failed after 3 attempts — local trip ended. " +
          "The admin can clean stale trips via /admin/clean-stale-trips."
        );
      }

      const completedTrip = tripService.endTrip({
        finalOccupancy: occupancy,
        logsSent: finalLogsSent,
        queueRemaining: 0,
      }) || {
        // Fallback if localStorage was already cleared
        ...tripSnapshot,
        finalOccupancy: occupancy,
        logsSent: finalLogsSent,
        endedAt: Date.now(),
      };

      navigate("/summary", {
        replace: true,
        state: { trip: completedTrip, logsSent: finalLogsSent },
      });
    } catch (err) {
      console.error(err);
      alert("Failed to end trip properly.");
    }
  };

  if (!activeTrip && !isEndingRef.current) return null;

  // During end-trip, activeTrip may be null while navigate("/summary") is pending
  // Use optional chaining so the component doesn't crash before unmounting
  const isOverloaded =
    (activeTrip?.capacity ?? 0) > 0 && occupancy > (activeTrip?.capacity ?? 0);

  return (
    <div className="app-container">
      <div className="app-card">
        <div className="record-header">
          <h2>Recording Trip</h2>
          <p className="trip-id">{activeTrip?.tripId}</p>
        </div>

        <div className="status-row">
          <span className={`status-badge ${isOnline ? "online" : "offline"}`}>
            {isOnline ? "Online" : "Offline"}
          </span>

          {queueCount > 0 && (
            <span className="status-badge queue">Queue: {queueCount}</span>
          )}
        </div>

        {/* Session expired mid-trip — capture and queueing continue locally */}
        {sessionLost && (
          <div className="wakelock-banner wakelock-warn"
               style={{ background: "#fff7ed", color: "#7c2d12", borderColor: "#fed7aa" }}>
            Signed out — GPS logs are being saved locally. Sign in to resume
            uploading.
            <button
              type="button"
              onClick={() => navigate("/login")}
              style={{ marginLeft: 10, padding: "4px 12px", borderRadius: 8,
                       border: "1px solid #fdba74", background: "#ffedd5",
                       color: "#7c2d12", fontWeight: 700, cursor: "pointer" }}
            >
              Sign in
            </button>
            <div style={{ marginTop: 6, fontSize: 11, opacity: 0.85 }}>
              Your active trip and queued logs are kept. After signing in,
              choose “Continue Active Trip”.
            </div>
          </div>
        )}

        {/* End Trip blocked — unsent GPS logs would otherwise be discarded */}
        {endBlocked > 0 && (
          <div className="wakelock-banner wakelock-warn"
               style={{ background: "#fef2f2", color: "#7f1d1d", borderColor: "#fecaca" }}>
            Some GPS logs could not be uploaded. The trip remains active.
            Reconnect and retry.
            <div style={{ marginTop: 6, fontSize: 12 }}>
              <strong>{endBlocked}</strong> log{endBlocked === 1 ? "" : "s"} still queued.
            </div>
            <button
              type="button"
              onClick={handleRetryUpload}
              disabled={retrying}
              style={{ marginTop: 8, padding: "6px 14px", borderRadius: 8,
                       border: "1px solid #fca5a5", background: "#fee2e2",
                       color: "#7f1d1d", fontWeight: 700,
                       cursor: retrying ? "not-allowed" : "pointer" }}
            >
              {retrying ? "Retrying…" : "Retry upload"}
            </button>
          </div>
        )}

        {/* Backend unreachable banner — distinct from device-offline */}
        {isOnline && backendStatus === "down" && (
          <div className="wakelock-banner wakelock-warn" style={{ background: "#fef2f2", color: "#7f1d1d", borderColor: "#fecaca" }}>
            ⚠ Backend server unreachable. Your phone has internet but the
            RutaSmart server is not responding. Trip data is being saved
            locally and will sync automatically when the server comes back.
            Contact the office if this persists.
          </div>
        )}

        {/* Wake Lock status banner */}
        {wakeLockStatus === "unsupported" && (
          <div className="wakelock-banner wakelock-warn">
            ⚠ Screen lock not supported on this device. Keep screen on and
            app open during the entire trip to prevent GPS logging from stopping.
          </div>
        )}
        {wakeLockStatus === "failed" && (
          <div className="wakelock-banner wakelock-warn">
            ⚠ Could not prevent screen sleep. Keep the screen on during recording.
          </div>
        )}
        {wakeLockStatus === "released" && (
          <div className="wakelock-banner wakelock-warn">
            ⚠ Screen lock was released. Tap here to re-activate.
          </div>
        )}
        {wakeLockStatus === "wakeLock" && (
          <div className="wakelock-banner wakelock-ok">
            🔒 Screen will stay on during recording
          </div>
        )}

        <div className="occupancy-display">
          <p className="capacity-label">Capacity: {activeTrip?.capacity}</p>

          <h1 className={isOverloaded ? "over" : ""}>{occupancy}</h1>

          {isOverloaded && <p className="over-text">OVER CAPACITY</p>}
        </div>

        <div className="gps-card">
          <p>
            <strong>Status:</strong> {gpsData.status}
            {gpsData.accuracy != null && (
              <span style={{
                marginLeft: 8,
                padding: "2px 8px",
                borderRadius: 99,
                fontSize: 11,
                fontWeight: 700,
                color: "#fff",
                background:
                  gpsData.accuracy <= 20 ? "#2e7d32" :
                  gpsData.accuracy <= 50 ? "#f57f17" : "#c62828",
              }}>
                {gpsData.accuracy <= 20 ? "GOOD" :
                 gpsData.accuracy <= 50 ? "ACCEPTABLE" : "POOR"}
              </span>
            )}
          </p>
          <p>
            Accuracy:
            {gpsData.accuracy ? ` ${gpsData.accuracy.toFixed(1)}m` : " -"}
          </p>
          {gpsData.latitude != null && gpsData.longitude != null && (
            <p style={{ fontFamily: "monospace", fontSize: 12, color: "#555" }}>
              {gpsData.latitude.toFixed(5)}, {gpsData.longitude.toFixed(5)}
            </p>
          )}
          <p>Logs Sent: {logsSent}</p>
          <p>Queue: {queueCount}</p>
        </div>

        <div className="control-row">
          <button className="btn btn-success" onClick={handleBoard}>
            + Boarding
          </button>

          <button className="btn btn-secondary" onClick={handleAlight}>
            - Alighting
          </button>
        </div>

        <button onClick={handleEndTrip} className="btn btn-danger full">
          End Trip
        </button>

        {/* Debug log — dev builds only, hidden in production */}
        {import.meta.env.DEV && (
          <div
            style={{
              marginTop: "16px",
              background: "#f0f0f0",
              borderRadius: "10px",
              padding: "10px",
              fontSize: "11px",
              fontFamily: "monospace",
              maxHeight: "160px",
              overflowY: "auto",
              color: "#333",
            }}
          >
            <strong>Debug Log</strong>
            {debugLog.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default Recording;
