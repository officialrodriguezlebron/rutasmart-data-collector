import { useEffect, useState } from "react";
import { getRawLogs } from "../../services/api";
import { samplePoints } from "../../utils/mapPresentation";

/** Most trips whose readings are loaded at once, and readings drawn at most. */
export const READINGS_MAX_TRIPS = 40;
export const READINGS_DRAW_LIMIT = 3000;

/**
 * Raw GPS readings of `tripIds` (as recorded, never snapped), loaded only
 * while `enabled`. At most READINGS_MAX_TRIPS trips (the first ones given:
 * callers pass newest first), then evenly sampled to READINGS_DRAW_LIMIT
 * per the whole set, so a long scope never draws tens of thousands of dots.
 * Returns { readings, counts, total, trips, capped, loading, error }.
 */
export function useTripReadings(tripIds, enabled) {
  const ids = (tripIds ?? []).slice(0, READINGS_MAX_TRIPS);
  const key = enabled && ids.length ? ids.join(",") : "";
  const [res, setRes] = useState({ key: null, logs: [], error: null });

  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    const list = key.split(",");
    Promise.all(list.map((id) => getRawLogs(id, "all").then((r) => r.data || []).catch(() => null)))
      .then((parts) => {
        if (cancelled) return;
        const failed = parts.filter((p) => p == null).length;
        setRes({
          key,
          logs: parts.filter(Boolean).flat(),
          error: failed ? `${failed} of ${list.length} trips' readings could not be loaded.` : null,
        });
      });
    return () => { cancelled = true; };
  }, [key]);

  const current = key && res.key === key;
  const logs = current ? res.logs : [];
  const counts = { GOOD: 0, ACCEPTABLE: 0, POOR: 0 };
  for (const l of logs) if (counts[l.quality] != null) counts[l.quality] += 1;
  return {
    readings: samplePoints(logs, READINGS_DRAW_LIMIT),
    counts,
    total: logs.length,
    trips: ids.length,
    capped: (tripIds?.length ?? 0) > READINGS_MAX_TRIPS,
    loading: Boolean(key) && !current,
    error: current ? res.error : null,
  };
}
