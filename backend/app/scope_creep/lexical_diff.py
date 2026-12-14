"""TASK-415-1 (US-60): Stage-1 deterministic lexical & quantifier acceptance-criteria diff.

Pure Python, no LLM, no I/O. It compares the previous and the new AC text and reports only
*constraint* changes:

  polarity          "must not" -> "must", "except" added/removed   (negation/exception change)
  modal_shift       "must" -> "may"                                (obligation strength changed)
  numeric           "500 ms" -> "900 ms", "99.9%" -> "99.5%"       (quantity or SLA value changed)
  volume_expansion  text grew by more than 20% (tokens or chars)   (scope expansion)

Cosmetic edits (case, spacing, punctuation, bullets/numbering, synonyms of the same strength)
produce zero changes. Runs in well under 10 ms for normal AC texts.
"""

from dataclasses import dataclass, field
import re
import time
from typing import Any

VOLUME_EXPANSION_THRESHOLD = 0.20
SENTENCE_MATCH_THRESHOLD = 0.5
MIN_CHAR_EXPANSION_DELTA = 15

_MAX_RATIO_NUMERIC = 9999.9999
_MAX_ELAPSED_MS_NUMERIC = 9999999.999

NEGATIONS = frozenset(
    {
        "not",
        "no",
        "never",
        "except",
        "unless",
        "excluding",
        "cannot",
        "without",
        "neither",
        "nor",
        "none",
        "forbidden",
        "prohibited",
        "disallowed",
        "n't",
        "dont",
        "doesnt",
    }
)

# 3 = mandatory, 2 = recommended, 1 = optional
MODAL_STRENGTH = {
    "must": 3,
    "shall": 3,
    "required": 3,
    "mandatory": 3,
    "will": 3,
    "need": 3,
    "needs": 3,
    "should": 2,
    "ought": 2,
    "recommended": 2,
    "may": 1,
    "might": 1,
    "can": 1,
    "could": 1,
    "optional": 1,
    "optionally": 1,
}
MODAL_NAMES = {3: "mandatory", 2: "recommended", 1: "optional"}

TIME_TO_MS = {
    "ms": 1.0,
    "msec": 1.0,
    "millisecond": 1.0,
    "milliseconds": 1.0,
    "s": 1000.0,
    "sec": 1000.0,
    "secs": 1000.0,
    "second": 1000.0,
    "seconds": 1000.0,
    "min": 60000.0,
    "mins": 60000.0,
    "minute": 60000.0,
    "minutes": 60000.0,
    "h": 3600000.0,
    "hr": 3600000.0,
    "hour": 3600000.0,
    "hours": 3600000.0,
}

_KNOWN_UNITS = frozenset(
    {
        "rps",
        "tps",
        "qps",
        "b",
        "bytes",
        "kb",
        "mb",
        "gb",
        "tb",
        "users",
        "requests",
        "items",
        "records",
        "retries",
        "attempts",
        "days",
        "weeks",
        "months",
        "connections",
        "threads",
        "pods",
    }
)

