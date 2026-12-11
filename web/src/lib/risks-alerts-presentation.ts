import type { RiskEventDetail } from "@/types/risks-alerts";
import { formatShortRiskId } from "@/lib/risks-alerts";

export type RiskStreamStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "error";

export type StreamTone = "live" | "warn" | "off" | "idle";

export interface StreamPresentation {
  /** Short uppercase label for the eyebrow and the summary-card chip. */
  label: string;
  /** Sentence used by the status footer. */
  description: string;
  tone: StreamTone;
}

/**
 * Maps the REAL WebSocket state to display text. "LIVE INGESTION" is only
 * produced when the socket is actually connected and not resynchronizing.
 */
export function getStreamPresentation(
  status: RiskStreamStatus,
  isResyncing: boolean,
): StreamPresentation {
  if (isResyncing) {
    return {
      label: "RESYNCING",
      description:
        "Recovering from a replay gap: refreshing snapshots before resuming the live stream.",
      tone: "warn",
    };
  }

  switch (status) {
    case "connected":
      return {
        label: "LIVE INGESTION",
        description:
          "Live stream connected. New risk events are applied as they arrive.",
        tone: "live",
      };
    case "connecting":
      return {
        label: "CONNECTING",
        description: "Connecting to the live stream…",
        tone: "warn",
      };
    case "reconnecting":
      return {
        label: "RECONNECTING",
        description:
          "Live stream interrupted. Reconnecting; the list shows the last loaded state.",
        tone: "warn",
      };
    case "disconnected":
      return {
        label: "OFFLINE",
        description:
          "Live stream disconnected. The list shows the last loaded state.",
        tone: "off",
      };
    case "error":
      return {
        label: "CONNECTION ERROR",
        description: "Live stream error. The list shows the last loaded state.",
        tone: "off",
      };
    default:
      return {
        label: "STREAM IDLE",
        description: "Live stream is not connected yet.",
        tone: "idle",
      };
  }
}

export const STREAM_TONE_TEXT: Record<StreamTone, string> = {
  live: "text-[#00e599]",
  warn: "text-[#fbbf24]",
  off: "text-[#f87171]",
  idle: "text-[#7c839b]",
};

export const STREAM_TONE_DOT: Record<StreamTone, string> = {
  live: "bg-[#00e599] shadow-[0px_0px_6px_0px_#00e599]",
  warn: "bg-[#f59e0b] animate-pulse",
  off: "bg-[#ef4444]",
  idle: "bg-[#64748b]",
};

/**
 * Target of "Configure Alert Rules". The verified setting is the per-project
 * stale-PR threshold on `/projects/{slug}/settings`. With exactly one project
 * (or a project filter) we go straight to it; otherwise to the project list,
 * where every project links to its settings.
 */
export function getConfigureAlertRulesHref(
  projects: ReadonlyArray<{ id: string; slug: string }>,
  projectFilterId: string,
): string {
  const selected =
    projectFilterId !== "ALL"
      ? projects.find((project) => project.id === projectFilterId)
      : projects.length === 1
        ? projects[0]
        : undefined;

  return selected
    ? `/projects/${encodeURIComponent(selected.slug)}/settings`
    : "/projects";
}

