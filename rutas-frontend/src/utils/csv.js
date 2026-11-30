/**
 * CSV built from the same data a page renders, so an export's labels,
 * filters and totals match the screen. RFC 4180 quoting; a leading
 * = + - @ (also after leading spaces or apostrophes), tab or carriage return
 * is prefixed with ' so a spreadsheet does not run it as a formula (OWASP CSV
 * injection), the same rule as the backend's app/csv_safety.py. Numbers are
 * left alone.
 */
export function csvCell(v) {
  if (v == null) return "";
  let s = String(v);
  if (/^'*(?:[\t\r]|\s*[=+\-@])/.test(s) && Number.isNaN(Number(s))) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows) {
  return rows.map((r) => (r ?? []).map(csvCell).join(",")).join("\r\n");
}

export function downloadCsv(filename, rows) {
  const blob = new Blob(["﻿", toCsv(rows)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.replace(/[^a-zA-Z0-9_.-]/g, "_");
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
