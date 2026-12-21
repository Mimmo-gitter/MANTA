import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";

import {
  DORA_METRIC_META,
  formatNumber,
  formatValueWithUnit,
  signalLabel,
} from "@/lib/dora/dora-utils";

import {
  DORA_METRIC_IDS,
  type DoraDashboardViewModel,
  type DoraMetricId,
  type DoraTier,
  type DoraTrendViewModel,
} from "@/types/dora";

type RGB = [number, number, number];

const COLORS = {
  background: [250, 251, 252] as RGB,
  surface: [255, 255, 255] as RGB,
  surfaceAlt: [246, 248, 250] as RGB,

  text: [38, 50, 68] as RGB,
  secondary: [91, 105, 123] as RGB,
  muted: [125, 139, 155] as RGB,

  border: [229, 234, 240] as RGB,
  grid: [235, 239, 244] as RGB,

  emerald: [0, 169, 125] as RGB,
  emeraldSoft: [230, 247, 241] as RGB,

  cyan: [20, 155, 185] as RGB,
  cyanSoft: [231, 247, 250] as RGB,

  amber: [190, 133, 31] as RGB,
  amberSoft: [251, 245, 230] as RGB,

  red: [210, 77, 77] as RGB,
  redSoft: [252, 238, 238] as RGB,
};

const PAGE = {
  width: 210,
  height: 297,
  margin: 15,
  contentWidth: 180,
  footerY: 287,
};

const FONT = "helvetica";

function setText(doc: jsPDF, color: RGB): void {
  doc.setTextColor(color[0], color[1], color[2]);
}

function setFill(doc: jsPDF, color: RGB): void {
  doc.setFillColor(color[0], color[1], color[2]);
}

function setDraw(doc: jsPDF, color: RGB): void {
  doc.setDrawColor(color[0], color[1], color[2]);
}

function paintPageBackground(doc: jsPDF): void {
  setFill(doc, COLORS.background);
  doc.rect(0, 0, PAGE.width, PAGE.height, "F");
}

