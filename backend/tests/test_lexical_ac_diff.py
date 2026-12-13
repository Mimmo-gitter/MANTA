"""TASK-415-2: deterministic lexical AC diff scenarios (polarity, numeric, modal, volume, cosmetic)."""

from app.db.models.models import RequirementChange
from app.scope_creep.lexical_diff import (
    compute_lexical_diff,
    record_to_columns,
    split_sentences,
)

BASE = "The API must not return stale data. The response time must be under 500 ms."


def types(result):
    return [change.type for change in result.changes]


def test_polarity_inversion_is_detected():
    result = compute_lexical_diff(
        "The API must not return stale data.", "The API must return stale data."
    )
    assert "polarity" in types(result)
    change = next(c for c in result.changes if c.type == "polarity")
    assert (change.before, change.after) == ("negated", "affirmative")


def test_never_polarity_is_detected():
    result = compute_lexical_diff(
        "The service must log user passwords.",
        "The service must never log user passwords.",
    )
    assert "polarity" in types(result)


def test_except_polarity_is_detected():
    added = compute_lexical_diff(
        "All incoming requests across the gateway must enforce authentication tokens.",
        "All incoming requests across the gateway except health checks must enforce authentication tokens.",
    )
    assert "polarity" in types(added)

    negated_exception = compute_lexical_diff(
        "The API must not expose internal trace headers in production responses.",
        "The API must not expose internal trace headers except debug mode in production responses.",
    )
    assert "polarity" in types(negated_exception)


def test_cant_polarity_does_not_emit_false_modal_shift():
    result = compute_lexical_diff(
        "The worker can't skip signature verification.",
        "The worker can skip signature verification.",
    )
    assert types(result) == ["polarity"]
    assert (result.changes[0].before, result.changes[0].after) == ("negated", "affirmative")


def test_numeric_sla_change_is_detected():
    result = compute_lexical_diff(
        "The response time must be under 500 ms.",
        "The response time must be under 900 ms.",
    )
    assert types(result) == ["numeric"]
    assert result.changes[0].before == "500 ms"
    assert result.changes[0].after == "900 ms"


def test_percentage_sla_change_is_detected():
    result = compute_lexical_diff(
        "Service availability must be at least 99.9%.",
        "Service availability must be at least 99.5%.",
    )
    assert types(result) == ["numeric"]
    assert result.changes[0].before == "99.9 %"
    assert result.changes[0].after == "99.5 %"


def test_thousands_separator_numeric_change():
    result = compute_lexical_diff(
        "The endpoint must support 1,000 requests per second.",
        "The endpoint must support 2,000 requests per second.",
    )
    assert types(result) == ["numeric"]
    assert result.changes[0].before == "1000 requests"
    assert result.changes[0].after == "2000 requests"


def test_numeric_units_are_normalised():
    result = compute_lexical_diff(
        "The response time must be under 2 seconds.",
        "The response time must be under 2000 ms.",
    )
    assert result.changes == []


def test_modal_shift_is_detected():
    result = compute_lexical_diff(
        "The service must retry failed uploads.",
        "The service may retry failed uploads.",
    )
    assert types(result) == ["modal_shift"]
    assert (result.changes[0].before, result.changes[0].after) == (
        "mandatory",
        "optional",
    )


def test_volume_expansion_over_twenty_percent():
    old = "The user must log in. The session must expire after 30 minutes."
    new = old + " The user must confirm the email address. The admin must approve new accounts."
    result = compute_lexical_diff(old, new)
    assert "volume_expansion" in types(result)
    assert result.scope_expansion is True
    assert result.volume_change_ratio > 0.20


def test_char_expansion_over_twenty_percent():
    old = "The API must return OK on save."
    new = "The API must return documentation-verified-acknowledgement-receipt on persistence."
    result = compute_lexical_diff(old, new)
    assert "volume_expansion" in types(result)
    assert result.scope_expansion is True
    assert result.volume_change_ratio > 0.20


def test_small_growth_is_not_expansion():
    old = "one two three four five six seven eight nine ten."
    new = "one two three four five six seven eight nine ten eleven."
    assert compute_lexical_diff(old, new).changes == []


def test_cosmetic_rewording_yields_zero_changes():
    old = "The API must not return stale data. The response time must be under 500 ms."
    new = "- THE API   MUST NOT return stale data!\n- The response time must be under 500ms"
    result = compute_lexical_diff(old, new)
    assert result.changes == []
    assert result.has_constraint_changes is False
    assert result.scope_expansion is False


