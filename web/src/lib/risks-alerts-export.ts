import jsPDF from "jspdf";

import type { RiskAlert } from "@/types/risks-alerts";
import { describeRiskType } from "@/lib/risks-alerts-presentation";

type RGB = [number, number, number];

const C = {
  navy: [23, 27, 38] as RGB,
  text: [30, 41, 59] as RGB,
  muted: [100, 116, 139] as RGB,
  border: [226, 232, 240] as RGB,
  light: [248, 250, 252] as RGB,
  white: [255, 255, 255] as RGB,
  green: [0, 185, 133] as RGB,
  red: [220, 65, 75] as RGB,
  orange: [232, 148, 35] as RGB,
  cyan: [6, 166, 190] as RGB,
  gray: [100, 116, 139] as RGB,
};

const PAGE_W = 210;
const PAGE_H = 297;
const MARGIN = 16;
const CONTENT_W = PAGE_W - MARGIN * 2;

function severityColor(value: string): RGB {
  switch (value.toUpperCase()) {
    case "CRITICAL":
      return C.red;
    case "HIGH":
      return C.orange;
    case "MEDIUM":
      return C.cyan;
    default:
      return C.gray;
  }
}

function formatDate(value?: string | null): string {
  if (!value) return "-";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function safe(value?: string | null): string {
  return value?.trim() || "-";
}

function writeWrapped(
  doc: jsPDF,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  fontSize = 9,
): number {
  doc.setFontSize(fontSize);

  const lines = doc.splitTextToSize(text, maxWidth);
  doc.text(lines, x, y);

  return lines.length * (fontSize * 0.42);
}

function drawHeader(doc: jsPDF, title: string, subtitle: string) {
  doc.setFillColor(...C.navy);
  doc.roundedRect(MARGIN, 12, CONTENT_W, 29, 2, 2, "F");

  doc.setFillColor(...C.green);
  doc.roundedRect(MARGIN, 12, 2, 29, 1, 1, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.setTextColor(...C.white);
  doc.text("M.A.N.T.A.", MARGIN + 8, 24);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7);
  doc.setTextColor(190, 205, 215);
  doc.text("ENGINEERING INTELLIGENCE", MARGIN + 8, 32);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.setTextColor(...C.white);
  doc.text(title.toUpperCase(), PAGE_W - MARGIN - 5, 23, {
    align: "right",
  });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7);
  doc.setTextColor(190, 205, 215);
  doc.text(subtitle, PAGE_W - MARGIN - 5, 31, {
    align: "right",
  });
}

function drawFooter(doc: jsPDF) {
  const total = doc.getNumberOfPages();

  for (let page = 1; page <= total; page++) {
    doc.setPage(page);

    doc.setDrawColor(...C.border);
    doc.line(MARGIN, 284, PAGE_W - MARGIN, 284);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(7);
    doc.setTextColor(...C.muted);

    doc.text(
      "CONFIDENTIAL  |  M.A.N.T.A. ENGINEERING INTELLIGENCE",
      MARGIN,
      290,
    );

    doc.text(`${page} / ${total}`, PAGE_W - MARGIN, 290, { align: "right" });
  }
}

