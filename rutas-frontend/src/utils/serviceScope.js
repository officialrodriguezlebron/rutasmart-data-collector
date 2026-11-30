/**
 * Service scope: one definition of "which trips does this screen describe",
 * plus the shared wording rules for the inspector pages.
 *
 * Overview, Demand Hotspots, Stop Zones and Trips all read their trips and
 * route-wide figures from GET /analytics/service-summary for the same scope,
 * so one date and direction selection gives the same trips, readings and
 * denominators everywhere. The scope lives in the URL (?date= or
 * ?from=&to=, and ?dir=), so it survives navigation, reloads and bookmarks.
 *
 * Everything here is pure, so it is unit-tested (serviceScope.test.js).
 */

export const TIMEZONE = "Asia/Manila";

export const DIRECTIONS = ["MALANDAY-RECTO", "RECTO-MALANDAY"];

export const DIRECTION_LABEL = {
  ALL: "Both directions",
  "MALANDAY-RECTO": "Malanday → Recto",
  "RECTO-MALANDAY": "Recto → Malanday",
};

/**
 * Time windows, Manila time. The same boundaries as the backend's
 * categorise_time (app/analytics/algorithms.py); every chart, table, tooltip
 * and export uses these names and ranges.
 */
export const TIME_WINDOWS = [
  { name: "Morning Peak",   range: "06:00–08:59" },
  { name: "Midday",         range: "09:00–15:59" },
  { name: "Afternoon Peak", range: "16:00–18:59" },
  { name: "Off-Peak",       range: "19:00–05:59", note: "evening and early morning" },
];
export const WINDOW_RANGE = Object.fromEntries(TIME_WINDOWS.map((w) => [w.name, w.range]));
export const windowLabel = (name) =>
  WINDOW_RANGE[name] ? `${name} (${WINDOW_RANGE[name]})` : name;

/** Minimum distinct trips before a pattern is stated as a finding. */
export const MIN_TRIPS_FOR_FINDING = 3;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (s) => typeof s === "string" && DATE_RE.test(s);

/**
 * Read the scope from URL search params.
 *   ?date=YYYY-MM-DD            one service day
 *   ?from=YYYY-MM-DD&to=...     a range of service days (inclusive)
 *   ?dir=MALANDAY-RECTO|RECTO-MALANDAY|ALL
 * Missing dates mean "latest service day with completed trips", resolved
 * once the available days are known. allowAll=false forces one direction
 * (maps and stop areas are per direction).
 */
export function parseScope(params, { allowAll = true, defaultDirection = "ALL" } = {}) {
  const get = (k) => (params && typeof params.get === "function" ? params.get(k) : null);
  let direction = get("dir") || defaultDirection;
  if (!["ALL", ...DIRECTIONS].includes(direction)) direction = defaultDirection;
  if (!allowAll && direction === "ALL") direction = DIRECTIONS[0];

  const date = get("date");
  let from = get("from");
  let to = get("to");
  if (isDate(date)) return { dateFrom: date, dateTo: date, direction, explicit: true };
  if (isDate(from) || isDate(to)) {
    from = isDate(from) ? from : to;
    to = isDate(to) ? to : from;
    if (from > to) [from, to] = [to, from];
    return { dateFrom: from, dateTo: to, direction, explicit: true };
  }
  return { dateFrom: null, dateTo: null, direction, explicit: false };
}

/** The URL params for a scope (the inverse of parseScope). */
export function scopeToParams({ dateFrom, dateTo, direction }) {
  const p = new URLSearchParams();
  if (dateFrom && dateTo && dateFrom === dateTo) p.set("date", dateFrom);
  else if (dateFrom || dateTo) {
    if (dateFrom) p.set("from", dateFrom);
    if (dateTo) p.set("to", dateTo);
  }
  if (direction && direction !== "ALL") p.set("dir", direction);
  return p;
}

/** Fill an unset date with the latest available service day. */
export function resolveScope(scope, availableDays) {
  if (scope.dateFrom) return scope;
  const latest = availableDays?.[0]?.date ?? null;
  return { ...scope, dateFrom: latest, dateTo: latest };
}

export const isSingleDay = (s) => Boolean(s.dateFrom) && s.dateFrom === s.dateTo;

