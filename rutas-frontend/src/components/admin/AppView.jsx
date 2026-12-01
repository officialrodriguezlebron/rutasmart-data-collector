import { useEffect } from "react";
import { useMap } from "react-leaflet";
import { DIRECTIONS, DIRECTION_LABEL } from "../../utils/serviceScope";

/**
 * App-style building blocks for the inspector pages: one phone-width
 * column, a sticky tab bar and large touch targets, the same on desktop
 * and on a phone.
 */

/** Sticky tab bar (WAI-ARIA tabs; arrow keys move between tabs). */
export function Tabs({ tabs, value, onChange, label }) {
  const move = (e, i) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    onChange(next.id);
    document.getElementById(`rs-tab-${next.id}`)?.focus();
  };
  return (
    <div className="rs-tabs" role="tablist" aria-label={label}>
      {tabs.map((t, i) => {
        const on = value === t.id;
        return (
          <button
            key={t.id} id={`rs-tab-${t.id}`} type="button" role="tab"
            aria-selected={on} aria-controls={`rs-panel-${t.id}`} tabIndex={on ? 0 : -1}
            className={`rs-tab${on ? " is-on" : ""}`}
            onClick={() => onChange(t.id)} onKeyDown={(e) => move(e, i)}
          >
            {t.label}
            {t.count != null && <span className="rs-tab-count">{t.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ id, children }) {
  return (
    <div role="tabpanel" id={`rs-panel-${id}`} aria-labelledby={`rs-tab-${id}`} className="rs-tabpanel">
      {children}
    </div>
  );
}

/** Two-way direction switch (maps are drawn one direction at a time). */
export function DirectionSwitch({ value, onChange, disabled }) {
  return (
    <div className="rs-seg" role="group" aria-label="Direction">
      {DIRECTIONS.map((d) => (
        <button key={d} type="button" aria-pressed={value === d} disabled={disabled}
          onClick={() => onChange(d)}>
          {DIRECTION_LABEL[d]}
        </button>
      ))}
    </div>
  );
}

/** Inside a MapContainer: re-measure the map whenever its box changes size. */
export function MapAutoSize() {
  const map = useMap();
  useEffect(() => {
    const el = map.getContainer();
    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(el);
    return () => ro.disconnect();
  }, [map]);
  return null;
}
