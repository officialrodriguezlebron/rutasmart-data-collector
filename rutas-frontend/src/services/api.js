import axios from "axios";
import { authService } from "./authService";
import { tripService } from "./tripService.js";
import { getOrCreateDeviceId } from "../utils/deviceId";
import { createSharedRequest } from "../utils/sharedRequest";
import { createApiCache } from "../utils/apiCache";
import { MERGED_TRIP_LIMIT } from "../utils/corridorSelection";
import {
  DEFAULT_TIMEOUT_MS, fetchWithTimeout, isCancel, isTimeout, retryDelayMs, timeoutFor,
  timeoutMessage,
} from "../utils/httpRetry";

const API = axios.create({
  baseURL: import.meta.env.VITE_API_URL,
  // No request waits forever (P1-4). Heavy analytics get longer; see
  // utils/httpRetry.js timeoutFor().
  timeout: DEFAULT_TIMEOUT_MS,
  headers: {
    // API key sent on every request — set VITE_API_KEY in .env
    // Matches RUTASMART_API_KEY on the backend
    "X-API-Key": import.meta.env.VITE_API_KEY || "",
  },
});

// Login endpoints answer 401 for a wrong password or PIN. That is a failed
// attempt, not an expired session, so it must never clear stored state.
const isLoginRequest = (url = "") => url.includes("/auth/login/");

/** Fired once when a session expires, so mounted screens can react in place. */
export const SESSION_EXPIRED_EVENT = "rutasmart:session-expired";

// A single failure can produce several concurrent 401s (the recording screen
// posts every 3s and flushes a queue in a loop). Without this latch each one
// would clear state and trigger its own navigation.
let sessionExpiryHandled = false;

/**
 * Tear down the session.
 *
 * Normally this also navigates to /login: the call site is an axios
 * interceptor outside the React tree, and a full load guarantees no component
 * is left holding stale authenticated state.
 *
 * The exception is an active recording trip. Navigating away would unmount
 * Recording, cancelling its geolocation watch and its 3-second interval, so
 * the jeepney would stop being tracked the moment a token expired — a hole in
 * the trip's GPS coverage. Capture and queueing are purely local and need no
 * token, so the screen is left mounted and told to surface the state instead.
 * The conductor can sign in when convenient; active_trip and the offline
 * queue are never touched here, so nothing is lost either way.
 */
export function expireSession(
  message = "Your session has expired. Please sign in again."
) {
  if (sessionExpiryHandled) return;
  sessionExpiryHandled = true;

  authService.clearSession();          // token + user only, never trip data
  authService.setSessionNotice(message);

  let hasActiveTrip = false;
  try {
    hasActiveTrip = !!tripService.getActiveTrip();
  } catch {
    hasActiveTrip = false;
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, {
      detail: { message, hasActiveTrip },
    }));
    if (!hasActiveTrip && window.location.pathname !== "/login") {
      window.location.replace("/login");
    }
  }
}

/** Re-arm the latch after a successful sign-in. */
export function resetSessionExpiryLatch() {
  sessionExpiryHandled = false;
}

/**
 * Headers for a protected endpoint called through raw fetch().
 *
 * Mirrors what the axios interceptors below attach, so the two transports
 * stay in step. Do NOT use this for /public/* — those endpoints are
 * anonymous by design and are exempt from the API key on the backend.
 */