/** "5 Nov 2026" from "2026-11-05" (a calendar date, no time zone shift). */
export function fmtDay(iso) {
  if (!isDate(iso)) return "—";
  const [y, m, d] = iso.split("-").map(Number);
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** Human description of the scope, e.g. "5 Nov 2026 · Malanday → Recto". */
export function describeScope(s) {
  const days = !s.dateFrom ? "No service day selected"
    : isSingleDay(s) ? fmtDay(s.dateFrom)
      : `${fmtDay(s.dateFrom)} to ${fmtDay(s.dateTo)}`;
  return `${days} · ${DIRECTION_LABEL[s.direction] ?? s.direction}`;
}

/** Clock time in Manila for an ISO instant (UTC "Z" or naive UTC). */
export function manilaTime(iso) {
  if (!iso) return "—";
  const d = new Date(/Z$|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TIMEZONE });
}

/** Percent, or the honest empty value. Never renders a missing value as 0%. */
export function fmtPct(v, digits = 0, empty = "No observations") {
  return v == null || Number.isNaN(Number(v)) ? empty : `${Number(v).toFixed(digits)}%`;
}

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Eligible trip ids of one direction, newest first, as the summary lists them. */
export function eligibleIdsFor(summary, direction) {
  if (!summary) return [];
  const rows = summary.trips ?? [];
  return rows
    .filter((t) => t.eligible && (direction === "ALL" || t.direction === direction))
    .map((t) => t.trip_id);
}

/**
 * Where an obsolete admin URL now lives. Compatible filters (date, from, to,
 * dir/direction) and a trip id are carried over.
 */
export function legacyRedirect(pathname, search = "") {
  const q = new URLSearchParams(search);
  const keep = new URLSearchParams();
  for (const k of ["date", "from", "to"]) if (q.get(k)) keep.set(k, q.get(k));
  const dir = q.get("dir") || q.get("direction");
  if (dir && ["ALL", ...DIRECTIONS].includes(dir)) keep.set("dir", dir);

  let to = "/admin/overview";
  if (pathname === "/analytics") {
    const tab = q.get("tab");
    if (q.get("trip")) { to = "/admin/trips"; keep.set("trip", q.get("trip")); }
    else if (tab === "dbscan" || tab === "stops") to = "/admin/stop-zones";
    else if (["time", "demand", "loadfactor", "load", "compare"].includes(tab)) to = "/admin/map";
  } else if (["/admin/demand", "/admin/corridors"].includes(pathname)) {
    to = "/admin/map";
  } else if (["/admin/evaluate", "/admin/sensitivity", "/admin/overlap", "/admin/zones"].includes(pathname)) {
    to = "/admin/stop-zones";
  } else if (pathname === "/admin/pipeline") {
    to = "/admin/trips";
    if (q.get("trip")) keep.set("trip", q.get("trip"));
  }
  const qs = keep.toString();
  return qs ? `${to}?${qs}` : to;
}

// ── Findings ─────────────────────────────────────────────────────────────────

const busiestWindow = (rows) => rows
  .filter((r) => r.readings > 0 && r.mean_load_factor_pct != null)
  .sort((a, b) => b.mean_load_factor_pct - a.mean_load_factor_pct)[0] ?? null;

/** The window with the highest reading-weighted mean load in a direction. */
export function peakWindow(summary, direction) {
  const rows = (summary?.windows ?? []).filter((w) => w.direction === direction);
  return busiestWindow(rows);
}

/**
 * Operator-facing stop-area findings from detected stop clusters.
 *
 * A cluster is where vehicles repeatedly stopped. Boarding and alighting are
 * not recorded by the app, so a stop area is a place to observe, never proof
 * of passenger demand. Ranked by distinct supporting trips, never by GPS
 * points (a vehicle parked for 10 minutes logs ~200 points on one trip).
 */
