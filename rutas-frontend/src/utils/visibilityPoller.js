/**
 * Poll while the page is visible; stop while it is hidden.
 *
 * A passenger tab left open in the background used to poll the live route
 * every 5 s indefinitely. Now a hidden tab makes no requests, and becoming
 * visible again polls immediately, so the view is fresh the moment it is seen.
 *
 * Timers and the document are injected for tests.
 */
export function createVisibilityPoller({
  poll, intervalMs,
  doc = typeof document !== "undefined" ? document : null,
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (id) => clearInterval(id),
}) {
  let timer = null;
  const hidden = () => Boolean(doc && doc.visibilityState === "hidden");

  const startTimer = () => {
    if (timer == null) timer = setIntervalFn(poll, intervalMs);
  };
  const stopTimer = () => {
    if (timer != null) { clearIntervalFn(timer); timer = null; }
  };
  const onVisibility = () => {
    if (hidden()) stopTimer();
    else { poll(); startTimer(); }
  };

  return {
    start() {
      if (doc) doc.addEventListener("visibilitychange", onVisibility);
      if (!hidden()) { poll(); startTimer(); }
    },
    stop() {
      stopTimer();
      if (doc) doc.removeEventListener("visibilitychange", onVisibility);
    },
    isRunning: () => timer != null,
  };
}