export function protectedHeaders(extra = {}) {
  const headers = {
    "X-API-Key": import.meta.env.VITE_API_KEY || "",
    ...extra,
  };
  const token = authService.getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** fetch() for protected endpoints: attaches auth headers, handles 401. */
export async function protectedFetch(url, options = {}) {
  // Nothing calls this at present; it keeps the axios default timeout so a
  // future caller cannot hang forever.
  const res = await fetchWithTimeout(url, {
    timeoutMs: DEFAULT_TIMEOUT_MS,
    ...options,
    headers: protectedHeaders(options.headers || {}),
  });
  if (res.status === 401 && !isLoginRequest(url)) expireSession();
  return res;
}

// ── Attach the signed session token to every axios request ─────────────────
// The backend issues it at login but does not verify it yet (Phase 3A Step 4
// adds enforcement). Sending it now means enforcement can be switched on
// without a second frontend change.
API.interceptors.request.use((config) => {
  if (config.timeout === DEFAULT_TIMEOUT_MS) config.timeout = timeoutFor(config.url);
  const token = authService.getToken();
  if (token) {
    config.headers = config.headers || {};
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

/** Wait ms, or reject at once if the request is cancelled meanwhile. */
function waitUnlessAborted(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new axios.CanceledError("canceled"));
    const t = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); reject(new axios.CanceledError("canceled")); }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// ── Responses: expired session, GET retry (P1-5), readable timeouts ────────
API.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error?.response?.status;
    const config = error?.config;
    const url = config?.url || "";
    if (status === 401 && !isLoginRequest(url)) expireSession();

    // Transient failures of a GET are retried a few times; see httpRetry.js
    // for exactly which and why. Anything else fails straight away.
    if (config && !isCancel(error)) {
      const attempt = config.__retryCount || 0;
      const wait = retryDelayMs(error, attempt);
      if (wait != null) {
        config.__retryCount = attempt + 1;
        await waitUnlessAborted(wait, config.signal);
        return API(config);
      }
    }
    if (isTimeout(error)) error.message = timeoutMessage(error);
    return Promise.reject(error);
  }
);

/**
 * Shared cache for cheap admin reads (P1-1, utils/apiCache.js). Keys:
 *   aggregate, ml-status, recs:<route>:<dir>, published:<route>:<dir|*>,
 *   stopzones:<route>:<dir> (public map). Writes drop what they change.
 */
const ADMIN_TTL_MS = 30000;
const apiCache = createApiCache();
const cached = (key, fetcher, { force = false, ttlMs = ADMIN_TTL_MS } = {}) =>
  apiCache.get(key, fetcher, { ttlMs, force });

// ── Auth ───────────────────────────────────────────────────────────────────
export const loginAdmin     = (data) => API.post("/auth/login/admin", data);
export const loginConductor = (data) => API.post("/auth/login/conductor", data);
export const seedUsers      = ()     => API.post("/auth/seed");
export const createUser     = (data) => API.post("/auth/create", data);
export const getConductors  = ()     => API.get("/auth/conductors");

// ── Trip management ────────────────────────────────────────────────────────
export const startTrip = (data)   => API.post("/trip/start-trip", data);
export const endTrip   = (tripId) => API.post(`/trip/end-trip/${tripId}`);
export const exportTrip = (tripId) => API.get(`/trip/export/${tripId}`, { responseType: "blob" });

// ── GPS logging ────────────────────────────────────────────────────────────
// X-Device-Id lets the backend rate-limit each device separately instead of
// putting every phone behind the same IP into one bucket. Authorisation still
// comes from the session token; the header only chooses the bucket.
const deviceHeaders = () => ({ "X-Device-Id": getOrCreateDeviceId() });

/** Live point, one per 3 s tick. Unchanged endpoint. */
export const logGPS = (data) => API.post("/log/", data, { headers: deviceHeaders() });

/** Offline backlog: up to 100 points per request, per-record results. */
export const logGPSBatch = (logs) =>
  API.post("/log/batch", { logs }, { headers: deviceHeaders() });

// ── Analytics ──────────────────────────────────────────────────────────────
/**
 * Trips, readings, time windows, daily comparison and per-trip quality for a
 * Manila service-day range and direction: the one source for the inspector
 * pages' route-wide figures. Cached briefly per scope; Refresh forces.
 */
export const getServiceSummary = ({ dateFrom, dateTo, direction = "ALL" } = {}, { force = false } = {}) => {
  const p = new URLSearchParams();
  if (dateFrom) p.set("date_from", dateFrom);
  if (dateTo) p.set("date_to", dateTo);
  p.set("direction", direction);
  const qs = p.toString();
  return cached(`summary:${qs}`, () => API.get(`/analytics/service-summary?${qs}`), { force });
};
/** Route-constrained display paths + trip-aware demand segments (one direction). */
export const getRouteDisplay = (tripIds, config = {}) =>
  API.get(`/analytics/route-display?trip_ids=${encodeURIComponent(tripIds)}`, config);
