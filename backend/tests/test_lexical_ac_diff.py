"""TASK-415-2: deterministic lexical AC diff scenarios (polarity, numeric, modal, volume, cosmetic)."""

from app.db.models.models import RequirementChange
from app.requirements.lexical_diff import compute_lexical_diff, record_to_columns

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


def test_numeric_sla_change_is_detected():
    result = compute_lexical_diff(
        "The response time must be under 500 ms.",
        "The response time must be under 900 ms.",
    )
    assert types(result) == ["numeric"]
    assert result.changes[0].before == "500 ms"
    assert result.changes[0].after == "900 ms"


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