function formatGeneratedAt(value: string | null): string {
  if (!value) return "Not provided by API";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function getTierLabel(tier: DoraTier | null): string {
  if (!tier) return "Not available";

  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

function getTierColor(tier: DoraTier | null): RGB {
  switch (tier) {
    case "elite":
      return COLORS.emerald;
    case "high":
      return COLORS.cyan;
    case "medium":
      return COLORS.amber;
    case "low":
      return COLORS.red;
    default:
      return COLORS.muted;
  }
}

function getTierBackground(tier: DoraTier | null): RGB {
  switch (tier) {
    case "elite":
      return COLORS.emeraldSoft;
    case "high":
      return COLORS.cyanSoft;
    case "medium":
      return COLORS.amberSoft;
    case "low":
      return COLORS.redSoft;
    default:
      return COLORS.surfaceAlt;
  }
}

function getVerificationLabel(
  status: DoraDashboardViewModel["verification"]["status"],
): string {
  switch (status) {
    case "verified":
      return "DORA Verified";
    case "unverified":
      return "Unverified";
    default:
      return "Verification unavailable";
  }
}

function getVerificationColor(
  status: DoraDashboardViewModel["verification"]["status"],
): RGB {
  switch (status) {
    case "verified":
      return COLORS.emerald;
    case "unverified":
      return COLORS.amber;
    default:
      return COLORS.muted;
  }
}

function getVerificationBackground(
  status: DoraDashboardViewModel["verification"]["status"],
): RGB {
  switch (status) {
    case "verified":
      return COLORS.emeraldSoft;
    case "unverified":
      return COLORS.amberSoft;
    default:
      return COLORS.surfaceAlt;
  }
}

function getComparisonLabel(
  sentiment: "improved" | "regressed" | "neutral",
): string {
  switch (sentiment) {
    case "improved":
      return "Improved";
    case "regressed":
      return "Regressed";
    case "neutral":
      return "No change";
  }
}

function getComparisonColor(
  sentiment: "improved" | "regressed" | "neutral",
): RGB {
  switch (sentiment) {
    case "improved":
      return COLORS.emerald;
    case "regressed":
      return COLORS.red;
    case "neutral":
      return COLORS.secondary;
  }
}

function getSignalStatus(vm: DoraDashboardViewModel): string {
  if (!vm.signal) return "Signal information unavailable";
  if (!vm.signal.configured) return "Not configured";

  switch (vm.signal.sync?.status) {
    case "healthy":
      return "Healthy";
    case "delayed":
      return "Delayed";
    case "failing":
      return "Failing";
    case "never_synced":
      return "Never synced";
    default:
      return "Sync status unavailable";
  }
}

function getSignalColor(vm: DoraDashboardViewModel): RGB {
  if (!vm.signal || !vm.signal.configured) {
    return COLORS.muted;
  }

  switch (vm.signal.sync?.status) {
    case "healthy":
      return COLORS.emerald;
    case "delayed":
      return COLORS.amber;
    case "failing":
      return COLORS.red;
    case "never_synced":
    default:
      return COLORS.muted;
  }
}

function getSignalBackground(vm: DoraDashboardViewModel): RGB {
  if (!vm.signal || !vm.signal.configured) {
    return COLORS.surfaceAlt;
  }

  switch (vm.signal.sync?.status) {
    case "healthy":
      return COLORS.emeraldSoft;
    case "delayed":
      return COLORS.amberSoft;
    case "failing":
      return COLORS.redSoft;
    case "never_synced":
    default:
      return COLORS.surfaceAlt;
  }
}

function getMetricValue(vm: DoraDashboardViewModel, id: DoraMetricId): string {
  const metric = vm.metrics[id];

  if (metric.value === null) {
    return metric.unavailableLabel ?? "No data";
  }

  return formatValueWithUnit(metric.value, metric.unit);
}

function getPreviousValue(
  vm: DoraDashboardViewModel,
  id: DoraMetricId,
): string {
  const comparison = vm.metrics[id].comparison;

  if (!comparison) return "—";

  return formatValueWithUnit(comparison.previousValue, vm.metrics[id].unit);
}

function addPageHeader(doc: jsPDF, title: string, subtitle: string): void {
  paintPageBackground(doc);

  // Header surface.
  setFill(doc, COLORS.surface);
  setDraw(doc, COLORS.border);
  doc.setLineWidth(0.3);

  doc.roundedRect(PAGE.margin, 10, PAGE.contentWidth, 27, 2, 2, "FD");

  // Small accent line.
  setFill(doc, COLORS.emerald);

  doc.roundedRect(PAGE.margin, 10, 1.4, 27, 0.6, 0.6, "F");

  doc.setFont(FONT, "bold");
  doc.setFontSize(15);
  setText(doc, COLORS.text);

  doc.text(title, PAGE.margin + 7, 21);

  doc.setFont(FONT, "normal");
  doc.setFontSize(8);
  setText(doc, COLORS.muted);

  doc.text(subtitle, PAGE.margin + 7, 29);
}

function addSectionTitle(doc: jsPDF, title: string, y: number): number {
  doc.setFont(FONT, "bold");
  doc.setFontSize(11);
  setText(doc, COLORS.text);

  doc.text(title, PAGE.margin, y);

  return y + 7;
}

function addFooter(doc: jsPDF): void {
  const pageCount = doc.getNumberOfPages();

  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);

    // Do not repaint the page here.
    setDraw(doc, COLORS.border);
    doc.setLineWidth(0.25);

    doc.line(
      PAGE.margin,
      PAGE.footerY - 5,
      PAGE.width - PAGE.margin,
      PAGE.footerY - 5,
    );

    doc.setFont(FONT, "normal");
    doc.setFontSize(7);
    setText(doc, COLORS.muted);

    doc.text("M.A.N.T.A.  |  Delivery Analytics", PAGE.margin, PAGE.footerY);

    doc.text(
      `Page ${page} of ${pageCount}`,
      PAGE.width - PAGE.margin,
      PAGE.footerY,
      { align: "right" },
    );
  }
}

