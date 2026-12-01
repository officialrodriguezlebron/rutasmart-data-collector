import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_OPTIONS } from "../config/basemap";
import { routeLine, ROUTE_CENTER } from "../data/routeGeometry";
import { DIR_LABEL, statusFor, hasPosition, agoText, escapeHtml } from "./publicStatus";
import { DEMO_LABEL, DEMO_TICK_MS } from "../utils/demoJeep";
import "./LiveRouteMap.css";

/**
 * Live vehicle map for the public passenger page.
 *
 * Imperative Leaflet, created once. Markers are kept in a ref keyed by trip
 * and moved in place, so a poll never rebuilds the layer (no flicker, popups
 * stay open); only vehicles that appear or disappear touch it.
 *
 * Real jeepneys arrive already classified (PublicDashboard): `_fresh` is
 * "live" (current position) or "stale" (last known place, drawn faded and
 * dashed and labelled "last seen"). Jeepneys that stopped reporting are not
 * passed in: an old coordinate is never drawn as a vehicle.
 *
 * The simulated jeepney is a separate, distinct marker (square, purple,
 * "DEMO") driven by `demo` (utils/demoJeep.js). It is never counted, never
 * framed by fitBounds and never shares a layer with real vehicles. It moves
 * once a second only while the page is visible, and not at all when the
 * viewer prefers reduced motion. Every timer and listener is removed on
 * unmount.
 */

function idSignature(list) {
  return list.map((j) => j.trip_id).sort().join("|");
}

function popupHtml(j) {
  const st = statusFor(j);
  const stale = j._fresh === "stale";
  const over = j.occupancy > j.capacity;
  return `
    <div class="lrm-popup">
      <div class="lrm-popup-code">${escapeHtml(j.jeep_code ?? "Jeepney")}</div>
      <div class="lrm-popup-dir">${escapeHtml(DIR_LABEL[j.direction] || j.direction || "")}</div>
      <div class="lrm-popup-count">
        <strong>${Number(j.occupancy)} / ${Number(j.capacity)}</strong> passengers
        ${over ? `<span class="lrm-popup-over">${Number(j.occupancy) - Number(j.capacity)} over</span>` : ""}
      </div>
      <div class="lrm-popup-pct">${Math.round(Number(j.occupancy_pct))}% full</div>
      <div class="lrm-popup-status" style="color:${st.color}">${escapeHtml(st.label)}</div>
      <div class="lrm-popup-time">${stale ? "Last seen" : "Updated"} ${escapeHtml(agoText(j._age))}</div>
      ${stale ? `<div class="lrm-popup-stale">Not updated recently — this is where it was last
         seen, not necessarily where it is now.</div>` : ""}
    </div>`;
}

function markerIcon(j) {
  const st = statusFor(j);
  const stale = j._fresh === "stale";
  const raw = String(j.jeep_code || "?").replace(/^MR-?/i, "");
  const label = escapeHtml(raw);
  // Pill width from the code length, so the marker stays centred on its position.
  const w = Math.max(46, Math.round(16 + raw.length * 7.5));
  return L.divIcon({
    className: "",
    html: `<div class="lrm-pin${stale ? " is-stale" : ""}" style="--pin:${st.color}">
             <span class="lrm-pin-label">${label}</span>
             <span class="lrm-pin-pct">${stale ? "seen" : `${Math.round(Number(j.occupancy_pct))}%`}</span>
           </div>`,
    iconSize: [w, 46],
    iconAnchor: [w / 2, 23],
  });
}

const DEMO_ICON = L.divIcon({
  className: "",
  html: `<div class="lrm-demo" aria-hidden="true"><span>DEMO</span></div>`,
  iconSize: [44, 32],
  iconAnchor: [22, 16],
});

function demoPopupHtml(direction) {
  return `
    <div class="lrm-popup">
      <div class="lrm-popup-code">${escapeHtml(DEMO_LABEL)}</div>
      <div class="lrm-popup-dir">Shown going ${escapeHtml(DIR_LABEL[direction] || "")}</div>
      <div class="lrm-popup-stale" style="color:rgba(255,255,255,0.8)">Not a real vehicle — do not wait
        for it. It shows how a jeepney appears on this map, moving along the route at about four
        times real speed. It is not counted as an active jeepney.</div>
    </div>`;
}

