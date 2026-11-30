/**
 * One trip's load factor over time, for the Trips detail chart.
 *
 * Load factor = occupancy / the trip's recorded seating capacity x 100.
 * Readings arrive every few seconds; they are grouped into one-minute bins
 * (mean of the readings in the minute, plus the minute's maximum) so the
 * line stays readable without hiding a crowded moment. Readings without a
 * timestamp are skipped, never placed at time zero.
 */
export function loadSeries(logs, capacity, binMs = 60000) {
  const cap = Number(capacity) || 0;
  if (!cap || !Array.isArray(logs)) return [];
  const bins = new Map();
  for (const l of logs) {
    const t = l?.timestamp ? Date.parse(l.timestamp) : NaN;
    if (!Number.isFinite(t) || l.occupancy == null) continue;
    const k = Math.floor(t / binMs) * binMs;
    const b = bins.get(k) ?? { t: k, sum: 0, n: 0, max: -Infinity };
    const lf = (Number(l.occupancy) / cap) * 100;
    b.sum += lf; b.n += 1; b.max = Math.max(b.max, lf);
    bins.set(k, b);
  }
  return [...bins.values()]
    .sort((a, b) => a.t - b.t)
    .map((b) => ({ t: b.t, mean: Math.round((b.sum / b.n) * 10) / 10, max: Math.round(b.max * 10) / 10, n: b.n }));
}