/** The display route per direction: the single route line every admin map
 *  draws (the geometry trip paths are cut from and markers sit on). */
export const getRouteGeometry = (config = {}) => API.get("/analytics/route-geometry", config);
/** Verified canonical stops serving a direction (the matcher's own set). */
export const getCanonicalStops = (direction, config = {}) =>
  API.get(`/analytics/canonical-stops${direction ? `?direction=${encodeURIComponent(direction)}` : ""}`, config);
export const runAllAnalytics  = (tripId, eps = 50, minPts = 5, config = {}) =>
  API.get(`/analytics/${encodeURIComponent(tripId)}/run-all?eps_m=${eps}&min_samples=${minPts}`, config);
export const runSensitivity   = (tripId) =>
  API.get(`/analytics/${tripId}/sensitivity`);
export const runOverlap       = (tripAId, tripBId, eps = 75, minPts = 20) =>
  API.get(`/analytics/overlap/${tripAId}/${tripBId}?eps_m=${eps}&min_samples=${minPts}`);
export const getRawLogs       = (tripId, quality = "all", config = {}) =>
  API.get(`/analytics/${tripId}/logs?quality=${quality}`, config);

// ── Admin ──────────────────────────────────────────────────────────────────
/**
 * The admin trip list, shared by every admin page.
 *
 * Ten pages read it and the Trips page used to request it twice per visit.
 * Callers that mount together now share one request, and the result is
 * reused for 30 s. Pass { force: true } from an explicit Refresh. Deleting or
 * importing a trip drops the shared copy.
 */
const sharedAdminTrips = createSharedRequest(() => API.get("/admin/trips"), { ttlMs: 30000 });
export const getAdminTrips = ({ force = false } = {}) => sharedAdminTrips.get({ force });
export const invalidateAdminTrips = () => sharedAdminTrips.invalidate();
export const getAdminStats        = () => API.get("/admin/stats");
export const getAggregateDashboard = ({ force = false } = {}) =>
  cached("aggregate", () => API.get("/admin/aggregate"), { force });

/** After a trip is deleted or imported every cached admin read may change. */
export function invalidateAdminData() {
  invalidateAdminTrips();
  apiCache.invalidate();
}
export const deleteTrip    = (tripId) =>
  API.delete(`/admin/trip/${tripId}`).then((r) => { invalidateAdminData(); return r; });
export const importTripCSV = (file) => {
  const fd = new FormData();
  fd.append("file", file);
  return API.post("/admin/import", fd, {
    headers: { "Content-Type": "multipart/form-data" },
  }).then((r) => { invalidateAdminData(); return r; });
};
  
// ── Stop Zones ─────────────────────────────────────────────────────────────
/** Publishing replaces zones, so every cached zone read is dropped. */
export const publishStopZones  = (routeId, direction) =>
  API.post(`/admin/route/${routeId}/publish-stops?direction=${encodeURIComponent(direction)}`)
    .then((r) => {
      ["published:", "recs:", "stopzones:"].forEach((p) => apiCache.invalidate(p));
      return r;
    });
export const getPublishedStops = (routeId, direction) =>
  cached(`published:${routeId}:${direction}`, () =>
    API.get(`/admin/route/${routeId}/published-stops?direction=${encodeURIComponent(direction)}`));
/** Both directions in one cheap read: { directions: { DIR: { published, stop_zones: <count> } } }. */
export const getPublishedStopsSummary = (routeId) =>
  cached(`published:${routeId}:*`, () => API.get(`/admin/route/${routeId}/published-stops`));
export const getStopZonePreview = (routeId, direction) =>
  API.get(`/admin/route/${routeId}/preview-stops?direction=${encodeURIComponent(direction)}`);

export const getStopZoneRecommendations = (routeId, direction) =>
  cached(`recs:${routeId}:${direction}`, () =>
    API.get(`/stop-zones/recommendations?route_id=${encodeURIComponent(routeId)}&direction=${encodeURIComponent(direction)}`));

