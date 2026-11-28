/**
 * Only the latest request may update the screen.
 *
 *   const gate = createLatestGate();
 *   const { signal, isCurrent } = gate.begin();   // aborts the previous one
 *   const res = await api(..., { signal });
 *   if (!isCurrent()) return;                     // a newer request started
 *
 * Abort stops the superseded request where the transport supports it, and the
 * isCurrent() check covers the cases abort cannot: a response that already
 * arrived, or a transport that ignores the signal. Either alone is not enough.
 */
export function createLatestGate() {
  let seq = 0;
  let controller = null;
  return {
    begin() {
      if (controller) controller.abort();
      controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const mine = ++seq;
      return {
        signal: controller ? controller.signal : undefined,
        isCurrent: () => mine === seq,
      };
    },
    /** Invalidate everything in flight (component unmount). */
    cancel() {
      seq += 1;
      if (controller) controller.abort();
      controller = null;
    },
  };
}

/** True for the error a cancelled request rejects with (axios or fetch). */
export function isAbortError(err) {
  return err?.name === "CanceledError" || err?.name === "AbortError" || err?.code === "ERR_CANCELED";
}
