import { useMemo } from "react";
import { Circle, CircleMarker, Pane, Tooltip } from "react-leaflet";
import L from "leaflet";
import { GPS_QUALITY_COLOR } from "../../utils/mapPresentation";
import { manilaTime } from "../../utils/serviceScope";

/** Accuracy circles from this zoom (street level). */
export const ACCURACY_RING_ZOOM = 17;

/**
 * Raw GPS readings exactly as recorded: dots in their quality colour with a
 * dark outline, drawn on one canvas just under the stop markers (so those stay clickable), with the
 * time, accuracy and passengers aboard on hover and each reading's reported
 * accuracy circle at street zoom. Never joined into a line.
 * `show` maps a quality to whether it is drawn.
 */
export default function GpsReadingsLayer({ readings, zoom, show }) {
  const renderer = useMemo(() => L.canvas({ padding: 0.2, pane: "rs-gps-readings" }), []);
  const shown = useMemo(() => readings.filter((l) => show?.[l.quality] ?? true), [readings, show]);
  const r = zoom >= 17 ? 5 : zoom >= 15 ? 4 : 3;
  return (
    <Pane name="rs-gps-readings" style={{ zIndex: 395 }}>
      {zoom >= ACCURACY_RING_ZOOM && shown.map((l, i) => Number.isFinite(l.accuracy) && (
        <Circle key={`acc-${i}`} center={[l.lat, l.lon]} radius={l.accuracy} interactive={false} renderer={renderer}
          pathOptions={{ color: GPS_QUALITY_COLOR[l.quality] || "#9ca3af", weight: 1, opacity: 0.35, fillOpacity: 0.06 }} />
      ))}
      {shown.map((l, i) => (
        <CircleMarker key={`gps-${i}`} center={[l.lat, l.lon]} radius={r} renderer={renderer}
          pathOptions={{ color: "#0b1220", weight: 1, fillColor: GPS_QUALITY_COLOR[l.quality] || "#9ca3af",
            fillOpacity: l.quality === "POOR" ? 0.75 : 0.95 }}>
          <Tooltip sticky>
            <strong>{manilaTime(l.timestamp)}</strong> · {l.quality}
            <br />±{Number.isFinite(l.accuracy) ? l.accuracy.toFixed(0) : "?"} m · {l.occupancy} aboard
            {l.quality === "POOR" && <><br />Not used for stop detection</>}
          </Tooltip>
        </CircleMarker>
      ))}
    </Pane>
  );
}