function prefersReducedMotion() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export default function LiveRouteMap({ jeepneys = [], direction = "all", height, demo = null }) {
  const elRef = useRef(null);
  const mapRef = useRef(null);
  const markersRef = useRef(new Map());
  const corridorRef = useRef(null);
  const lastFitRef = useRef("");
  const demoMarkerRef = useRef(null);

  // ── Create the map once (effects below run after it, in this order) ────
  useEffect(() => {
    if (!elRef.current || mapRef.current) return undefined;
    const map = L.map(elRef.current, {
      center: ROUTE_CENTER,
      zoom: 12,
      scrollWheelZoom: true,
      zoomControl: true,
      attributionControl: true,   // OSM attribution is a licence condition
      tap: true,
    });
    L.tileLayer(TILE_URL, { ...TILE_OPTIONS }).addTo(map);
    mapRef.current = map;
    // Leaflet must re-measure when the container changes size (rotation,
    // on-screen keyboard, WebView toolbar showing or hiding).
    const resize = () => map.invalidateSize();
    const t = setTimeout(resize, 200);
    window.addEventListener("resize", resize);
    window.addEventListener("orientationchange", resize);
    const markers = markersRef.current;
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", resize);
      window.removeEventListener("orientationchange", resize);
      map.remove();
      mapRef.current = null;
      demoMarkerRef.current = null;
      markers.clear();
    };
  }, []);

  // ── Approved route line (data/routeGeometry.js), redrawn only when the
  //    direction filter changes. The demo marker moves along these same lines.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (corridorRef.current) {
      map.removeLayer(corridorRef.current);
      corridorRef.current = null;
    }
    const paths =
      direction === "MALANDAY-RECTO" ? [[routeLine("MALANDAY-RECTO"), "#42a5f5"]]
        : direction === "RECTO-MALANDAY" ? [[routeLine("RECTO-MALANDAY"), "#00b4d8"]]
          : [[routeLine("MALANDAY-RECTO"), "#42a5f5"], [routeLine("RECTO-MALANDAY"), "#00b4d8"]];
    corridorRef.current = L.layerGroup(
      paths.map(([pts, color]) =>
        L.polyline(pts, { color, weight: 3, opacity: 0.5, lineJoin: "round", interactive: false })),
    ).addTo(map);
  }, [direction]);

  // ── Real vehicles: move what exists, add what is new, drop what left ───
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const plottable = jeepneys.filter((j) => hasPosition(j) && (j._fresh === "live" || j._fresh === "stale"));
    const seen = new Set();

    plottable.forEach((j) => {
      seen.add(j.trip_id);
      const pos = [j.last_lat, j.last_lon];
      const alt = `${j.jeep_code}, ${statusFor(j).label}${j._fresh === "stale" ? `, last seen ${agoText(j._age)}` : ""}`;
      const existing = markersRef.current.get(j.trip_id);
      if (existing) {
        existing.setLatLng(pos);
        existing.setIcon(markerIcon(j));
        existing.setPopupContent(popupHtml(j));
        const el = existing.getElement?.();
        if (el) { el.setAttribute("aria-label", alt); el.setAttribute("title", alt); }
      } else {
        const m = L.marker(pos, { icon: markerIcon(j), keyboard: true, alt, title: alt, zIndexOffset: 500 })
          .bindPopup(popupHtml(j), { className: "lrm-popup-wrap", maxWidth: 260 })
          .addTo(map);
        markersRef.current.set(j.trip_id, m);
      }
    });

    markersRef.current.forEach((m, id) => {
      if (!seen.has(id)) {
        map.removeLayer(m);
        markersRef.current.delete(id);
      }
    });

    // Re-frame only when the set of REAL vehicles changes (never for the demo).
    const sig = idSignature(plottable) + "|" + direction;
    if (sig !== lastFitRef.current && plottable.length > 0) {
      lastFitRef.current = sig;
      const b = L.latLngBounds(plottable.map((j) => [j.last_lat, j.last_lon]));
      if (b.isValid()) {
        map.fitBounds(b, { padding: [60, 60], maxZoom: plottable.length === 1 ? 15 : 14 });
      }
    }
    if (plottable.length === 0) lastFitRef.current = "";
  }, [jeepneys, direction]);

  // ── Simulated jeepney ──────────────────────────────────────────────────
  const demoOn = Boolean(demo?.enabled && demo?.path?.ok);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return undefined;
    if (!demoOn) {
      if (demoMarkerRef.current) { map.removeLayer(demoMarkerRef.current); demoMarkerRef.current = null; }
      return undefined;
    }
    const path = demo.path;
    const first = path.at(Date.now());
    const marker = L.marker(first.latlng, {
      icon: DEMO_ICON, keyboard: true, alt: DEMO_LABEL, title: DEMO_LABEL, zIndexOffset: 100,
    }).bindPopup(demoPopupHtml(first.direction), { className: "lrm-popup-wrap", maxWidth: 260 }).addTo(map);
    const el = marker.getElement?.();
    if (el) el.setAttribute("aria-label", DEMO_LABEL);
    demoMarkerRef.current = marker;

    let timer = null;
    let lastDir = first.direction;
    const tick = () => {
      const p = path.at(Date.now());
      marker.setLatLng(p.latlng);
      if (p.direction !== lastDir) { lastDir = p.direction; marker.setPopupContent(demoPopupHtml(p.direction)); }
    };
    const start = () => { if (timer == null && !prefersReducedMotion()) timer = setInterval(tick, DEMO_TICK_MS); };
    const stop = () => { if (timer != null) { clearInterval(timer); timer = null; } };
    const onVis = () => { if (document.visibilityState === "hidden") stop(); else { tick(); start(); } };
    if (document.visibilityState !== "hidden") start();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVis);
      map.removeLayer(marker);
      demoMarkerRef.current = null;
    };
  }, [demoOn, demo]);

  return (
    <div className="lrm-wrap" style={height ? { height } : undefined}>
      <div ref={elRef} className="lrm-canvas" role="region" aria-label="Map of jeepneys on the Malanday to Recto route" />
      <div className="lrm-legend" aria-hidden="true">
        <span><i className="lrm-key lrm-key--live" /> Real jeepney</span>
        <span><i className="lrm-key lrm-key--stale" /> Last seen (not current)</span>
        {demoOn && <span><i className="lrm-key lrm-key--demo" /> Simulated — demo only</span>}
      </div>
    </div>
  );
}
