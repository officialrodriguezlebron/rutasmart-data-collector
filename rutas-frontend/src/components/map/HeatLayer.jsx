import { useEffect, useRef } from "react";
import { useMap } from "react-leaflet";
import L from "leaflet";
import "leaflet.heat";

/**
 * One leaflet.heat layer for [[lat, lon, weight]] points (weights already
 * normalised by utils/mapPresentation.js). The layer is rebuilt only when the
 * points array or options identity changes, so callers memoise both.
 * `intensity` scales every weight (the user's slider), capped at 1.
 *
 * Layer order: leaflet.heat appends its canvas to the overlay pane AFTER any
 * marker renderer, so it painted over the hotspot markers. The canvas is moved
 * to the FRONT of the same pane (first child = painted first = underneath).
 * It deliberately stays in the overlay pane: leaflet.heat removes it from
 * there on unmount, and moving it to another pane made that removeChild throw
 * whenever the map was torn down (e.g. switching direction).
 */
export default function HeatLayer({ points, options, intensity = 1, visible = true }) {
  const map = useMap();
  const ref = useRef(null);

  useEffect(() => {
    if (!visible || !points?.length) return undefined;
    const scaled = intensity === 1 ? points
      : points.map(([lat, lon, w]) => [lat, lon, Math.min(1, w * intensity)]);
    const layer = L.heatLayer(scaled, options).addTo(map);
    const canvas = layer._canvas;
    const pane = canvas?.parentNode;
    if (pane && pane.firstChild !== canvas) pane.insertBefore(canvas, pane.firstChild);
    ref.current = layer;
    return () => {
      if (map.hasLayer(layer)) map.removeLayer(layer);
      ref.current = null;
    };
  }, [map, points, options, intensity, visible]);

  return null;
}
