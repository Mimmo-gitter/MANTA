import type { RiskAlert } from "@/types/risks-alerts";

export const RISK_CSV_COLUMNS = [
  "risk_id",
  "type",
  "severity",
  "status",
  "project_id",
  "project_name",
  "subject_type",
  "subject_id",
  "created_at",
] as const;

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * Escapes one CSV cell. Cells that a spreadsheet could interpret as a formula
 * are prefixed with an apostrophe (CSV injection guard), and cells containing
 * delimiters, quotes or line breaks are quoted per RFC 4180.
 */
export function escapeCsvCell(value: string): string {
  const guarded = FORMULA_PREFIX.test(value) ? `'${value}` : value;

  if (/[",\r\n]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }

  return guarded;
}

export function buildRisksCsv(alerts: readonly RiskAlert[]): string {
  const rows: string[][] = [
    [...RISK_CSV_COLUMNS],
    ...alerts.map((alert) => [
      alert.id,
      alert.type,
      alert.severity,
      alert.status,
      alert.projectId,
      alert.projectName ?? "",
      alert.subject_type,
      alert.subject_id,
      alert.created_at,
    ]),
  ];

  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
}

export function buildRisksCsvFilename(now: Date): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `risks-alerts-${year}-${month}-${day}.csv`;
}

/** Browser-only: downloads the given alerts as a UTF-8 CSV file. */
export function downloadRisksCsv(
  alerts: readonly RiskAlert[],
  now: Date = new Date(),
): void {
  // The BOM makes Excel detect UTF-8 for project names with non-ASCII text.
  const blob = new Blob([`\uFEFF${buildRisksCsv(alerts)}`], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.download = buildRisksCsvFilename(now);
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