export function stopAreaFindings(clusters, { directionTrips, labelOf }) {
  return (clusters ?? [])
    .filter((c) => c.cluster_type !== "MOVING")
    .map((c) => {
      const trips = c.trip_count ?? null;
      const byWin = Object.entries(c.trips_by_period ?? {}).sort((a, b) => b[1] - a[1]);
      const label = labelOf(c);
      const verified = label.tone === "named";
      const caveats = [];
      if (trips != null && trips < MIN_TRIPS_FOR_FINDING) caveats.push(`Seen on only ${plural(trips, "trip")} — treat as a lead, not a pattern.`);
      if (!verified) caveats.push("Inferred location — verify on the route.");
      if (c.load_factor_pct > 100) caveats.push("Mean occupancy above seated capacity here — standing passengers or a counting error; check on site.");
      return {
        cluster: c,
        label,
        verified,
        trips,
        vehicles: c.vehicle_count ?? null,
        visits: c.visit_count ?? null,
        readings: c.point_count,
        share: trips != null && directionTrips ? Math.round((trips / directionTrips) * 100) : null,
        topWindow: byWin[0] ? { name: byWin[0][0], trips: byWin[0][1] } : null,
        meanLoad: c.load_factor_pct ?? null,
        caveats,
        strong: trips != null && trips >= MIN_TRIPS_FOR_FINDING,
      };
    })
    .sort((a, b) => (b.trips ?? -1) - (a.trips ?? -1) || (b.visits ?? 0) - (a.visits ?? 0));
}

/** One sentence for a stop-area finding, only claiming what was measured. */
export function stopAreaSentence(f, directionTrips) {
  if (f.trips == null) return `Vehicles repeatedly stopped near ${f.label.text}.`;
  const of = directionTrips ? ` of ${directionTrips}` : "";
  const when = f.topWindow ? `, most often in the ${windowLabel(f.topWindow.name)} window` : "";
  return `Vehicles stopped near ${f.label.text} on ${f.trips}${of} trips${when}.`;
}

export function stopAreaFollowUp(f) {
  if (!f.strong) return "Too few trips to act on. Keep collecting before drawing a conclusion.";
  return f.verified
    ? "If this matches a known boarding point, consider observing boarding there during that window."
    : "Confirm on the route whether this is a boarding point, a terminal queue or traffic before acting on it.";
}

/**
 * "What needs attention": short, evidence-backed prompts. Each carries the
 * observation, the number behind it, its scope, and a conditional follow-up.
 * Nothing is emitted when the evidence is too thin.
 */
export function attentionItems(summary) {
  if (!summary) return [];
  const items = [];
  const totalTrips = summary.totals?.trips ?? 0;
  if (totalTrips === 0) return items;
  if (totalTrips < MIN_TRIPS_FOR_FINDING) {
    items.push({
      tone: "info",
      title: `Only ${plural(totalTrips, "trip")} observed`,
      body: "Too few trips for patterns. Figures describe these trips only.",
      action: "Collect more trips on this day before drawing conclusions.",
    });
    return items;
  }
  for (const w of summary.windows ?? []) {
    if (w.direction === "ALL" || w.trips < MIN_TRIPS_FOR_FINDING || w.mean_load_factor_pct == null) continue;
    const scope = `${DIRECTION_LABEL[w.direction]}, ${windowLabel(w.window)}, ${w.trips} trips`;
    if (w.mean_load_factor_pct > 100) {
      items.push({
        tone: "attention",
        title: `Crowded: ${w.window}, ${DIRECTION_LABEL[w.direction]}`,
        body: `Mean occupancy was ${w.mean_load_factor_pct.toFixed(0)}% of seats (${w.above_capacity_pct?.toFixed(0)}% of readings above seated capacity).`,
        scope,
        action: "Consider checking departure spacing in this window.",
        link: { to: "/admin/map", label: "See time windows", scoped: true },
      });
    } else if (w.above_capacity_pct != null && w.above_capacity_pct >= 25) {
      items.push({
        tone: "watch",
        title: `Often full: ${w.window}, ${DIRECTION_LABEL[w.direction]}`,
        body: `${w.above_capacity_pct.toFixed(0)}% of readings were above seated capacity (mean ${w.mean_load_factor_pct.toFixed(0)}% of seats).`,
        scope,
        action: "Watch this window; if it repeats on other days, review departure spacing.",
        link: { to: "/admin/map", label: "See time windows", scoped: true },
      });
    } else if (w.mean_load_factor_pct < 30) {
      items.push({
        tone: "info",
        title: `Light loads: ${w.window}, ${DIRECTION_LABEL[w.direction]}`,
        body: `Mean occupancy was ${w.mean_load_factor_pct.toFixed(0)}% of seats.`,
        scope,
        action: "If this repeats on other days, review whether departures match observed loads.",
        link: { to: "/admin/map", label: "See time windows", scoped: true },
      });
    }
  }
  const weak = (summary.trips ?? []).filter((t) => t.eligible && t.quality_status === "Weak GPS");
  if (weak.length) {
    items.push({
      tone: "watch",
      title: `${plural(weak.length, "trip")} with weak GPS`,
      body: "Their passenger counts still count; their stop locations are less certain.",
      scope: `${weak.length} of ${totalTrips} eligible trips`,
      action: "Check these trips before relying on stop areas from them.",
      link: { to: "/admin/trips", label: "Open Trips", scoped: true },
    });
  }
  const order = { attention: 0, watch: 1, info: 2 };
  return items.sort((a, b) => order[a.tone] - order[b.tone]);
}

