/** Helpers for the admin stop-zone publish flow (StopZonePublishPreview). */

/** ok | warn | block, from the backend's checks on a candidate. */
export function candidateStatus(c) {
  if (c?.blocking?.length) return "block";
  if (c?.warnings?.length) return "warn";
  return "ok";
}

/** Save a JSON document as a file in the browser. */
export function downloadJson(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 1)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function snapshotFilename(routeId, direction, snap) {
  const when = String(snap?.zones?.[0]?.published_at || snap?.taken_at || "").slice(0, 19).replace(/[:T]/g, "-");
  return `stop-zones-${routeId}-${direction}-published-${when || "unknown"}.json`;
}