function drawKpi(
  doc: jsPDF,
  x: number,
  y: number,
  width: number,
  label: string,
  value: number,
  color: RGB,
) {
  doc.setFillColor(...C.light);
  doc.setDrawColor(...C.border);
  doc.roundedRect(x, y, width, 25, 2, 2, "FD");

  doc.setFillColor(...color);
  doc.roundedRect(x, y, 2, 25, 1, 1, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(7);
  doc.setTextColor(...C.muted);
  doc.text(label.toUpperCase(), x + 7, y + 9);

  doc.setFontSize(16);
  doc.setTextColor(...color);
  doc.text(String(value), x + 7, y + 19);
}

function drawSeverityDistribution(
  doc: jsPDF,
  alerts: readonly RiskAlert[],
  x: number,
  y: number,
) {
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.setTextColor(...C.navy);
  doc.text("RISK SEVERITY DISTRIBUTION", x, y);

  const levels = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
  const max = Math.max(
    1,
    ...levels.map(
      (level) =>
        alerts.filter((a) => a.severity.toUpperCase() === level).length,
    ),
  );

  levels.forEach((level, index) => {
    const rowY = y + 12 + index * 11;
    const count = alerts.filter(
      (a) => a.severity.toUpperCase() === level,
    ).length;

    const color = severityColor(level);
    const barX = x + 30;
    const barW = 48;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(7);
    doc.setTextColor(...C.muted);
    doc.text(level, x, rowY + 3);

    doc.setFillColor(241, 245, 249);
    doc.roundedRect(barX, rowY, barW, 4, 1, 1, "F");

    if (count > 0) {
      doc.setFillColor(...color);
      doc.roundedRect(
        barX,
        rowY,
        Math.max(1, (barW * count) / max),
        4,
        1,
        1,
        "F",
      );
    }

    doc.setTextColor(...C.text);
    doc.text(String(count), barX + barW + 4, rowY + 3);
  });
}

function drawRiskCard(
  doc: jsPDF,
  alert: RiskAlert,
  index: number,
  y: number,
): number {
  const x = MARGIN;
  const width = CONTENT_W;
  const color = severityColor(alert.severity);

  const description = describeRiskType(
    alert.type,
    alert.subject_type,
    alert.subject_id,
  );

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  const descriptionLines = doc.splitTextToSize(description, width - 12);

  const status =
    alert.status.toUpperCase() === "OPEN"
      ? "UNACKNOWLEDGED"
      : alert.status.toUpperCase();

  const cardHeight = 76 + descriptionLines.length * 4;

  doc.setFillColor(...C.white);
  doc.setDrawColor(...C.border);
  doc.roundedRect(x, y, width, cardHeight, 2, 2, "FD");

  // Severity accent.
  doc.setFillColor(...color);
  doc.roundedRect(x, y, 2, cardHeight, 1, 1, "F");

  // Risk title and severity.
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.setTextColor(...C.navy);

  const title = alert.type.replace(/_/g, " ").toUpperCase();
  doc.text(`${String(index + 1).padStart(2, "0")}  ${title}`, x + 7, y + 11, {
    maxWidth: width - 42,
  });

  doc.setFillColor(
    color[0] + (255 - color[0]) * 0.88,
    color[1] + (255 - color[1]) * 0.88,
    color[2] + (255 - color[2]) * 0.88,
  );

  doc.roundedRect(x + width - 31, y + 4, 24, 10, 2, 2, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(7);
  doc.setTextColor(...color);
  doc.text(alert.severity.toUpperCase(), x + width - 19, y + 10.5, {
    align: "center",
  });

  // Risk ID.
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7);
  doc.setTextColor(...C.muted);
  doc.text(`ID: ${alert.id}`, x + 7, y + 19);

  // Description.
  doc.setFont("helvetica", "bold");
  doc.setFontSize(7);
  doc.setTextColor(...C.text);
  doc.text("DESCRIPTION", x + 7, y + 28);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(...C.muted);
  doc.text(descriptionLines, x + 7, y + 34);

  const metaY = y + 34 + descriptionLines.length * 4 + 5;
  const col2 = x + width / 2;

  const fields = [
    {
      x: x + 7,
      label: "PROJECT",
      value: safe(alert.projectName),
    },
    {
      x: col2,
      label: "STATUS",
      value: status,
    },
    {
      x: x + 7,
      label: "SUBJECT",
      value: `${alert.subject_type}: ${alert.subject_id}`,
    },
    {
      x: col2,
      label: "DETECTED",
      value: formatDate(alert.created_at),
    },
    {
      x: x + 7,
      label: "ACKNOWLEDGED BY",
      value: safe(alert.acknowledged_by_name ?? alert.acknowledged_by),
    },
    {
      x: col2,
      label: "ACKNOWLEDGED AT",
      value: formatDate(alert.acknowledged_at),
    },
  ];

  fields.forEach((field, i) => {
    const row = Math.floor(i / 2);
    const fieldY = metaY + row * 11;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(6);
    doc.setTextColor(...C.muted);
    doc.text(field.label, field.x, fieldY);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(7);
    doc.setTextColor(...C.text);

    const valueLines = doc.splitTextToSize(field.value, width / 2 - 15);

    doc.text(valueLines.slice(0, 2), field.x, fieldY + 4);
  });

  return cardHeight;
}

export function buildRisksPdfFilename(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");

  return `manta-executive-risk-report-${year}-${month}-${day}.pdf`;
}

export function downloadRisksPdf(
  alerts: readonly RiskAlert[],
  now: Date = new Date(),
): void {
  const doc = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: "a4",
  });

  // ==========================
  // PAGE 1: EXECUTIVE SUMMARY
  // ==========================

  drawHeader(doc, "Executive Risk Report", "MANAGEMENT SUMMARY");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(19);
  doc.setTextColor(...C.navy);
  doc.text("Engineering Risk Overview", MARGIN, 57);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(...C.muted);
  doc.text(`Generated ${formatDate(now.toISOString())}`, MARGIN, 64);

  const critical = alerts.filter(
    (a) => a.severity.toUpperCase() === "CRITICAL",
  ).length;

  const high = alerts.filter((a) => a.severity.toUpperCase() === "HIGH").length;

  const medium = alerts.filter(
    (a) => a.severity.toUpperCase() === "MEDIUM",
  ).length;

  const low = alerts.filter((a) => a.severity.toUpperCase() === "LOW").length;

  const unacknowledged = alerts.filter(
    (a) => a.status.toUpperCase() === "OPEN",
  ).length;

  const acknowledged = alerts.filter(
    (a) => a.status.toUpperCase() === "ACKNOWLEDGED",
  ).length;

  // Executive overview.
  doc.setFillColor(232, 248, 241);
  doc.roundedRect(MARGIN, 72, CONTENT_W, 26, 2, 2, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(22, 107, 80);
  doc.text("REPORT OVERVIEW", MARGIN + 7, 81);

  doc.setFontSize(17);
  doc.setTextColor(...C.green);
  doc.text(`${alerts.length} Risks`, MARGIN + 7, 91);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(22, 107, 80);
  doc.text(
    `${unacknowledged} unacknowledged · ${acknowledged} acknowledged`,
    PAGE_W - MARGIN - 7,
    87,
    { align: "right" },
  );

  // KPI cards in two columns.
  const gap = 4;
  const cardW = (CONTENT_W - gap) / 2;

  const kpis = [
    { label: "Critical", value: critical, color: C.red },
    { label: "High", value: high, color: C.orange },
    { label: "Medium", value: medium, color: C.cyan },
    { label: "Low", value: low, color: C.gray },
  ];

  kpis.forEach((item, index) => {
    const col = index % 2;
    const row = Math.floor(index / 2);

    drawKpi(
      doc,
      MARGIN + col * (cardW + gap),
      105 + row * 30,
      cardW,
      item.label,
      item.value,
      item.color,
    );
  });

  // Severity and acknowledgement sections.
  drawSeverityDistribution(doc, alerts, MARGIN, 174);

  const statusX = MARGIN + 101;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.setTextColor(...C.navy);
  doc.text("ACKNOWLEDGEMENT", statusX, 174);

  doc.setFillColor(255, 247, 230);
  doc.roundedRect(statusX, 182, 76, 19, 2, 2, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(7);
  doc.setTextColor(...C.orange);
  doc.text("UNACKNOWLEDGED", statusX + 5, 190);

  doc.setFontSize(13);
  doc.text(String(unacknowledged), statusX + 5, 197);

  doc.setFillColor(232, 248, 241);
  doc.roundedRect(statusX, 205, 76, 19, 2, 2, "F");

  doc.setFontSize(7);
  doc.setTextColor(...C.green);
  doc.text("ACKNOWLEDGED", statusX + 5, 213);

  doc.setFontSize(13);
  doc.text(String(acknowledged), statusX + 5, 220);

  // Executive attention note.
  const priorityY = 237;

  doc.setFillColor(255, 247, 230);
  doc.roundedRect(MARGIN, priorityY, CONTENT_W, 25, 2, 2, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(146, 64, 14);
  doc.text("MANAGEMENT ATTENTION", MARGIN + 6, priorityY + 8);

  const note =
    unacknowledged > 0
      ? `${unacknowledged} risk(s) are awaiting acknowledgement. Review the risk register and assign ownership.`
      : "No unacknowledged risks in the current report.";

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(...C.text);
  writeWrapped(doc, note, MARGIN + 6, priorityY + 16, CONTENT_W - 12, 7.5);

  // ==========================
  // PAGE 2+: RISK REGISTER
  // ==========================

  doc.addPage();

  drawHeader(doc, "Risk Register", `${alerts.length} RISKS INCLUDED`);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(17);
  doc.setTextColor(...C.navy);
  doc.text("Detailed Risk Register", MARGIN, 56);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(...C.muted);
  doc.text(
    "Individual risk assessments and acknowledgement details.",
    MARGIN,
    63,
  );

  let currentY = 73;

  if (alerts.length === 0) {
    doc.setFillColor(...C.light);
    doc.setDrawColor(...C.border);
    doc.roundedRect(MARGIN, currentY, CONTENT_W, 35, 2, 2, "FD");

    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(...C.green);
    doc.text("No risks found", MARGIN + 7, currentY + 14);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(...C.muted);
    doc.text(
      "There are no risks in the current filtered report.",
      MARGIN + 7,
      currentY + 22,
    );
  }

  alerts.forEach((alert, index) => {
    // Estimate card height before drawing.
    const description = describeRiskType(
      alert.type,
      alert.subject_type,
      alert.subject_id,
    );

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    const descriptionLines = doc.splitTextToSize(description, CONTENT_W - 12);

    const estimatedHeight = 76 + descriptionLines.length * 4;

    if (currentY + estimatedHeight > 275) {
      doc.addPage();

      drawHeader(doc, "Risk Register", "CONTINUED");

      currentY = 54;
    }

    const cardHeight = drawRiskCard(doc, alert, index, currentY);

    currentY += cardHeight + 7;
  });

  drawFooter(doc);

  doc.save(buildRisksPdfFilename(now));
}
