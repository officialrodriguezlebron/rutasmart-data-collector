/**
 * PassengerStopMap: where recorded jeepneys stop, for passengers.
 *
 * The zones are the published stop zones (GET /public/route/:id/stop-zones):
 * places where the GPS of recorded trips shows vehicles dwelling. They are
 * observed VEHICLE stops, not measured boardings, alightings or demand, and
 * every label here says so. Each zone also says whether it is a verified stop
 * (canonical_stop_match from the backend) or inferred from GPS only.
 *
 * The line is the approved route geometry (data/routeGeometry.js) for the
 * chosen direction; the published coordinates were snapped onto that same
 * line by the backend, and the terminals are the line's own end points.
 *
 * The map is shown in the page straight away (no "View map" card or
 * full-screen overlay); it is rebuilt when the direction changes.
 */
import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TILE_URL, TILE_OPTIONS } from "../config/basemap";

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl:       "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl:     "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

import { routeLine, ROUTE_CENTER } from "../data/routeGeometry";
import { terminalsFor, getTier, stopBasis, peakLabel, OBSERVED_NOTE } from "./passengerStopLabels";
import { nearestOnLine } from "../utils/geo";
import { getPublicStopZones } from "../services/api";
import { zoneDisplayName } from "../utils/adminFormatters";

/** Text for the Leaflet tooltip HTML string. */
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const DIR_LABELS = {
  "MALANDAY-RECTO": "Malanday → Recto",
  "RECTO-MALANDAY": "Recto → Malanday",
};