/** "T+52h 18m" style elapsed time since `iso`, or null for an invalid date. */
export function formatElapsedSince(iso: string, nowMs: number): string | null {
  const start = Date.parse(iso);
  if (Number.isNaN(start)) return null;

  const totalMinutes = Math.max(0, Math.floor((nowMs - start) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  return hours > 0 ? `T+${hours}h ${minutes}m` : `T+${minutes}m`;
}

/** "18m ago" / "2h ago" / "3d ago" relative age, or null for an invalid date. */
export function formatRelativeAgo(iso: string, nowMs: number): string | null {
  const start = Date.parse(iso);
  if (Number.isNaN(start)) return null;

  const minutes = Math.max(0, Math.floor((nowMs - start) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * One factual sentence per verified risk type. It restates what the detector
 * guarantees (a stale-PR risk exists only after the idle threshold is passed,
 * an incident-spike risk only after the incident-count threshold is passed)
 * and invents no numbers, names or causes.
 */
export function describeRiskType(
  type: string,
  subjectType: string,
  subjectId: string,
): string {
  switch (type.trim().toUpperCase()) {
    case "STALE_PR":
      return `Pull request ${subjectId} has been idle longer than the project's stale-PR threshold.`;
    case "INCIDENT_SPIKE":
      return `Incident volume for this project exceeded the configured spike threshold within the detection window.`;
    default:
      return `${subjectType.replace(/[_-]+/g, " ")} ${subjectId} was flagged by a risk detector.`.trim();
  }
}

export interface RiskMetric {
  key: string;
  label: string;
  value: string;
  /** Short qualifier shown under the value (where the number comes from). */
  hint?: string;
}

/** "52h 18m" / "5h" / "40m" for a positive number of hours. */
export function formatHoursCompact(hours: number): string {
  const totalMinutes = Math.max(0, Math.round(hours * 60));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

interface RiskDetailContext {
  type: string;
  subjectType: string;
  subjectId: string;
  /** Extra facts from the live `risk.detected` payload, when this session saw it. */
  detail: RiskEventDetail | null;
  /** The project's CURRENT `pr_stale_threshold_hours` setting, when known. */
  staleThresholdHours: number | null;
  /** Optional: enables the "Detected … ago" sentence. */
  createdAt?: string;
  nowMs?: number;
}

/** One run of explanation text; `ref` and `value` get the highlighted style. */
export interface RichSegment {
  text: string;
  tone?: "ref" | "value";
}
export type RichLine = RichSegment[];

const t = (text: string): RichSegment => ({ text });
const val = (text: string): RichSegment => ({ text, tone: "value" });
const ref = (text: string): RichSegment => ({ text, tone: "ref" });

/**
 * Type-specific explanation as highlighted segments. Every sentence is a
 * guarantee of the detector or restates a value that is present; nothing is
 * estimated.
 */
export function buildRiskExplanationRich(
  context: RiskDetailContext,
): RichLine[] {
  const { detail } = context;
  const ago =
    context.createdAt && context.nowMs !== undefined
      ? formatRelativeAgo(context.createdAt, context.nowMs)
      : null;

  switch (context.type.trim().toUpperCase()) {
    case "STALE_PR": {
      const stalePr = detail?.kind === "stale_pr" ? detail : null;
      const line1: RichLine =
        stalePr && stalePr.prNumber !== null
          ? [
              t("Pull request "),
              ref(`#${stalePr.prNumber}`),
              t(" has been idle longer than the "),
            ]
          : [t("This pull request has been idle longer than the ")];
      if (stalePr && stalePr.thresholdHours !== null) {
        line1.push(
          val(formatHoursCompact(stalePr.thresholdHours)),
          t(" stale-PR threshold."),
        );
      } else if (context.staleThresholdHours !== null) {
        line1.push(
          t("project's stale-PR threshold (currently "),
          val(formatHoursCompact(context.staleThresholdHours)),
          t(")."),
        );
      } else {
        line1.push(t("project's stale-PR threshold."));
      }
      const lines: RichLine[] = [line1];

      if (stalePr && stalePr.idleHours !== null) {
        const line2: RichLine = [
          t("It had been idle for "),
          val(formatHoursCompact(stalePr.idleHours)),
          t(" when the risk was detected"),
        ];
        const over =
          stalePr.thresholdHours !== null
            ? stalePr.idleHours - stalePr.thresholdHours
            : 0;
        if (over > 0) {
          line2.push(
            t(" ("),
            val(`+${formatHoursCompact(over)}`),
            t(" over the threshold)"),
          );
        }
        line2.push(t("."));
        lines.push(line2);
      }
      if (ago)
        lines.push([t("Detected "), val(ago), t(" and not yet resolved.")]);
      return lines;
    }
    case "INCIDENT_SPIKE": {
      const spike = detail?.kind === "incident_spike" ? detail : null;
      const lines: RichLine[] = [
        [
          t(
            "Incident volume for this project exceeded the configured spike threshold within the detection window.",
          ),
        ],
      ];
      if (spike && spike.incidentCount !== null) {
        const noun =
          spike.incidentCount === 1 ? "incident was" : "incidents were";
        const line2: RichLine = [
          val(String(spike.incidentCount)),
          t(` ${noun} counted`),
        ];
        if (spike.windowMinutes !== null) {
          line2.push(t(" within "), val(`${spike.windowMinutes} minutes`));
        }
        if (spike.thresholdCount !== null) {
          line2.push(
            t(" (threshold: "),
            val(String(spike.thresholdCount)),
            t(")"),
          );
        }
        line2.push(t("."));
        lines.push(line2);
      }
      if (ago)
        lines.push([t("Detected "), val(ago), t(" and not yet resolved.")]);
      return lines;
    }
    default: {
      const lines: RichLine[] = [
        [
          t(
            describeRiskType(
              context.type,
              context.subjectType,
              context.subjectId,
            ),
          ),
        ],
      ];
      if (ago)
        lines.push([t("Detected "), val(ago), t(" and not yet resolved.")]);
      return lines;
    }
  }
}

/** Plain-text version of the explanation. */
export function buildRiskExplanation(context: RiskDetailContext): string[] {
  return buildRiskExplanationRich(context).map((line) =>
    line.map((segment) => segment.text).join(""),
  );
}

/**
 * Compact metric blocks. A metric is returned only when its value really
 * exists (backend field, live payload field, or arithmetic on verified values).
 * PR metrics are never produced for incident spikes, and vice versa.
 */
export function buildRiskMetrics(
  context: RiskDetailContext & { createdAt: string; nowMs: number },
): RiskMetric[] {
  const metrics: RiskMetric[] = [];
  const { detail } = context;

  switch (context.type.trim().toUpperCase()) {
    case "STALE_PR": {
      const stalePr = detail?.kind === "stale_pr" ? detail : null;
      if (stalePr && stalePr.idleHours !== null) {
        metrics.push({
          key: "idle",
          label: "Idle at detection",
          value: formatHoursCompact(stalePr.idleHours),
        });
      }
      if (stalePr && stalePr.thresholdHours !== null) {
        metrics.push({
          key: "threshold",
          label: "Stale threshold",
          value: formatHoursCompact(stalePr.thresholdHours),
          hint: "At detection",
        });
      } else if (context.staleThresholdHours !== null) {
        metrics.push({
          key: "threshold",
          label: "Stale threshold",
          value: formatHoursCompact(context.staleThresholdHours),
          hint: "Current project setting",
        });
      }
      if (
        stalePr &&
        stalePr.idleHours !== null &&
        stalePr.thresholdHours !== null
      ) {
        const over = stalePr.idleHours - stalePr.thresholdHours;
        if (over > 0) {
          metrics.push({
            key: "over",
            label: "Over threshold",
            value: `+${formatHoursCompact(over)}`,
          });
        }
      }
      break;
    }
    case "INCIDENT_SPIKE": {
      const spike = detail?.kind === "incident_spike" ? detail : null;
      if (spike && spike.incidentCount !== null) {
        metrics.push({
          key: "incidents",
          label: "Incidents",
          value: String(spike.incidentCount),
        });
      }
      if (spike && spike.windowMinutes !== null) {
        metrics.push({
          key: "window",
          label: "Detection window",
          value: `${spike.windowMinutes} min`,
        });
      }
      if (spike && spike.thresholdCount !== null) {
        metrics.push({
          key: "spike-threshold",
          label: "Spike threshold",
          value: String(spike.thresholdCount),
        });
      }
      break;
    }
    default:
      break;
  }

  const elapsed = formatElapsedSince(context.createdAt, context.nowMs);
  if (elapsed) {
    metrics.push({
      key: "elapsed",
      label: "Since detection",
      value: elapsed,
    });
  }

  return metrics;
}

export type TimelineTone = "neutral" | "alert" | "info";

export interface TimelineEvent {
  key: string;
  title: string;
  description: string;
  /** ISO timestamp. */
  at: string;
  tone: TimelineTone;
}

/**
 * Chronological timeline. "Risk detected" always exists. Earlier events appear
 * only when the live payload carries their timestamps; the threshold-crossing
 * time is last activity + the threshold in force (verified values).
 */
export function buildTimelineEvents(context: {
  type: string;
  detail: RiskEventDetail | null;
  createdAt: string;
  /** Set once the risk was acknowledged (audit-log time and acknowledger name from the backend). */
  acknowledgedAt?: string | null;
  acknowledgedByName?: string | null;
}): TimelineEvent[] {
  const { detail, createdAt } = context;
  const events: TimelineEvent[] = [];
  let detectedDescription = "Flagged by a risk detector.";

  switch (context.type.trim().toUpperCase()) {
    case "STALE_PR": {
      const stalePr = detail?.kind === "stale_pr" ? detail : null;
      detectedDescription =
        stalePr && stalePr.idleHours !== null
          ? `Idle for ${formatHoursCompact(stalePr.idleHours)}: flagged as a stale pull request.`
          : "Flagged by the stale-PR detector.";
      if (stalePr?.lastActivityAt) {
        events.push({
          key: "last-activity",
          title: "Last activity on pull request",
          description: "Most recent recorded activity before the PR went idle.",
          at: stalePr.lastActivityAt,
          tone: "info",
        });
        if (stalePr.thresholdHours !== null) {
          const crossedMs =
            Date.parse(stalePr.lastActivityAt) +
            stalePr.thresholdHours * 3_600_000;
          if (crossedMs <= Date.parse(createdAt) + 60_000) {
            events.push({
              key: "threshold-crossed",
              title: `Stale threshold crossed (${formatHoursCompact(stalePr.thresholdHours)})`,
              description: "Idle time passed the stale-PR threshold.",
              at: new Date(crossedMs).toISOString(),
              tone: "alert",
            });
          }
        }
      }
      break;
    }
    case "INCIDENT_SPIKE": {
      const spike = detail?.kind === "incident_spike" ? detail : null;
      if (spike && spike.incidentCount !== null) {
        const noun = spike.incidentCount === 1 ? "incident" : "incidents";
        detectedDescription =
          spike.thresholdCount !== null
            ? `${spike.incidentCount} ${noun} reached the spike threshold (${spike.thresholdCount}).`
            : `${spike.incidentCount} ${noun} counted: flagged as an incident spike.`;
      } else {
        detectedDescription = "Flagged by the incident-spike detector.";
      }
      if (spike?.windowStart) {
        events.push({
          key: "window-open",
          title: "Incident window opened",
          description:
            spike.windowMinutes !== null
              ? `Counting incidents over ${spike.windowMinutes} minutes.`
              : "Start of the incident counting window.",
          at: spike.windowStart,
          tone: "info",
        });
      }
      break;
    }
    default:
      break;
  }

  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  events.push({
    key: "detected",
    title: "Risk detected",
    description: detectedDescription,
    at: createdAt,
    tone: "neutral",
  });
  if (
    context.acknowledgedAt &&
    !Number.isNaN(Date.parse(context.acknowledgedAt))
  ) {
    events.push({
      key: "acknowledged",
      title: "Risk acknowledged",
      description: context.acknowledgedByName
        ? `Acknowledged by ${context.acknowledgedByName}. The risk is not resolved.`
        : "Acknowledged. The risk is not resolved.",
      at: context.acknowledgedAt,
      tone: "info",
    });
  }
  return events;
}

export interface IngestionSource {
  label: string;
  note: string;
}

/**
 * Ingestion source, only where the backend guarantees it: a pull request row
 * is created exclusively by GitHub webhook events (git service / webhook
 * processor). Other subjects have no verified source, so null.
 */
export function buildIngestionSource(
  subjectType: string,
): IngestionSource | null {
  if (subjectType.trim().toLowerCase() === "pull_request") {
    return {
      label: "GitHub Webhook",
      note: "Pull request events from the GitHub integration",
    };
  }
  return null;
}

/**
 * Headline of the detail panel, built only from verified values. Internal ids
 * (UUIDs) are never part of the headline.
 */
export function buildRiskTitle(context: {
  type: string;
  subjectId: string;
  detail: RiskEventDetail | null;
  fallback: string;
}): string {
  const { detail } = context;

  switch (context.type.trim().toUpperCase()) {
    case "STALE_PR": {
      const stalePr = detail?.kind === "stale_pr" ? detail : null;
      return stalePr && stalePr.prNumber !== null
        ? `Pull Request #${stalePr.prNumber} exceeded the stale threshold`
        : "Pull Request exceeded the stale threshold";
    }
    case "INCIDENT_SPIKE": {
      const spike = detail?.kind === "incident_spike" ? detail : null;
      if (!spike || spike.incidentCount === null)
        return "Incident spike detected";
      const noun = spike.incidentCount === 1 ? "incident" : "incidents";
      return spike.windowMinutes !== null
        ? `Incident spike: ${spike.incidentCount} ${noun} in ${spike.windowMinutes} min`
        : `Incident spike: ${spike.incidentCount} ${noun}`;
    }
    default:
      return context.fallback;
  }
}

/**
 * Timeline timestamp in UTC: "Today 13:40 UTC" for the current UTC day,
 * otherwise "Dec 05 13:40 UTC". Null for an invalid date.
 */
export function formatTimelineTimestamp(
  iso: string,
  nowMs: number,
): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;

  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
  const now = new Date(nowMs);
  const sameDay =
    date.getUTCFullYear() === now.getUTCFullYear() &&
    date.getUTCMonth() === now.getUTCMonth() &&
    date.getUTCDate() === now.getUTCDate();
  if (sameDay) return `Today ${time}`;

  const month = date.toLocaleString("en-US", {
    month: "short",
    timeZone: "UTC",
  });
  return `${month} ${pad(date.getUTCDate())} ${time}`;
}

export interface LinkedRepositoryRef {
  id: string;
  full_name: string;
}

const GITHUB_FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Linked repository the live payload points at (`repository_id`), or null.
 */
export function findRiskRepository<T extends LinkedRepositoryRef>(
  detail: RiskEventDetail | null,
  repositories: ReadonlyArray<T>,
): T | null {
  if (detail?.kind !== "stale_pr" || !detail.repositoryId) return null;
  return repositories.find((repo) => repo.id === detail.repositoryId) ?? null;
}

/**
 * GitHub pull-request URL, only when it is verified: a stale-PR risk whose live
 * payload carries the PR number AND a repository id that matches a repository
 * linked to the project (linked repositories are GitHub-only). Otherwise null;
 * a URL is never guessed from a subject id.
 */
export function buildPullRequestUrl(
  type: string,
  detail: RiskEventDetail | null,
  repositories: ReadonlyArray<LinkedRepositoryRef>,
): string | null {
  if (type.trim().toUpperCase() !== "STALE_PR") return null;
  if (detail?.kind !== "stale_pr") return null;
  if (
    detail.prNumber === null ||
    !Number.isInteger(detail.prNumber) ||
    detail.prNumber <= 0
  ) {
    return null;
  }

  const repository = findRiskRepository(detail, repositories);
  if (!repository || !GITHUB_FULL_NAME.test(repository.full_name)) return null;

  return `https://github.com/${repository.full_name}/pull/${detail.prNumber}`;
}

export interface GithubAction {
  url: string;
  /** "pull_request" opens the exact PR; "repository" opens the repo's PR list. */
  kind: "pull_request" | "repository";
}

/**
 * Target of the "Open in GitHub" button for a pull-request risk.
 * - exact PR page when the live payload verifies it (see buildPullRequestUrl);
 * - otherwise the pull-request list of the risk's repository, when that
 *   repository is known (named by the live payload, or the project's only
 *   linked repository). No PR number is ever guessed.
 */
export function buildGithubAction(
  type: string,
  subjectType: string,
  detail: RiskEventDetail | null,
  repositories: ReadonlyArray<LinkedRepositoryRef>,
): GithubAction | null {
  const exact = buildPullRequestUrl(type, detail, repositories);
  if (exact) return { url: exact, kind: "pull_request" };

  if (subjectType.trim().toLowerCase() !== "pull_request") return null;

  const repository =
    findRiskRepository(detail, repositories) ??
    (repositories.length === 1 ? repositories[0] : null);
  if (!repository || !GITHUB_FULL_NAME.test(repository.full_name)) return null;

  return {
    url: `https://github.com/${repository.full_name}/pulls`,
    kind: "repository",
  };
}

export interface AcknowledgeSummary {
  /** "RISK-52C6859C": the short form of the real risk id. */
  reference: string;
  /** Contextual subtitle built only from verified values. */
  context: string;
  repository: { label: string; title: string | null };
  threshold: string;
  violation: { text: string; breached: boolean };
}

/**
 * Facts shown in the acknowledge confirmation modal. Every value comes from the
 * risk, its project or the live detection payload; anything unknown is "—".
 */
export function buildAcknowledgeSummary(context: {
  id: string;
  type: string;
  subjectType: string;
  detail: RiskEventDetail | null;
  createdAt: string;
  nowMs: number;
  staleThresholdHours: number | null;
  repository: LinkedRepositoryRef | null;
  repositoryCount: number;
}): AcknowledgeSummary {
  const { detail } = context;
  const type = context.type.trim().toUpperCase();
  const stalePr = detail?.kind === "stale_pr" ? detail : null;
  const spike = detail?.kind === "incident_spike" ? detail : null;
  const ago = formatRelativeAgo(context.createdAt, context.nowMs);

  const typeLabel = type
    .toLowerCase()
    .split("_")
    .map((word) =>
      word === "pr" ? "PR" : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(" ");
  const title = buildRiskTitle({
    type: context.type,
    subjectId: "",
    detail,
    fallback: typeLabel,
  });

  let repository: AcknowledgeSummary["repository"] = {
    label: "—",
    title: null,
  };
  if (context.repository) {
    const fullName = context.repository.full_name;
    repository = {
      label: fullName.split("/").pop() || fullName,
      title: fullName,
    };
  } else if (context.repositoryCount > 1) {
    repository = {
      label: `${context.repositoryCount} repositories`,
      title: null,
    };
  }

  let threshold = "—";
  let violation: AcknowledgeSummary["violation"] = {
    text: ago ? `Detected ${ago}` : "—",
    breached: true,
  };

  if (type === "STALE_PR") {
    const thresholdHours =
      stalePr?.thresholdHours ?? context.staleThresholdHours;
    if (thresholdHours !== null && thresholdHours !== undefined) {
      threshold = `< ${formatHoursCompact(thresholdHours)} stale threshold`;
    }
    if (stalePr && stalePr.idleHours !== null) {
      const over =
        thresholdHours !== null && thresholdHours !== undefined
          ? stalePr.idleHours - thresholdHours
          : null;
      violation = {
        text:
          over !== null && over > 0
            ? `${formatHoursCompact(stalePr.idleHours)} (+${formatHoursCompact(over)})`
            : formatHoursCompact(stalePr.idleHours),
        breached: true,
      };
    }
  } else if (type === "INCIDENT_SPIKE" && spike) {
    if (spike.thresholdCount !== null) {
      threshold =
        spike.windowMinutes !== null
          ? `${spike.thresholdCount} incidents / ${spike.windowMinutes}m`
          : `${spike.thresholdCount} incidents`;
    }
    if (spike.incidentCount !== null) {
      violation = {
        text: `${spike.incidentCount} ${spike.incidentCount === 1 ? "incident" : "incidents"}`,
        breached: true,
      };
    }
  }

  return {
    reference: formatShortRiskId(context.id),
    context: `${typeLabel} — ${title}`,
    repository,
    threshold,
    violation,
  };
}