/**
 * Public published stop zones (passenger map). Anonymous, so plain fetch with
 * no API key, as before. Cached per direction for a minute: toggling the
 * direction back no longer refetches.
 */
export const getPublicStopZones = (routeId, direction) =>
  cached(`stopzones:${routeId}:${direction}`, () =>
    // 10 s timeout (R7); a timeout rejects, so nothing is cached and the
    // next request simply tries again.
    fetchWithTimeout(`${import.meta.env.VITE_API_URL}/public/route/${routeId}/stop-zones?direction=${encodeURIComponent(direction)}`, {
      read: (r) => { if (!r.ok) throw new Error(r.status); return r.json(); },
    }),
  { ttlMs: 60000 });

export const getActionItems = () => API.get("/admin/action-items");

// ── ML / Random Forest — router prefix is /api/clusters (not /clusters) ────
export const getMlStatus       = ()     => cached("ml-status", () => API.get("/api/clusters/ml-status"));
export const runMlRandomForest = (body) =>
  API.post("/api/clusters/ml-random-forest", body).then((r) => { apiCache.invalidate("ml-status"); return r; });

// ── Algorithm comparison (merged across all trips) ──────────────────────────
export const runMergedCompare = (tripIds, epsM = 50, minSamples = 5) =>
  API.get(`/analytics/merged/compare?trip_ids=${encodeURIComponent(tripIds.join(","))}&eps_m=${epsM}&min_samples=${minSamples}`);

/**
 * Full analytical pipeline across several trips combined.
 *
 * This is the manuscript-faithful corridor aggregation: every figure it
 * returns is computed PER GPS LOG RECORD and then aggregated, which is the
 * method described in sections 3.10.3 to 3.10.5. It reports the three-way
 * GPS quality split, per-record demand tiers, per-record load factor by
 * operating period, the per-record time distribution, and the DBSCAN
 * clusters, plus source_trips and total_logs as denominators.
 *
 * Prefer this over /admin/aggregate for any figure an inspector reads as a
 * corridor statistic. /admin/aggregate bins whole trips — one period from
 * the trip's start hour, one tier from the trip's maximum occupancy — so its
 * distributions are trip counts, not record counts, and cannot be compared
 * with the manuscript's tables.
 *
 * The backend caps this at 50 trip ids per call.
 */
export { MERGED_TRIP_LIMIT };   // single definition: utils/corridorSelection.js

export const runMergedAll = (tripIds, epsM = 50, minSamples = 5) =>
  API.get(`/analytics/merged/run-all?trip_ids=${encodeURIComponent(tripIds.join(","))}&eps_m=${epsM}&min_samples=${minSamples}`);

// ── Per-trip research endpoints ──────────────────────────────────────────────
export const getTripPipeline    = (tripId, config = {})           => API.get(`/analytics/${encodeURIComponent(tripId)}/pipeline`, config);
export const getTripSensitivity = (tripId, config = {})           => API.get(`/analytics/${encodeURIComponent(tripId)}/sensitivity`, config);
/* The three clustering variants the Analytics Engine compares. They were
   the only analytics endpoints without a wrapper, so that page reached for
   raw fetch and ended up with its own data layer. */
export const runTripDBSCAN = (tripId, epsM = 50, minSamples = 5, config = {}) =>
  API.get(`/analytics/${encodeURIComponent(tripId)}/dbscan?eps_m=${epsM}&min_samples=${minSamples}`, config);

export const runTripDBSCANKalman = (tripId, epsM = 50, minSamples = 5, config = {}) =>
  API.get(`/analytics/${encodeURIComponent(tripId)}/dbscan-kalman?eps_m=${epsM}&min_samples=${minSamples}`, config);

export const runTripWDBSCAN = (tripId, epsM = 50, minSamples = 5, config = {}) =>
  API.get(`/analytics/${encodeURIComponent(tripId)}/wdbscan?eps_m=${epsM}&min_samples=${minSamples}`, config);

export const getTripEvaluate    = (tripId, epsM = 50, minSamples = 5, config = {}) =>
  API.get(`/analytics/${encodeURIComponent(tripId)}/evaluate?eps_m=${epsM}&min_samples=${minSamples}`, config);

export default API;
