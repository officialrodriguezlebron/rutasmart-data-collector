import { HEAT_LEGEND, HEAT_STOPS } from "../../utils/mapPresentation";
import "./MapLegend.css";

const GRADIENT_CSS = `linear-gradient(to right, transparent 0%, ${HEAT_STOPS
  .map(([stop, color]) => `${color} ${Math.round(stop * 100)}%`).join(", ")})`;

/**
 * Compact legend shared by the maps: the demand-intensity scale plus the
 * marker kinds actually drawn. `heat` selects the explanation ("route"), and
 * `range` gives the passenger values at the two ends of the colour scale.
 */
export default function MapLegend({ heat, range, items = [], className = "" }) {
  return (
    <div className={`rs-maplegend ${className}`} role="group" aria-label="Map legend">
      {heat && (
        <div className="rs-maplegend-heat" title={HEAT_LEGEND[heat]}>
          <div className="rs-maplegend-title">{HEAT_LEGEND.title}</div>
          <div className="rs-maplegend-bar" style={{ background: GRADIENT_CSS }} aria-hidden="true" />
          <div className="rs-maplegend-ends">
            <span>Low{range?.low != null ? ` · ${range.low.toFixed(1)}` : ""}</span>
            <span>{range?.high != null ? `${range.high.toFixed(1)} · ` : ""}High</span>
          </div>
          {range?.low != null && <div className="rs-maplegend-note">Passengers on board (P5 → P98 of this view)</div>}
          <div className="rs-maplegend-note">{HEAT_LEGEND[heat]}</div>
        </div>
      )}
      {items.length > 0 && (
        <ul className="rs-maplegend-items">
          {items.map(({ key, label, swatch }) => (
            <li key={key}><span className="rs-maplegend-swatch" style={swatch} aria-hidden="true" />{label}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