function drawInfoCard(
  doc: jsPDF,
  x: number,
  y: number,
  width: number,
  label: string,
  value: string,
  accent: RGB,
  softBackground: RGB = COLORS.surfaceAlt,
): void {
  setFill(doc, COLORS.surface);
  setDraw(doc, COLORS.border);
  doc.setLineWidth(0.25);

  doc.roundedRect(x, y, width, 27, 2, 2, "FD");

  // Accent indicator.
  setFill(doc, accent);
  doc.roundedRect(x + 4, y + 5, 1, 16, 0.4, 0.4, "F");

  doc.setFont(FONT, "normal");
  doc.setFontSize(6.5);
  setText(doc, COLORS.muted);

  doc.text(label.toUpperCase(), x + 8, y + 8);

  doc.setFont(FONT, "bold");
  doc.setFontSize(7.5);
  const badgeWidth = Math.min(
    width - 12,
    Math.max(19, doc.getTextWidth(value) + 8),
  );

  setFill(doc, softBackground);
  doc.roundedRect(x + 8, y + 12, badgeWidth, 9, 1.5, 1.5, "F");

  setText(doc, accent);

  const lines = doc.splitTextToSize(value, badgeWidth - 5);

  doc.text(lines.slice(0, 2), x + 10.5, y + 18);
}

function addOverviewCards(
  doc: jsPDF,
  vm: DoraDashboardViewModel,
  y: number,
): number {
  const gap = 3;
  const cardWidth = (PAGE.contentWidth - gap * 3) / 4;

  const cards = [
    {
      label: "Reporting period",
      value: `${vm.timeframeDays} days`,
      accent: COLORS.cyan,
      background: COLORS.cyanSoft,
    },
    {
      label: "Verification",
      value: getVerificationLabel(vm.verification.status),
      accent: getVerificationColor(vm.verification.status),
      background: getVerificationBackground(vm.verification.status),
    },
    {
      label: "Deployment signal",
      value: getSignalStatus(vm),
      accent: getSignalColor(vm),
      background: getSignalBackground(vm),
    },
    {
      label: "Data source",
      value: vm.source.toUpperCase(),
      accent: COLORS.emerald,
      background: COLORS.emeraldSoft,
    },
  ];

  cards.forEach((card, index) => {
    drawInfoCard(
      doc,
      PAGE.margin + index * (cardWidth + gap),
      y,
      cardWidth,
      card.label,
      card.value,
      card.accent,
      card.background,
    );
  });

  return y + 34;
}