// ── The map, in the page ──────────────────────────────────────────────────
function PassengerMap({ zones, direction, meta }) {
  const mapEl  = useRef(null);
  const mapRef = useRef(null);
  const mksRef = useRef([]);
  const [sel,    setSel]    = useState(null);
  const [filter, setFilter] = useState("all");

  // The approved line for this direction; published zones already lie on it
  // (the backend snapped them to the same line), so this only guards drift.
  const corridor = routeLine(direction);
  const total    = zones.length;
  const snapped = zones.map(z => {
    const { point } = nearestOnLine([z.lat, z.lon], corridor);
    return { ...z, lat: point[0], lon: point[1], basis: stopBasis(z) };
  });
  const verifiedN = snapped.filter(z => z.basis.verified).length;

  // Init map — draw road and terminals immediately, no waiting
  useEffect(() => {
    if (!mapEl.current || mapRef.current) return;
    const map = L.map(mapEl.current, {
      center: ROUTE_CENTER, zoom: 12,
      scrollWheelZoom: true, zoomControl: true, attributionControl: true,
    });
    // Basemap comes from the shared config (see src/config/basemap.js).
    L.tileLayer(TILE_URL, { ...TILE_OPTIONS }).addTo(map);

    // The approved route line for this direction (no GPS track, no async)
    L.polyline(corridor, {
      color:"#42a5f5", weight:3, opacity:0.65,
      lineJoin:"round", lineCap:"round",
    }).addTo(map);

    // Terminal labels
    terminalsFor(direction).forEach(([la, lo, lbl]) =>
      L.marker([la, lo], { icon: L.divIcon({
        html: `<div style="background:rgba(5,15,30,.92);border:2px solid #42a5f5;
          border-radius:8px;padding:4px 10px;font-family:'DM Sans',sans-serif;
          font-size:11px;font-weight:700;color:#fff;white-space:nowrap;
          box-shadow:0 2px 8px rgba(0,0,0,.5)">${lbl}</div>`,
        className:"", iconSize:null, iconAnchor:[40,42],   // sized by its text; sits above the end point so the stop there stays visible
      })}).addTo(map)
    );

    // Fit to corridor extent
    const b = L.latLngBounds(corridor.map(c => [c[0], c[1]]));
    if (b.isValid()) map.fitBounds(b, { padding:[40,40], maxZoom:14 });

    mapRef.current = map;
    setTimeout(() => map.invalidateSize(), 200);
    return () => { map.remove(); mapRef.current = null; };
  }, []); // eslint-disable-line

  // Draw stop markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    mksRef.current.forEach(m => map.removeLayer(m));
    mksRef.current = [];

    const visible = filter === "all"     ? snapped
      : filter === "frequent" ? snapped.filter(z => z.rank/total <= 0.15)
      : snapped.filter(z => z.rank/total <= 0.45);

    visible.forEach(zone => {
      const tier  = getTier(zone.rank, total);
      const isSel = sel === zone.cluster_id;

      if (isSel) mksRef.current.push(
        L.circleMarker([zone.lat, zone.lon], {
          radius:tier.r+14, color:tier.color, fillColor:tier.color, fillOpacity:0.18, weight:0,
        }).addTo(map)
      );

      // Solid ring: a verified stop. Dashed ring: inferred from GPS only.
      const ring = L.circleMarker([zone.lat, zone.lon], {
        radius:tier.r+3, color:"#fff", fillColor:"transparent", fillOpacity:0,
        weight:isSel?2.5:1.8, opacity:isSel?1:(zone.basis.verified ? 0.6 : 0.45),
        dashArray: zone.basis.verified ? null : "3 3",
      }).addTo(map);

      const dot = L.circleMarker([zone.lat, zone.lon], {
        radius:tier.r, color:"transparent",
        fillColor:tier.color, fillOpacity:isSel?1:0.88, weight:0,
      }).addTo(map);

      dot.bindTooltip(`
        <div style="font-family:'DM Sans',sans-serif;min-width:190px;line-height:1.6;padding:4px 2px">
          <div style="font-weight:800;font-size:13px;color:#111;margin-bottom:2px">
            ${esc(zoneDisplayName(zone.name) || "Stop area")}
          </div>
          <div style="font-size:11px;color:#666;margin-bottom:3px">
            ${esc(tier.badge)}
          </div>
          <div style="font-size:11px;color:#555;margin-bottom:3px">${esc(zone.basis.text)}</div>
          <div style="font-size:11px;color:#555;border-top:1px solid #eee;padding-top:5px;margin-top:3px">
            ${esc(tier.desc)}<br/>
            <span style="color:#1976d2;font-weight:600">${esc(peakLabel(zone.peak_period))}</span>
          </div>
        </div>
      `, { sticky:true, opacity:0.98, maxWidth:260, direction:"top" });

      const click = () => setSel(p => p === zone.cluster_id ? null : zone.cluster_id);
      dot.on("click", click); ring.on("click", click);
      mksRef.current.push(ring, dot);

    });
  }, [snapped, sel, filter, total]);

  const selZone = snapped.find(z => z.cluster_id === sel);
  const selTier = selZone ? getTier(selZone.rank, total) : null;
  const freqN   = snapped.filter(z => z.rank/total <= 0.15).length;
  const regN    = snapped.filter(z => z.rank/total <= 0.45).length;
  const isRet   = direction === "RECTO-MALANDAY";

  return (
    <section aria-label="Where jeepneys stop" className="szm-inline" style={{ position:"relative", display:"flex",
      flexDirection:"column", background:"#050f1e", fontFamily:"'DM Sans',sans-serif",
      borderRadius:14, overflow:"hidden", border:"1px solid rgba(255,255,255,.10)" }}>

      {/* Top bar */}
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between",
        padding:"13px 16px", background:"rgba(5,15,30,.96)",
        borderBottom:"1px solid rgba(255,255,255,.10)",
        backdropFilter:"blur(20px)", flexShrink:0, zIndex:2 }}>
        <div>
          <h2 style={{ margin:0, fontWeight:800, fontSize:16, color:"#fff", letterSpacing:"-0.3px" }}>
            Where jeepneys stop
          </h2>
          <div style={{ fontSize:11, color:"rgba(255,255,255,.62)", marginTop:2 }}>
            {DIR_LABELS[direction]} · {total} stop areas · {verifiedN} at verified stops
            {meta?.trips ? ` · from ${meta.trips} recorded trips` : ""}
            {meta?.publishedAt ? ` · published ${new Date(meta.publishedAt).toLocaleDateString()}` : ""}
          </div>
        </div>
      </div>

      {/* Filter pills + direction badge */}
      <div style={{ display:"flex", gap:8, padding:"10px 16px",
        background:"rgba(0,0,0,.45)", borderBottom:"1px solid rgba(255,255,255,.07)",
        flexShrink:0, zIndex:2, flexWrap:"wrap", alignItems:"center" }}>
        {[
          { key:"all",      label:`All stop areas (${total})`, color:"#42a5f5" },
          { key:"frequent", label:`Major (${freqN})`,           color:"#30d158" },
          { key:"regular",  label:`Regular+ (${regN})`,         color:"#ffd60a" },
        ].map(({ key, label, color }) => (
          <button key={key} onClick={() => setFilter(key)} aria-pressed={filter===key} style={{ minHeight:44,
            padding:"6px 14px", borderRadius:99, border:"1.5px solid",
            borderColor: filter===key ? color : "rgba(255,255,255,.15)",
            background:  filter===key ? `${color}22` : "rgba(255,255,255,.06)",
            color:       filter===key ? "#fff" : "rgba(255,255,255,.55)",
            fontSize:12, fontWeight:700, cursor:"pointer",
            fontFamily:"inherit", transition:"all .15s",
          }}>{label}</button>
        ))}
        <span style={{
          marginLeft:"auto", padding:"4px 12px", borderRadius:99, fontSize:11, fontWeight:700,
          background: isRet ? "rgba(255,214,10,.15)" : "rgba(66,165,245,.15)",
          border: `1px solid ${isRet ? "#ffd60a44" : "#42a5f544"}`,
          color: isRet ? "#ffd60a" : "#42a5f5",
        }}>
          {isRet ? "Going to Malanday" : "Going to Recto"}
        </span>
      </div>

      {/* Selected stop panel */}
      {selZone && selTier && (
        <div style={{ padding:"12px 16px", background:`${selTier.color}18`,
          borderBottom:`2px solid ${selTier.color}`, display:"flex",
          alignItems:"flex-start", justifyContent:"space-between", gap:12,
          flexShrink:0, zIndex:2 }}>
          <div style={{ flex:1 }}>
            <div style={{ fontWeight:800, fontSize:15, color:"#fff", marginBottom:2 }}>
              {zoneDisplayName(selZone.name) || selTier.badge}
            </div>
            <div style={{ fontSize:12, color:`${selTier.color}cc`, fontWeight:700, marginBottom:4 }}>
              {selTier.badge}
            </div>
            <div style={{ fontSize:12, color:"rgba(255,255,255,.80)", marginBottom:4 }}>
              {selZone.basis.text}
            </div>
            <div style={{ fontSize:12, color:"rgba(255,255,255,.60)", lineHeight:1.55 }}>
              {selTier.desc}<br/>
              <span style={{ color:"#42a5f5", fontWeight:600 }}>{peakLabel(selZone.peak_period)}</span>
            </div>
          </div>
          <button onClick={() => setSel(null)} aria-label="Close stop details" style={{ minWidth:44, minHeight:44, background:"rgba(255,255,255,.10)",
            border:"none", borderRadius:8, color:"rgba(255,255,255,.50)",
            padding:"6px 12px", cursor:"pointer", fontSize:14,
            fontFamily:"inherit", flexShrink:0 }}>✕</button>
        </div>
      )}

      {/* Map */}
      <div ref={mapEl} className="szm-map" style={{ zIndex:1 }} />

      {/* Legend */}
      <div style={{ padding:"9px 16px", background:"rgba(0,0,0,.75)",
        borderTop:"1px solid rgba(255,255,255,.07)", display:"flex",
        gap:"14px", flexWrap:"wrap", alignItems:"center", flexShrink:0, zIndex:2 }}>
        {[["#30d158","Major stop area",13],["#ffd60a","Regular stop area",9],["#8e9ab0","Stop area",6]]
          .map(([c,l,r]) => (
            <span key={l} style={{ display:"flex", alignItems:"center", gap:6,
              fontSize:11, color:"rgba(255,255,255,.65)", fontWeight:600 }}>
              <span style={{ width:r, height:r, borderRadius:"50%",
                background:c, display:"inline-block", flexShrink:0 }}/>
              {l}
            </span>
          ))}
        <span style={{ fontSize:11, color:"rgba(255,255,255,.65)" }}>
          Solid ring: verified stop · Dashed ring: inferred from GPS
        </span>
        <span style={{ fontSize:11, color:"rgba(255,255,255,.55)", marginLeft:"auto" }}>
          {OBSERVED_NOTE}
        </span>
      </div>
    </section>
  );
}

