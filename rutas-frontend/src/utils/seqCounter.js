/**
 * Per-trip client_seq that survives a reload.
 *
 * (trip_id, client_seq) is the idempotency key for GPS uploads: the backend
 * treats a second reading with the same pair as a replay. The counter used to
 * live only in a React ref, so reloading the recording screen mid-trip
 * restarted it at 1 and new readings reused numbers already stored. The
 * single endpoint then answered "already stored" and the new readings were
 * silently lost.
 *
 * The counter is now stored per trip, and on start it also moves past any
 * sequence still waiting in the offline queue.
 */
export const seqKey = (tripId) => `gps_seq_${tripId}`;

export function createSeqCounter(tripId, storage, queued = []) {
  const key = seqKey(tripId);
  const stored = Number.parseInt(storage.getItem(key) ?? "", 10);
  const maxQueued = queued.reduce(
    (m, l) => (Number.isInteger(l?.client_seq) && l.client_seq > m ? l.client_seq : m), 0);
  let current = Math.max(Number.isFinite(stored) ? stored : 0, maxQueued);

  return {
    next() {
      current += 1;
      try { storage.setItem(key, String(current)); } catch { /* quota: keep counting in memory */ }
      return current;
    },
    current: () => current,
    clear() { try { storage.removeItem(key); } catch { /* ignore */ } },
  };
}