/** A page path carrying the scope, e.g. "/admin/map?date=2026-11-05&dir=RECTO-MALANDAY". */
export function scopedPath(path, scope, extra = {}) {
  const p = scopeToParams(scope);
  for (const [k, v] of Object.entries(extra)) if (v != null) p.set(k, v);
  const qs = p.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * The route summary as CSV rows, from the same service-summary response the
 * pages render, with the same labels, units, scope and empty values.
 */
export function summaryCsvRows(summary, scopeText) {
  if (!summary) return [];
  const na = (v) => (v == null ? "No observations" : v);
  const t = summary.totals;
  return [
    ["RutaSmart route summary"],
    ["Scope", scopeText],
    ["Time zone", "Asia/Manila (service day = Manila date of trip start)"],
    ["Counted trips", summary.eligibility.rule],
    ["Not counted", Object.entries(summary.eligibility.excluded).map(([k, n]) => `${k}: ${n}`).join("; ") || "none"],
    ["Aggregation", summary.aggregation],
    [],
    ["Totals", "Trips", "Vehicles", "Readings", "Mean load factor (% of seats)", "Readings above seated capacity (%)", "Most aboard"],
    ["All counted trips", t.trips, t.vehicles, t.readings, na(t.mean_load_factor_pct), na(t.above_capacity_pct), t.max_occupancy ?? ""],
    ...Object.entries(summary.by_direction).map(([d, s]) => [
      DIRECTION_LABEL[d], s.trips, s.vehicles, s.readings, na(s.mean_load_factor_pct), na(s.above_capacity_pct), s.max_occupancy ?? "",
    ]),
    [],
    ["Direction", "Time window", "Range (Manila)", "Trips", "Vehicles", "Readings", "Mean load factor (% of seats)", "Readings above seated capacity (%)", "Most aboard"],
    ...summary.windows.map((w) => [
      DIRECTION_LABEL[w.direction] ?? w.direction, w.window, w.range, w.trips, w.vehicles, w.readings,
      na(w.mean_load_factor_pct), na(w.above_capacity_pct), w.max_occupancy ?? "",
    ]),
    [],
    ["Service day", "Trips", "Vehicles", "Readings", "Mean load factor (% of seats)", "Readings above seated capacity (%)"],
    ...summary.days.map((d) => [d.date, d.trips, d.vehicles, d.readings, na(d.mean_load_factor_pct), na(d.above_capacity_pct)]),
    [],
    ["Trip ID", "Service day", "Start (Manila)", "Direction", "Vehicle", "Status", "Counted", "Reason not counted",
      "Duration (min)", "Readings", "GPS good", "GPS acceptable", "GPS poor", "GPS quality",
      "Mean load factor (% of seats)", "Seats recorded", "Most aboard"],
    ...summary.trips.map((r) => [
      r.trip_id, r.service_day, manilaTime(r.start_time), DIRECTION_LABEL[r.direction] ?? r.direction, r.vehicle,
      r.status, r.eligible ? "yes" : "no", r.exclusion_reason ?? "", r.duration_min ?? "", r.readings,
      r.gps.good, r.gps.acceptable, r.gps.poor, r.quality_status, na(r.mean_load_factor_pct), r.capacity,
      r.max_occupancy ?? "",
    ]),
  ];
}