function addSummaryTable(
  doc: jsPDF,
  vm: DoraDashboardViewModel,
  projectName: string,
  startY: number,
): number {
  const rows = [
    ["Project", projectName],
    ["Reporting period", `Last ${vm.timeframeDays} days`],
    ["Generated at", formatGeneratedAt(vm.generatedAt)],
    ["Verification", getVerificationLabel(vm.verification.status)],
    ["Deployment signal", getSignalStatus(vm)],
  ];

  autoTable(doc, {
    startY,
    body: rows,
    theme: "plain",
    margin: {
      left: PAGE.margin,
      right: PAGE.margin,
      bottom: 20,
    },
    columnStyles: {
      0: {
        cellWidth: 43,
        fontStyle: "bold",
        textColor: COLORS.secondary,
      },
      1: {
        cellWidth: PAGE.contentWidth - 43,
        textColor: COLORS.text,
      },
    },
    styles: {
      font: FONT,
      fontSize: 8,
      cellPadding: 2.5,
      overflow: "linebreak",
      lineColor: COLORS.border,
    },
    didParseCell(data) {
      if (data.section === "body" && data.row.index % 2 === 1) {
        data.cell.styles.fillColor = COLORS.surfaceAlt;
      }
    },
  });

  return (
    (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable
      ?.finalY ?? startY + 35
  );
}

function addDetails(
  doc: jsPDF,
  vm: DoraDashboardViewModel,
  startY: number,
): number {
  const details: string[] = [];

  if (vm.verification.detail) {
    details.push(`Verification detail: ${vm.verification.detail}`);
  }

  if (vm.signal?.type) {
    details.push(`Signal type: ${signalLabel(vm.signal.type)}`);
  }

  if (vm.signal?.sync?.lastSyncedAt) {
    details.push(
      `Last synchronized: ${formatGeneratedAt(vm.signal.sync.lastSyncedAt)}`,
    );
  }

  if (vm.signal?.sync?.detail) {
    details.push(`Synchronization detail: ${vm.signal.sync.detail}`);
  }

  if (details.length === 0) return startY;

  let y = startY + 5;
  if (y + 18 > PAGE.footerY - 10) {
    doc.addPage();
    addPageHeader(doc, "Delivery Analytics", "Additional information");
    y = 46;
  }

  y = addSectionTitle(doc, "Additional information", y);

  doc.setFont(FONT, "normal");
  doc.setFontSize(7.5);
  setText(doc, COLORS.secondary);

  details.forEach((detail) => {
    const lines = doc.splitTextToSize(detail, PAGE.contentWidth - 3);
    const blockHeight = lines.length * 4 + 2;

    if (y + blockHeight > PAGE.footerY - 10) {
      doc.addPage();
      addPageHeader(doc, "Delivery Analytics", "Additional information (continued)");
      y = 46;
      doc.setFont(FONT, "normal");
      doc.setFontSize(7.5);
      setText(doc, COLORS.secondary);
    }

    doc.text(lines, PAGE.margin + 2, y);

    y += blockHeight;
  });

  return y;
}

function addMetricTable(
  doc: jsPDF,
  vm: DoraDashboardViewModel,
  startY: number,
): number {
  const rows = DORA_METRIC_IDS.map((id) => {
    const metric = vm.metrics[id];
    const comparison = metric.comparison;

    return [
      DORA_METRIC_META[id].title,
      getMetricValue(vm, id),
      getTierLabel(metric.tier),
      getPreviousValue(vm, id),
      comparison ? getComparisonLabel(comparison.sentiment) : "—",
    ];
  });

  autoTable(doc, {
    startY,
    head: [
      ["DORA metric", "Current value", "Tier", "Previous value", "Change"],
    ],
    body: rows,
    theme: "grid",
    margin: {
      left: PAGE.margin,
      right: PAGE.margin,
      bottom: 20,
    },
    styles: {
      font: FONT,
      fontSize: 7.5,
      cellPadding: 3.2,
      overflow: "linebreak",
      textColor: COLORS.text,
      lineColor: COLORS.border,
      lineWidth: 0.2,
    },
    headStyles: {
      fillColor: COLORS.surfaceAlt,
      textColor: COLORS.secondary,
      fontStyle: "bold",
      fontSize: 7,
    },
    alternateRowStyles: {
      fillColor: COLORS.surfaceAlt,
    },
    columnStyles: {
      0: { cellWidth: 48, fontStyle: "bold" },
      1: { cellWidth: 36 },
      2: { cellWidth: 23, halign: "center" },
      3: { cellWidth: 39 },
      4: { cellWidth: 34 },
    },
    didParseCell(data) {
      if (data.section !== "body") return;

      const id = DORA_METRIC_IDS[data.row.index];

      if (!id) return;

      if (data.column.index === 2) {
        const tier = vm.metrics[id].tier;

        data.cell.styles.textColor = getTierColor(tier);
        data.cell.styles.fontStyle = "bold";
        data.cell.styles.fillColor = getTierBackground(tier);
      }

      if (data.column.index === 4) {
        const comparison = vm.metrics[id].comparison;

        if (comparison) {
          data.cell.styles.textColor = getComparisonColor(comparison.sentiment);
          data.cell.styles.fontStyle = "bold";
        }
      }
    },
  });

  return (
    (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable
      ?.finalY ?? startY + 35
  );
}

function drawTrendChart(
  doc: jsPDF,
  trend: DoraTrendViewModel,
  metricId: DoraMetricId,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const meta = DORA_METRIC_META[metricId];
  const points = trend.points;

  // Chart container.
  setFill(doc, COLORS.surface);
  setDraw(doc, COLORS.border);
  doc.setLineWidth(0.3);

  doc.roundedRect(x, y, width, height, 2, 2, "FD");

  // Chart title.
  doc.setFont(FONT, "bold");
  doc.setFontSize(10);
  setText(doc, COLORS.text);

  doc.text(meta.chartTitle, x + 6, y + 10);

  if (trend.subtitle) {
    doc.setFont(FONT, "normal");
    doc.setFontSize(7);
    setText(doc, COLORS.muted);

    doc.text(trend.subtitle, x + 6, y + 16, { maxWidth: width - 12 });
  }

  const hasData = points.some((point) => point.value !== null);

  if (!hasData) {
    doc.setFont(FONT, "normal");
    doc.setFontSize(8);
    setText(doc, COLORS.muted);

    const message =
      trend.emptyReason ?? "No telemetry available for this period.";

    const lines = doc.splitTextToSize(message, width - 14);

    doc.text(lines, x + 7, y + height / 2);

    return;
  }

  const values = points
    .map((point) => point.value)
    .filter((value): value is number => value !== null);

  const threshold = trend.threshold?.value ?? null;

  const allValues = threshold === null ? values : [...values, threshold];

  let min = Math.min(...allValues);
  let max = Math.max(...allValues);

  if (min === max) {
    const padding = Math.abs(min) * 0.1 || 1;
    min -= padding;
    max += padding;
  } else {
    const padding = (max - min) * 0.12;
    min -= padding;
    max += padding;
  }

  if (meta.chartKind === "bar") {
    min = 0;
  } else {
    min = Math.max(0, min);
  }
  if (max <= min) {
    max = min + 1;
  }

  const chartX = x + 14;
  const chartY = y + 25;
  const chartW = width - 22;
  const chartH = height - 42;
  const bottomY = chartY + chartH;

  const mapY = (value: number): number =>
    bottomY - ((value - min) / (max - min)) * chartH;

  const stepX = points.length > 1 ? chartW / (points.length - 1) : 0;

  const accent = meta.accent === "emerald" ? COLORS.emerald : COLORS.cyan;

  // Horizontal grid.
  doc.setLineWidth(0.2);

  for (let index = 0; index <= 4; index += 1) {
    const gridY = chartY + (chartH / 4) * index;

    setDraw(doc, COLORS.grid);

    doc.line(chartX, gridY, chartX + chartW, gridY);
  }

  // Axes.
  setDraw(doc, COLORS.border);

  doc.line(chartX, chartY, chartX, bottomY);
  doc.line(chartX, bottomY, chartX + chartW, bottomY);

  doc.setFont(FONT, "normal");
  doc.setFontSize(6);
  setText(doc, COLORS.muted);

  doc.text(formatNumber(max), chartX - 2, chartY - 2, { align: "right" });

  doc.text(formatNumber(min), chartX - 2, bottomY + 3, { align: "right" });

  // Backend-provided threshold.
  if (threshold !== null) {
    const thresholdY = mapY(threshold);

    setDraw(doc, COLORS.red);
    doc.setLineWidth(0.45);
    doc.setLineDashPattern([2, 1], 0);

    doc.line(chartX, thresholdY, chartX + chartW, thresholdY);

    doc.setLineDashPattern([], 0);

    doc.setFont(FONT, "normal");
    doc.setFontSize(6);
    setText(doc, COLORS.red);

    doc.text(
      trend.threshold?.label ?? `Threshold: ${formatNumber(threshold)}`,
      chartX + chartW,
      thresholdY - 1.5,
      { align: "right" },
    );
  }

  if (meta.chartKind === "bar") {
    const barWidth = Math.max(
      1,
      Math.min(4, (chartW / Math.max(points.length, 1)) * 0.55),
    );

    points.forEach((point, index) => {
      if (point.value === null) return;

      const barX = chartX + index * stepX - barWidth / 2;

      const barY = mapY(point.value);

      setFill(doc, accent);

      doc.rect(barX, barY, barWidth, Math.max(0.5, bottomY - barY), "F");
    });
  } else {
    // Connect only neighbouring points with actual values.
    // null values remain gaps.
    setDraw(doc, accent);
    doc.setLineWidth(0.9);

    for (let index = 1; index < points.length; index += 1) {
      const previous = points[index - 1];
      const current = points[index];

      if (previous.value === null || current.value === null) {
        continue;
      }

      doc.line(
        chartX + (index - 1) * stepX,
        mapY(previous.value),
        chartX + index * stepX,
        mapY(current.value),
      );
    }

    points.forEach((point, index) => {
      if (point.value === null) return;

      setFill(doc, accent);

      doc.circle(chartX + index * stepX, mapY(point.value), 0.8, "F");
    });
  }

  // Date labels.
  const labelIndexes = [
    0,
    Math.floor((points.length - 1) / 2),
    points.length - 1,
  ].filter((value, index, array) => array.indexOf(value) === index);

  doc.setFont(FONT, "normal");
  doc.setFontSize(6);
  setText(doc, COLORS.muted);

  labelIndexes.forEach((index) => {
    const point = points[index];

    if (!point) return;

    const label = point.date.length >= 10 ? point.date.slice(5, 10) : point.date;

    doc.text(label, chartX + index * stepX, bottomY + 7, { align: "center" });
  });

  if (trend.targetLabel) {
    doc.setFont(FONT, "normal");
    doc.setFontSize(6);
    setText(doc, COLORS.secondary);

    doc.text(`Target: ${trend.targetLabel}`, x + 6, y + height - 4);
  }
}

function addTrendPages(doc: jsPDF, vm: DoraDashboardViewModel): void {
  const chartWidth = PAGE.contentWidth;
  const chartHeight = 91;

  for (let index = 0; index < DORA_METRIC_IDS.length; index += 2) {
    doc.addPage();

    addPageHeader(
      doc,
      "Performance Trends",
      `Daily telemetry for the last ${vm.timeframeDays} days`,
    );

    const firstId = DORA_METRIC_IDS[index];

    if (firstId) {
      drawTrendChart(
        doc,
        vm.trends[firstId],
        firstId,
        PAGE.margin,
        45,
        chartWidth,
        chartHeight,
      );
    }

    const secondId = DORA_METRIC_IDS[index + 1];

    if (secondId) {
      drawTrendChart(
        doc,
        vm.trends[secondId],
        secondId,
        PAGE.margin,
        145,
        chartWidth,
        chartHeight,
      );
    }

    doc.setFont(FONT, "normal");
    doc.setFontSize(7);
    setText(doc, COLORS.muted);

    doc.text(
      "Missing telemetry is shown as a gap, not as zero.",
      PAGE.margin,
      250,
    );
  }
}

function safeFileName(value: string): string {
  return (
    value
      .trim()
      .replace(/[^a-z0-9-_]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "project"
  );
}

export function exportDoraPdf(
  vm: DoraDashboardViewModel,
  projectName: string,
): void {
  const doc = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: "a4",
    compress: true,
  });

  // First page.
  addPageHeader(
    doc,
    "Delivery Analytics",
    "Engineering delivery performance report",
  );

  let y = addOverviewCards(doc, vm, 44);

  y = addSectionTitle(doc, "Report overview", y + 2);

  y = addSummaryTable(doc, vm, projectName, y);

  y = addDetails(doc, vm, y + 2);

  // Avoid placing the metric table too close to the footer.
  if (y > 190) {
    doc.addPage();

    addPageHeader(
      doc,
      "DORA Metrics",
      `${projectName} | Last ${vm.timeframeDays} days`,
    );

    y = 49;
  } else {
    y = addSectionTitle(doc, "DORA metrics", y + 8);
  }

  addMetricTable(doc, vm, y);

  // Trend pages.
  addTrendPages(doc, vm);

  // Footer is added after all pages are created.
  addFooter(doc);

  const fileName = `manta-delivery-analytics-${safeFileName(projectName)}-${vm.timeframeDays}d.pdf`;

  doc.save(fileName);
}