// ── Pill button ───────────────────────────────────────────────────────────
// direction prop: "MALANDAY-RECTO" | "RECTO-MALANDAY"
// Fetches the correct stops from the API for that direction,
// then passes direction straight to PassengerMap — no guessing needed.
export default function PassengerStopMap({
  routeId   = "MR-001",
  direction = "MALANDAY-RECTO",
}) {
  // The result remembers which route/direction it belongs to, so a change of
  // direction shows "loading" (and no stale stops) until its own stops arrive,
  // without resetting state inside the effect.
  const key = `${routeId}|${direction}`;
  const [result,  setResult]  = useState({ key: null, zones: [], meta: null });
  const loading = result.key !== key;
  const zones   = loading ? [] : result.zones;
  const meta    = loading ? null : result.meta;

  useEffect(() => {
    let dead = false;
    // Stops for THIS direction; cached per direction (services/api.js)
    getPublicStopZones(routeId, direction)
      .then(d => { if (!dead) setResult({ key, zones: d.stop_zones || [],
        meta: { trips: d.total_trips_analyzed || 0, publishedAt: d.published_at || null } }); })
      .catch(() => { if (!dead) setResult({ key, zones: [], meta: null }); });
    return () => { dead = true; };
  }, [routeId, direction, key]); // re-fetch when direction changes

  if (loading) return (
    <div style={{ display:"flex", alignItems:"center", gap:10, padding:"12px 16px",
      background:"rgba(255,255,255,.05)", border:"1px solid rgba(255,255,255,.10)",
      borderRadius:99, color:"rgba(255,255,255,.40)",
      fontSize:13, fontWeight:600, fontFamily:"'DM Sans',sans-serif" }}>
      <span style={{ width:13, height:13, border:"2px solid rgba(255,255,255,.12)",
        borderTopColor:"rgba(255,255,255,.55)", borderRadius:"50%",
        animation:"szm-s .8s linear infinite", display:"inline-block", flexShrink:0 }}/>
      Finding stop areas…
      <style>{`@keyframes szm-s{to{transform:rotate(360deg)}}`}</style>
    </div>
  );

  if (!zones.length) return (
    <div style={{ padding:"12px 16px",
      background:"rgba(255,255,255,.04)", border:"1px solid rgba(255,255,255,.08)",
      borderRadius:14, fontSize:13, color:"rgba(255,255,255,.35)",
      fontFamily:"'DM Sans',sans-serif" }}>
      Stop zones not yet published for {DIR_LABELS[direction] || direction}.
    </div>
  );

  // The map straight away; keyed by route and direction so it is rebuilt
  // (route line, terminals) when the direction changes.
  return <PassengerMap key={key} zones={zones} direction={direction} meta={meta} />;
}