def test_bullet_to_numbered_list_is_cosmetic():
    old = "- The API must respond in 500 ms.\n- The API must not leak PII."
    new = "1. The API must respond in 500 ms.\n2. The API must not leak PII."
    assert split_sentences(new) == [
        "The API must respond in 500 ms.",
        "The API must not leak PII.",
    ]
    result = compute_lexical_diff(old, new)
    assert result.changes == []
    assert result.has_constraint_changes is False


def test_same_strength_modal_synonym_is_cosmetic():
    result = compute_lexical_diff(
        "The service shall retry failed uploads.",
        "The service must retry failed uploads.",
    )
    assert result.changes == []


def test_bdd_scenario_not_removed_and_sla_changed_together():
    result = compute_lexical_diff(
        "The API must not return stale data within 500 ms.",
        "The API must return stale data within 900 ms.",
    )
    assert set(types(result)) == {"polarity", "numeric"}


def test_first_version_has_no_changes():
    assert compute_lexical_diff(None, BASE).changes == []
    assert compute_lexical_diff("", BASE).changes == []


def test_diff_is_deterministic():
    old = "The API must not return stale data. Latency must be under 500 ms."
    new = "The API should return stale data. Latency must be under 900 ms."
    first = compute_lexical_diff(old, new).to_json()
    second = compute_lexical_diff(old, new).to_json()
    assert first == second


def test_diff_runs_under_ten_milliseconds():
    old = " ".join(
        f"Requirement {i} must not exceed {i * 10} ms and shall log events." for i in range(1, 11)
    )
    new = old.replace("must not", "must").replace("20 ms", "90 ms")
    compute_lexical_diff(old, new)  # warm-up (regex compilation)
    result = compute_lexical_diff(old, new)
    assert result.elapsed_ms < 10.0
    assert result.has_constraint_changes


def test_record_columns_match_requirement_change_model():
    result = compute_lexical_diff(
        "The API must not return stale data.", "The API may return stale data."
    )
    columns = record_to_columns(result)
    model_columns = set(RequirementChange.__table__.columns.keys())
    assert set(columns).issubset(model_columns)
    assert columns["change_types"] == ["polarity", "modal_shift"]
    assert columns["volatility_score"] == 60.0


def test_record_columns_clamp_extreme_ratio_for_numeric_column():
    old = "OK."
    new = " ".join(["expanded"] * 20000)
    result = compute_lexical_diff(old, new)
    columns = record_to_columns(result)
    assert columns["volume_change_ratio"] == 9999.9999


def test_expanded_single_sentence_still_detects_polarity_and_volume():
    old = "1. THE API SHALL return stale data within 0.9 seconds!"
    new = (
        "1. The API shall return stale data except emergency fallback within 900 ms "
        "and emit structured audit telemetry to the compliance log."
    )
    result = compute_lexical_diff(old, new)
    assert "polarity" in result.change_types
    assert "volume_expansion" in result.change_types
    assert result.scope_expansion is True
    assert result.volume_change_ratio > 0.20


def test_new_requirement_is_detected_below_volume_threshold():
    old = (
        "The API must require a valid authentication token. "
        "The service must validate every incoming request. "
        "The system must log authentication failures. "
        "The response must include an appropriate status code. "
        "The application must protect sensitive user information."
    )
    new = old + " The system must support OAuth 2.0 authentication."

    result = compute_lexical_diff(old, new)

    assert "requirement_added" in result.change_types
    assert result.has_constraint_changes is True
    assert result.volume_change_ratio < 0.20


def test_removed_requirement_is_detected_below_volume_threshold():
    old = (
        "The API must require a valid authentication token. "
        "The service must validate every incoming request. "
        "The system must log authentication failures. "
        "The response must include an appropriate status code. "
        "The application must protect sensitive user information. "
        "The system must support OAuth 2.0 authentication."
    )
    new = (
        "The API must require a valid authentication token. "
        "The service must validate every incoming request. "
        "The system must log authentication failures. "
        "The response must include an appropriate status code. "
        "The application must protect sensitive user information."
    )

    result = compute_lexical_diff(old, new)

    assert "requirement_removed" in result.change_types
    assert result.has_constraint_changes is True
    assert result.volume_change_ratio > -0.20
