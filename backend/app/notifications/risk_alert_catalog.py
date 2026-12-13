"""
TASK-416-1 / TASK-401-6: one place that turns `risk.detected` payloads of the newer risk types
into human text. Slack, Discord and FCM handlers all use it so the four channels stay in sync.

Outbox event layout: payload["data"] = {project_id, risk_type, severity, issue_key, reason, ...}.
"""

from dataclasses import dataclass
from typing import Any, Optional

RISK_POSSIBLE_SCOPE_CHANGE = "POSSIBLE_SCOPE_CHANGE"
RISK_REPEATED_REVIEW_CYCLES = "REPEATED_REVIEW_CYCLES"
RISK_WIP_CONGESTION = "WIP_CONGESTION"
RISK_COMMUNICATION_BOTTLENECK = "COMMUNICATION_BOTTLENECK"

EXTENDED_RISK_TITLES: dict[str, str] = {
    RISK_POSSIBLE_SCOPE_CHANGE: "Possible scope change",
    RISK_REPEATED_REVIEW_CYCLES: "Repeated review cycles",
    RISK_WIP_CONGESTION: "WIP congestion",
    RISK_COMMUNICATION_BOTTLENECK: "Communication bottleneck",
}

EXTENDED_RISK_DEFAULT_SEVERITY: dict[str, str] = {
    RISK_POSSIBLE_SCOPE_CHANGE: "HIGH",
    RISK_REPEATED_REVIEW_CYCLES: "HIGH",
    RISK_WIP_CONGESTION: "HIGH",
    RISK_COMMUNICATION_BOTTLENECK: "HIGH",
}


@dataclass(frozen=True)
class RiskDescription:
    risk_type: str
    title: str
    summary: str
    severity: str
    details: list[tuple[str, str]]


def _text(value: Any, limit: int = 300) -> str:
    return str(value if value is not None else "?")[:limit]


def describe_extended_risk(data: dict[str, Any]) -> Optional[RiskDescription]:
    """Describes a `risk.detected` payload of one of the four newer types, else None."""
    risk_type = str(data.get("risk_type") or "")
    if risk_type not in EXTENDED_RISK_TITLES:
        return None
    severity = str(data.get("severity") or "").upper() or EXTENDED_RISK_DEFAULT_SEVERITY[risk_type]
    details: list[tuple[str, str]]

    if risk_type == RISK_POSSIBLE_SCOPE_CHANGE:
        summary = "Acceptance criteria changed in a way that may expand the scope."
        details = [
            ("Issue", _text(data.get("issue_key"), 64)),
            ("Reason", _text(data.get("reason"))),
        ]
        if data.get("verified_by"):
            details.append(("Verified by", _text(data.get("verified_by"), 32)))
    elif risk_type == RISK_REPEATED_REVIEW_CYCLES:
        summary = "A pull request keeps bouncing between author and reviewers."
        details = [
            ("Pull request", f"#{_text(data.get('external_pr_number'), 12)}"),
            ("Review cycles", _text(data.get("review_cycles_count"), 12)),
        ]
    elif risk_type == RISK_WIP_CONGESTION:
        summary = "Work in progress exceeds the configured limit."
        scope = str(data.get("scope") or "status")
        if scope == "developer":
            who = _text(data.get("developer_pseudonym_id"), 64)[:8]
            details = [
                ("Developer", f"{who}..."),
                ("Active issues", _text(data.get("current"), 12)),
            ]
        else:
            details = [
                ("Status", _text(data.get("status"), 64)),
                ("Issues", _text(data.get("current"), 12)),
            ]
        details.append(("Limit", _text(data.get("limit"), 12)))
    else:
        summary = "A blocker question in chat has had no answer for too long."
        details = [
            ("Waiting (min)", _text(data.get("waiting_minutes"), 12)),
            ("SLA (min)", _text(data.get("sla_minutes"), 12)),
        ]

    return RiskDescription(
        risk_type=risk_type,
        title=EXTENDED_RISK_TITLES[risk_type],
        summary=summary,
        severity=severity,
        details=details,
    )
