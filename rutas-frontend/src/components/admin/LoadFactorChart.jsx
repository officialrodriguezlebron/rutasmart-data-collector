import { useMemo } from "react";
import { loadSeries } from "../../utils/tripSeries";
import { manilaTime } from "../../utils/serviceScope";

/**
 * Load factor over one trip, as an SVG line with labelled axes. The 100%
 * reference line is drawn only here, where there is a real load-factor
 * series to read it against, and it says what it means.
 */
export default function LoadFactorChart({ logs, capacity }) {
  const series = useMemo(() => loadSeries(logs, capacity), [logs, capacity]);
  if (series.length < 2) {
    return <p className="rs-muted">Not enough timed readings to draw occupancy over time.</p>;
  }
  const W = 640, H = 220, L = 46, R = 14, T = 14, B = 34;
  const t0 = series[0].t, t1 = series[series.length - 1].t;
  const yMax = Math.max(120, Math.ceil(Math.max(...series.map((p) => p.max)) / 20) * 20);
  const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - v / yMax) * (H - T - B);
  const path = (k) => series.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p[k]).toFixed(1)}`).join(" ");
  const ticks = [0, 50, 100, ...(yMax > 150 ? [yMax] : [])];
  const xt = [t0, t0 + (t1 - t0) / 2, t1];
  const iso = (t) => new Date(t).toISOString();
  const over = series.filter((p) => p.mean > 100).length;

  return (
    <figure className="rs-lfchart">
      <figcaption className="rs-lfchart-cap">
        Load factor over the trip (% of {capacity} recorded seats). Dark line: mean of each minute's readings; faint line: highest reading in that minute. The line joins minutes in time order, so a gap in readings is drawn straight across.
        {over > 0 && ` In ${over} minute${over === 1 ? "" : "s"} the mean recorded count was above the ${capacity} recorded seats.`}
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img"
        aria-label={`Load factor from ${manilaTime(iso(t0))} to ${manilaTime(iso(t1))}, peaking at ${Math.max(...series.map((p) => p.max))}% of seats`}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="rgba(255,255,255,0.08)" />
            <text x={L - 6} y={y(v) + 4} textAnchor="end" fontSize="11" fill="rgba(255,255,255,0.62)">{v}%</text>
          </g>
        ))}
        <line x1={L} x2={W - R} y1={y(100)} y2={y(100)} stroke="rgba(255,255,255,0.75)" strokeDasharray="5 4" />
        <text x={W - R} y={y(100) - 5} textAnchor="end" fontSize="11" fill="rgba(255,255,255,0.8)">100% = every seat taken</text>
        <path d={path("max")} fill="none" stroke="rgba(66,165,245,0.35)" strokeWidth="1" />
        <path d={path("mean")} fill="none" stroke="#42a5f5" strokeWidth="2" />
        {xt.map((t, i) => (
          <text key={i} x={x(t)} y={H - 10} fontSize="11" fill="rgba(255,255,255,0.62)"
            textAnchor={i === 0 ? "start" : i === 2 ? "end" : "middle"}>{manilaTime(iso(t))}</text>
        ))}
        <text x={12} y={T + (H - T - B) / 2} fontSize="11" fill="rgba(255,255,255,0.62)"
          transform={`rotate(-90 12 ${T + (H - T - B) / 2})`} textAnchor="middle">Load factor</text>
      </svg>
    </figure>
  );
}