_WORD_RE = re.compile(
    r"[a-z]+(?:'[a-z]+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?",
    re.IGNORECASE,
)
_THOUSANDS_RE = re.compile(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?")
_QUANTITY_RE = re.compile(
    r"(?<![a-zA-Z0-9])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?)\s*(%|percent|[a-zA-Z]+)?"
)
_SPLIT_RE = re.compile(r"(?<=[.!?;])\s+")
_BULLET_RE = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s+")


@dataclass(frozen=True)
class ConstraintChange:
    type: str
    before: str
    after: str
    context: str = ""

    def to_dict(self) -> dict[str, str]:
        return {
            "type": self.type,
            "before": self.before,
            "after": self.after,
            "context": self.context,
        }


@dataclass
class LexicalDiffResult:
    changes: list[ConstraintChange] = field(default_factory=list)
    old_word_count: int = 0
    new_word_count: int = 0
    volume_change_ratio: float = 0.0
    elapsed_ms: float = 0.0

    @property
    def has_constraint_changes(self) -> bool:
        return bool(self.changes)

    @property
    def scope_expansion(self) -> bool:
        return any(change.type == "volume_expansion" for change in self.changes)

    @property
    def change_types(self) -> list[str]:
        seen: list[str] = []
        for change in self.changes:
            if change.type not in seen:
                seen.append(change.type)
        return seen

    @property
    def volatility_score(self) -> float:
        weights = {
            "polarity": 40.0,
            "numeric": 25.0,
            "modal_shift": 20.0,
            "volume_expansion": 15.0,
        }
        total = 0.0
        for change in self.changes:
            total += weights.get(change.type, 10.0)
        return min(total, 100.0)

    def to_json(self) -> list[dict[str, str]]:
        return [change.to_dict() for change in self.changes]


# ----------------------------------------------------------------------- tokenizing


def split_sentences(text: str) -> list[str]:
    """Split text into sentences line-first so bullet/numbered list prefixes never split as sentences."""
    sentences: list[str] = []
    for raw_line in (text or "").splitlines():
        cleaned_line = _BULLET_RE.sub("", raw_line).strip()
        if not cleaned_line:
            continue
        for part in _SPLIT_RE.split(cleaned_line):
            part_clean = _BULLET_RE.sub("", part).strip()
            if part_clean:
                sentences.append(part_clean)
    return sentences


def tokenize(sentence: str) -> list[str]:
    text = sentence.lower().replace("’", "'")
    text = re.sub(r"\bcan't\b|\bcannot\b", "can not", text)
    text = re.sub(r"\bwon't\b", "will not", text)
    text = re.sub(r"\bshan't\b", "shall not", text)
    text = re.sub(r"(\w)n't\b", r"\1 not", text)
    return [match.group(0) for match in _WORD_RE.finditer(text)]


def content_tokens(tokens: list[str]) -> set[str]:
    """Tokens that identify WHAT a sentence is about (no negations, modals, units, numbers)."""
    result: set[str] = set()
    for token in tokens:
        if (
            token in NEGATIONS
            or token in MODAL_STRENGTH
            or token in TIME_TO_MS
            or token in _KNOWN_UNITS
            or token == "percent"
            or token[0].isdigit()
        ):
            continue
        result.add(token)
    return result


def negation_parity(tokens: list[str]) -> int:
    count = 0
    for token in tokens:
        if token in NEGATIONS:
            count += 1
    return count % 2


def strongest_modal(tokens: list[str]) -> int:
    best = 0
    for token in tokens:
        strength = MODAL_STRENGTH.get(token, 0)
        best = max(best, strength)
    return best


def _parse_number(raw_number: str) -> float:
    if _THOUSANDS_RE.fullmatch(raw_number):
        return float(raw_number.replace(",", ""))
    return float(raw_number.replace(",", "."))


def extract_quantities(sentence: str) -> list[tuple[float, str]]:
    """Numbers with units, time units normalised to ms: '2 s' == '2000 ms'."""
    quantities: list[tuple[float, str]] = []
    for match in _QUANTITY_RE.finditer(sentence.lower()):
        raw_number = match.group(1)
        unit = (match.group(2) or "").strip()
        try:
            value = _parse_number(raw_number)
        except ValueError:
            continue
        if unit in TIME_TO_MS:
            quantities.append((value * TIME_TO_MS[unit], "ms"))
        elif unit in ("%", "percent"):
            quantities.append((value, "%"))
        else:
            quantities.append((value, unit if unit in _KNOWN_UNITS else ""))
    return quantities


def format_quantity(quantity: tuple[float, str]) -> str:
    value, unit = quantity
    text = f"{value:g}"
    return f"{text} {unit}".strip()


# ----------------------------------------------------------------------- alignment


def jaccard(left: set[str], right: set[str]) -> float:
    if not left and not right:
        return 1.0
    union = left | right
    if not union:
        return 0.0
    return len(left & right) / len(union)


def align_sentences(
    old_tokens: list[list[str]], new_tokens: list[list[str]]
) -> list[tuple[int, int]]:
    """Greedy best-match pairing of sentences by shared content words."""
    old_sets = [content_tokens(tokens) for tokens in old_tokens]
    new_sets = [content_tokens(tokens) for tokens in new_tokens]
    candidates: list[tuple[float, float, int, int]] = []
    for i, old_set in enumerate(old_sets):
        for j, new_set in enumerate(new_sets):
            score = jaccard(old_set, new_set)
            shared = len(old_set & new_set)
            min_len = min(len(old_set), len(new_set))
            overlap = (shared / min_len) if min_len else 0.0
            if score >= SENTENCE_MATCH_THRESHOLD or (shared >= 3 and overlap >= 0.80):
                candidates.append((score, overlap, i, j))
    candidates.sort(key=lambda item: (-item[0], -item[1], item[2], item[3]))
    used_old: set[int] = set()
    used_new: set[int] = set()
    pairs: list[tuple[int, int]] = []
    for _score, _overlap, i, j in candidates:
        if i in used_old or j in used_new:
            continue
        used_old.add(i)
        used_new.add(j)
        pairs.append((i, j))
    pairs.sort()
    return pairs


# ----------------------------------------------------------------------- main entry


def _clamp_ratio(value: float) -> float:
    return max(-_MAX_RATIO_NUMERIC, min(_MAX_RATIO_NUMERIC, round(value, 4)))


def _clamp_elapsed_ms(value: float) -> float:
    return max(0.0, min(_MAX_ELAPSED_MS_NUMERIC, round(value, 3)))


def compute_lexical_diff(old_text: str | None, new_text: str | None) -> LexicalDiffResult:
    started = time.perf_counter()
    result = LexicalDiffResult()

    old_sentences = split_sentences(old_text or "")
    new_sentences = split_sentences(new_text or "")
    old_tokens = [tokenize(sentence) for sentence in old_sentences]
    new_tokens = [tokenize(sentence) for sentence in new_sentences]

    result.old_word_count = sum(len(tokens) for tokens in old_tokens)
    result.new_word_count = sum(len(tokens) for tokens in new_tokens)

    # No previous AC (first version) is not a change of an existing requirement.
    if result.old_word_count == 0:
        result.elapsed_ms = (time.perf_counter() - started) * 1000.0
        return result

    for i, j in align_sentences(old_tokens, new_tokens):
        context = new_sentences[j][:200]
        old_t, new_t = old_tokens[i], new_tokens[j]

        if negation_parity(old_t) != negation_parity(new_t):
            before = "negated" if negation_parity(old_t) else "affirmative"
            after = "negated" if negation_parity(new_t) else "affirmative"
            result.changes.append(ConstraintChange("polarity", before, after, context))

        old_modal, new_modal = strongest_modal(old_t), strongest_modal(new_t)
        if old_modal != new_modal and (old_modal or new_modal):
            result.changes.append(
                ConstraintChange(
                    "modal_shift",
                    MODAL_NAMES.get(old_modal, "none"),
                    MODAL_NAMES.get(new_modal, "none"),
                    context,
                )
            )

        old_q = sorted(extract_quantities(old_sentences[i]))
        new_q = sorted(extract_quantities(new_sentences[j]))
        if old_q != new_q:
            pair_count = max(len(old_q), len(new_q))
            for index in range(pair_count):
                before_q = old_q[index] if index < len(old_q) else None
                after_q = new_q[index] if index < len(new_q) else None
                if before_q == after_q:
                    continue
                result.changes.append(
                    ConstraintChange(
                        "numeric",
                        format_quantity(before_q) if before_q else "none",
                        format_quantity(after_q) if after_q else "none",
                        context,
                    )
                )

        # Detect requirements that have no matching sentence in the other version.
    old_sets = [content_tokens(tokens) for tokens in old_tokens]
    new_sets = [content_tokens(tokens) for tokens in new_tokens]

    aligned_pairs = align_sentences(old_tokens, new_tokens)
    matched_old = {i for i, _ in aligned_pairs}
    matched_new = {j for _, j in aligned_pairs}

    for j, tokens in enumerate(new_tokens):
        if j in matched_new:
            continue

        content = new_sets[j]
        if len(content) < 2:
            continue

        result.changes.append(
            ConstraintChange(
                "requirement_added",
                "none",
                new_sentences[j][:200],
                new_sentences[j][:200],
            )
        )

    for i, tokens in enumerate(old_tokens):
        if i in matched_old:
            continue

        content = old_sets[i]
        if len(content) < 2:
            continue

        result.changes.append(
            ConstraintChange(
                "requirement_removed",
                old_sentences[i][:200],
                "none",
                old_sentences[i][:200],
            )
        )

    token_ratio = (result.new_word_count - result.old_word_count) / result.old_word_count
    old_norm_chars = len(" ".join(t for sent in old_tokens for t in sent))
    new_norm_chars = len(" ".join(t for sent in new_tokens for t in sent))
    char_ratio = (new_norm_chars - old_norm_chars) / old_norm_chars if old_norm_chars else 0.0

    token_expanded = token_ratio > VOLUME_EXPANSION_THRESHOLD
    char_expanded = (
        char_ratio > VOLUME_EXPANSION_THRESHOLD
        and result.new_word_count >= result.old_word_count
        and (new_norm_chars - old_norm_chars) >= MIN_CHAR_EXPANSION_DELTA
    )

    effective_ratio = max(token_ratio, char_ratio) if char_expanded else token_ratio
    result.volume_change_ratio = _clamp_ratio(effective_ratio)

    if token_expanded or char_expanded:
        if token_expanded:
            before_label = f"{result.old_word_count} words"
            after_label = f"{result.new_word_count} words"
            pct = token_ratio * 100
        else:
            before_label = f"{old_norm_chars} chars"
            after_label = f"{new_norm_chars} chars"
            pct = char_ratio * 100
        result.changes.append(
            ConstraintChange(
                "volume_expansion",
                before_label,
                after_label,
                f"+{pct:.0f}%",
            )
        )

    result.elapsed_ms = (time.perf_counter() - started) * 1000.0
    return result


def record_to_columns(result: LexicalDiffResult) -> dict[str, Any]:
    """Column values for a `requirement_changes` row."""
    return {
        "scope_expansion": result.scope_expansion,
        "volatility_score": result.volatility_score,
        "constraint_changes": result.to_json(),
        "change_types": result.change_types,
        "volume_change_ratio": _clamp_ratio(result.volume_change_ratio),
        "diff_elapsed_ms": _clamp_elapsed_ms(result.elapsed_ms),
    }
