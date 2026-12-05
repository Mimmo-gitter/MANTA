"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronRight,
  Filter,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import {
  ADR_DENY_LIST_MAX_ENTRIES,
  ADR_DENY_LIST_MAX_LENGTH,
  ADR_DENY_LIST_MAX_TERMS,
  ADR_DENY_LIST_MIN_LENGTH,
  ADR_REDACTION_CLASS_OPTIONS,
  areDenyListsEqual,
  normalizeTenantDenyList,
  validateDenyListEntryInput,
  validateDenyListTermInput,
} from "@/lib/tenant-settings-api";
import type {
  ADRDenyListMatchMode,
  ADRRedactionClass,
  TenantADRDenyListConfig,
  TenantADRDenyListEntry,
} from "@/types/tenant-settings";

interface AdrDenyListPanelProps {
  value: TenantADRDenyListConfig;
  baseline: TenantADRDenyListConfig;
  tenantName: string;
  tenantSlug: string;
  allowedDomain: string | null;
  disabled: boolean;
  onChange: (next: TenantADRDenyListConfig) => void;
  onAnnounce?: (message: string) => void;
}

function getRedactionPlaceholder(redactionClass: ADRRedactionClass): string {
  return (
    ADR_REDACTION_CLASS_OPTIONS.find((opt) => opt.value === redactionClass)
      ?.placeholder ?? "[REDACTED_COMPANY_NAME]"
  );
}

export function AdrDenyListPanel({
  value,
  baseline,
  tenantName,
  tenantSlug,
  allowedDomain,
  disabled,
  onChange,
  onAnnounce,
}: AdrDenyListPanelProps) {
  const [termDraft, setTermDraft] = useState("");
  const [termError, setTermError] = useState<string | null>(null);
  const [termSearch, setTermSearch] = useState("");

  const [entryPattern, setEntryPattern] = useState("");
  const [entryMode, setEntryMode] = useState<ADRDenyListMatchMode>("literal");
  const [entryClass, setEntryClass] =
    useState<ADRRedactionClass>("COMPANY_NAME");
  const [entryCaseSensitive, setEntryCaseSensitive] = useState(false);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(value.entries.length > 0);

  const termInputRef = useRef<HTMLInputElement>(null);
  const entryPatternInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (value.entries.length > 0) {
      setAdvancedOpen(true);
    }
  }, [value.entries.length]);

  const idPrefix = useId();
  const headingId = `${idPrefix}-heading`;
  const autoSwitchId = `${idPrefix}-auto-identity`;
  const termInputId = `${idPrefix}-term-input`;
  const termHintId = `${idPrefix}-term-hint`;
  const termErrorId = `${idPrefix}-term-error`;
  const searchInputId = `${idPrefix}-term-search`;
  const entryPatternId = `${idPrefix}-entry-pattern`;
  const entryHintId = `${idPrefix}-entry-hint`;
  const entryErrorId = `${idPrefix}-entry-error`;
  const entryModeId = `${idPrefix}-entry-mode`;
  const entryClassId = `${idPrefix}-entry-class`;
  const entryCaseId = `${idPrefix}-entry-case`;

  const isPanelDirty = useMemo(
    () => !areDenyListsEqual(value, baseline),
    [value, baseline],
  );

  const identityPreviewTokens = useMemo(() => {
    const tokens: string[] = [];
    const trimmedName = tenantName.trim();
    if (trimmedName.length >= 2) tokens.push(trimmedName);
    const trimmedSlug = tenantSlug.trim();
    if (trimmedSlug.length >= 2 && !tokens.includes(trimmedSlug)) {
      tokens.push(trimmedSlug);
    }
    const trimmedDomain = allowedDomain?.trim() ?? "";
    if (trimmedDomain.length >= 2 && !tokens.includes(trimmedDomain)) {
      tokens.push(trimmedDomain);
    }
    return tokens;
  }, [tenantName, tenantSlug, allowedDomain]);

  const filteredTerms = useMemo(() => {
    const q = termSearch.trim().toLowerCase();
    if (!q) return value.terms;
    return value.terms.filter((term) => term.toLowerCase().includes(q));
  }, [value.terms, termSearch]);

  const handleToggleAutoIdentity = (checked: boolean) => {
    if (disabled) return;
    onChange({
      ...value,
      auto_include_tenant_identity: checked,
    });
    onAnnounce?.(
      checked
        ? "Auto-redaction of tenant identity enabled in draft."
        : "Auto-redaction of tenant identity disabled in draft.",
    );
  };

  const handleAddTerm = () => {
    if (disabled) return;
    const validationError = validateDenyListTermInput(termDraft, value.terms);
    if (validationError) {
      setTermError(validationError);
      termInputRef.current?.focus();
      onAnnounce?.(validationError);
      return;
    }

    const cleaned = termDraft.trim();
    const nextConfig = normalizeTenantDenyList({
      ...value,
      terms: [...value.terms, cleaned],
    });
    onChange(nextConfig);
    setTermDraft("");
    setTermError(null);
    onAnnounce?.(`Added "${cleaned}" to custom ADR deny-list draft.`);
  };

  const handleRemoveTerm = (termToRemove: string) => {
    if (disabled) return;
    onChange({
      ...value,
      terms: value.terms.filter((t) => t !== termToRemove),
    });
    onAnnounce?.(`Removed "${termToRemove}" from custom ADR deny-list draft.`);
  };

  const handleClearAllTerms = () => {
    if (disabled || value.terms.length === 0) return;
    onChange({
      ...value,
      terms: [],
    });
    setTermSearch("");
    setTermError(null);
    onAnnounce?.("Cleared all custom terms in ADR deny-list draft.");
  };

  const handleAddEntry = () => {
    if (disabled) return;
    const candidate: TenantADRDenyListEntry = {
      pattern: entryPattern,
      match_mode: entryMode,
      redaction_class: entryClass,
      case_sensitive: entryCaseSensitive,
    };
    const validationError = validateDenyListEntryInput(
      candidate,
      value.entries,
    );
    if (validationError) {
      setEntryError(validationError);
      entryPatternInputRef.current?.focus();
      onAnnounce?.(validationError);
      return;
    }

    const nextConfig = normalizeTenantDenyList({
      ...value,
      entries: [
        ...value.entries,
        {
          ...candidate,
          pattern: entryPattern.trim(),
        },
      ],
    });
    onChange(nextConfig);
    setEntryPattern("");
    setEntryError(null);
    onAnnounce?.(
      `Added ${candidate.match_mode} redaction rule "${candidate.pattern.trim()}" to draft.`,
    );
  };

  const handleRemoveEntry = (indexToRemove: number) => {
    if (disabled) return;
    const removed = value.entries[indexToRemove];
    onChange({
      ...value,
      entries: value.entries.filter((_, idx) => idx !== indexToRemove),
    });
    if (removed) {
      onAnnounce?.(`Removed advanced rule "${removed.pattern}" from draft.`);
    }
  };

  return (
    <section
      aria-labelledby={headingId}
      data-testid="adr-deny-list-panel"
      className={`flex flex-col gap-[12px] rounded-[12px] border bg-[#0f1422] p-[15px] ${
        isPanelDirty ? "border-[#f59e0b]/45" : "border-[#1e2636]"
      }`}
    >
      {/* Panel Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-[7px]">
            <ShieldAlert
              className={`size-[15px] shrink-0 ${
                isPanelDirty ? "text-[#fbbf24]" : "text-[#00e599]"
              }`}
              aria-hidden="true"
            />
            <h2
              id={headingId}
              className="text-[14.5px] font-semibold leading-[19px] text-[#f8fafc]"
            >
              ADR Scrubbing &amp; Custom Deny-List
            </h2>
          </div>
          <p className="mt-[3px] text-[11px] leading-[15px] text-[#94a3b8]">
            Define tenant-specific company names, codenames, and pattern rules
            redacted by the Presidio NER pipeline before ADRs are stored or
            indexed.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-[6px]">
          <span
            data-testid="deny-list-counts-badge"
            className="inline-flex items-center rounded-[5px] border border-[#252f44] bg-[#111622] px-[8px] py-[3px] font-mono text-[9.5px] font-semibold text-[#cbd5e1]"
          >
            {value.terms.length} {value.terms.length === 1 ? "term" : "terms"} ·{" "}
            {value.entries.length}{" "}
            {value.entries.length === 1 ? "rule" : "rules"}
          </span>

          {isPanelDirty ? (
            <span
              data-testid="deny-list-status-pill"
              className="inline-flex items-center gap-[5px] rounded-[5px] border border-[#f59e0b]/45 bg-[#261a08] px-[7px] py-[3px] font-mono text-[9.5px] font-bold uppercase tracking-[0.04em] text-[#fbbf24]"
            >
              <span
                className="size-[5px] rounded-full bg-[#fbbf24]"
                aria-hidden="true"
              />
              <span>Pending Save</span>
            </span>
          ) : (
            <span
              data-testid="deny-list-status-pill"
              className="inline-flex items-center gap-[5px] rounded-[5px] border border-[#00e599]/35 bg-[#062a1c] px-[7px] py-[3px] font-mono text-[9.5px] font-bold uppercase tracking-[0.04em] text-[#00e599]"
            >
              <span
                className="size-[5px] rounded-full bg-[#00e599]"
                aria-hidden="true"
              />
              <span>Enforced · v1</span>
            </span>
          )}
        </div>
      </div>

      {/* Auto-Include Tenant Identity Toggle Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[9px] border border-[#1a2234] bg-[#090d16] px-[12px] py-[10px]">
        <div className="min-w-0 flex-1 space-y-[4px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <label
              htmlFor={autoSwitchId}
              className="cursor-pointer text-[12px] font-semibold text-[#f8fafc]"
            >
              Auto-redact tenant organization identity
            </label>
            <code className="rounded-[4px] border border-[#252f44] bg-[#131a29] px-[5px] py-[1px] font-mono text-[9px] text-[#7dd3fc]">
              [REDACTED_COMPANY_NAME]
            </code>
          </div>
          <p className="text-[10.5px] leading-[14.5px] text-[#94a3b8]">
            Automatically scrubs your workspace name, slug, and SSO domain even
            if they are not duplicated in the manual terms list below.
          </p>
          {value.auto_include_tenant_identity &&
            identityPreviewTokens.length > 0 && (
              <div className="flex flex-wrap items-center gap-[5px] pt-[2px]">
                <span className="font-mono text-[9px] uppercase tracking-[0.04em] text-[#64748b]">
                  Active identity tokens:
                </span>
                {identityPreviewTokens.map((token) => (
                  <code
                    key={token}
                    className="rounded-[4px] border border-[#00e599]/30 bg-[#062a1c]/70 px-[6px] py-[1px] font-mono text-[9.5px] text-[#00e599]"
                  >
                    {token}
                  </code>
                ))}
              </div>
            )}
        </div>

        <div className="flex shrink-0 items-center gap-[8px]">
          <input
            id={autoSwitchId}
            type="checkbox"
            role="switch"
            {...({ switch: "" } as Record<string, string>)}
            checked={value.auto_include_tenant_identity}
            disabled={disabled}
            onChange={(e) => handleToggleAutoIdentity(e.target.checked)}
            data-testid="deny-list-auto-identity-switch"
            className="manta-switch"
          />
          <span
            className={`font-mono text-[10px] font-semibold uppercase tracking-[0.04em] ${
              value.auto_include_tenant_identity
                ? "text-[#00e599]"
                : "text-[#64748b]"
            }`}
          >
            {value.auto_include_tenant_identity ? "Enabled" : "Off"}
          </span>
        </div>
      </div>

      {/* Custom Terms Section */}
      <div className="space-y-[8px] rounded-[9px] border border-[#1a2234] bg-[#0a0e18] p-[12px]">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <label
            htmlFor={termInputId}
            className="font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-[#cbd5e1]"
          >
            CUSTOM COMPANY / PRODUCT TERMS ({value.terms.length}/
            {ADR_DENY_LIST_MAX_TERMS})
          </label>
          <span id={termHintId} className="font-mono text-[9.5px] text-[#64748b]">
            {ADR_DENY_LIST_MIN_LENGTH}–{ADR_DENY_LIST_MAX_LENGTH} chars ·
            Case-insensitive · Redacted as [REDACTED_COMPANY_NAME]
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-[8px]">
          <input
            ref={termInputRef}
            id={termInputId}
            type="text"
            maxLength={ADR_DENY_LIST_MAX_LENGTH}
            disabled={disabled}
            placeholder="e.g. Project Phoenix, Acme Vault, internal-gw..."
            value={termDraft}
            onChange={(e) => {
              setTermDraft(e.target.value);
              if (termError) setTermError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddTerm();
              }
            }}
            aria-invalid={termError ? "true" : "false"}
            aria-describedby={
              termError ? `${termHintId} ${termErrorId}` : termHintId
            }
            data-testid="deny-list-term-input"
            className={`h-[34px] min-w-[220px] flex-1 rounded-[7px] border border-solid px-[11px] text-[12px] placeholder:text-[#475569] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${
              termError
                ? "border-[#ef4444] bg-[#1c0d13] text-[#fca5a5] focus-visible:outline-[#ef4444]"
                : "border-[#252f44] bg-[#070a12] text-[#f8fafc] focus-visible:border-[#00e599] focus-visible:outline-[#00e599]"
            }`}
          />

          <button
            type="button"
            disabled={disabled}
            onClick={handleAddTerm}
            data-testid="deny-list-add-term-button"
            className="inline-flex h-[34px] shrink-0 items-center gap-[6px] rounded-[7px] border border-[#00e599]/45 bg-[#062a1c] px-[12px] text-[11.5px] font-semibold text-[#00e599] transition-colors hover:bg-[#093d29] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="size-[13px]" aria-hidden="true" />
            <span>Add Term</span>
          </button>
        </div>

        {termError && (
          <div className="flex items-center gap-[6px]">
            <AlertTriangle
              className="size-[12px] shrink-0 text-[#f87171]"
              aria-hidden="true"
            />
            <p
              id={termErrorId}
              data-testid="deny-list-term-error"
              className="text-[11px] font-medium text-[#fca5a5]"
            >
              {termError}
            </p>
          </div>
        )}

        {value.terms.length > 0 ? (
          <div className="space-y-[8px] pt-[2px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative min-w-[200px] flex-1 sm:max-w-[300px]">
                <label htmlFor={searchInputId} className="sr-only">
                  Filter deny-list terms
                </label>
                <Search
                  className="pointer-events-none absolute left-[9px] top-1/2 size-[12px] -translate-y-1/2 text-[#64748b]"
                  aria-hidden="true"
                />
                <input
                  id={searchInputId}
                  type="search"
                  value={termSearch}
                  onChange={(e) => setTermSearch(e.target.value)}
                  placeholder="Filter configured terms..."
                  data-testid="deny-list-search-input"
                  className="h-[28px] w-full rounded-[6px] border border-[#1e2636] bg-[#070a12] pl-[28px] pr-[9px] text-[11px] text-[#e2e8f0] placeholder:text-[#475569] focus-visible:border-[#00e599] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#00e599]"
                />
              </div>

              <button
                type="button"
                disabled={disabled}
                onClick={handleClearAllTerms}
                data-testid="deny-list-clear-terms-button"
                className="inline-flex h-[26px] items-center gap-[5px] rounded-[6px] border border-[#2a1a20] bg-[#190e13] px-[9px] text-[10.5px] font-medium text-[#fca5a5] transition-colors hover:border-[#ef4444]/60 hover:bg-[#2a1218] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#ef4444] disabled:opacity-50"
              >
                <Trash2 className="size-[11px]" aria-hidden="true" />
                <span>Clear all</span>
              </button>
            </div>

            {filteredTerms.length === 0 ? (
              <p
                data-testid="deny-list-search-empty"
                className="rounded-[7px] border border-dashed border-[#1e2636] bg-[#070a12] px-[12px] py-[10px] text-[11px] text-[#64748b]"
              >
                No deny-list terms match &ldquo;{termSearch.trim()}&rdquo;.
              </p>
            ) : (
              <ul
                data-testid="deny-list-terms-list"
                aria-label="Configured custom deny-list terms"
                className="flex flex-wrap gap-[7px]"
              >
                {filteredTerms.map((term) => (
                  <li
                    key={term}
                    data-testid="deny-list-term-chip"
                    className="inline-flex max-w-full items-center gap-[6px] rounded-[6px] border border-[#252f44] bg-[#111726] py-[3.5px] pl-[9px] pr-[5px] text-[11.5px] text-[#e2e8f0]"
                  >
                    <span className="truncate font-mono text-[11px]">
                      {term}
                    </span>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => handleRemoveTerm(term)}
                      aria-label={`Remove deny-list term ${term}`}
                      data-testid={`remove-deny-list-term-${term}`}
                      className="flex size-[18px] shrink-0 items-center justify-center rounded-[4px] text-[#94a3b8] transition-colors hover:bg-[#ef4444]/20 hover:text-[#fca5a5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#ef4444] disabled:opacity-50"
                    >
                      <X className="size-[11px]" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div
            data-testid="deny-list-terms-empty"
            className="flex items-center gap-[9px] rounded-[7px] border border-dashed border-[#1e2636] bg-[#070a12] px-[12px] py-[10px]"
          >
            <Filter
              className="size-[13px] shrink-0 text-[#64748b]"
              aria-hidden="true"
            />
            <p className="text-[11px] text-[#94a3b8]">
              No custom deny-list terms added yet. Add confidential project
              names, internal service codenames, or vendor aliases above and
              click <strong className="text-[#f8fafc]">Save Changes</strong>.
            </p>
          </div>
        )}
      </div>

      {/* Advanced Pattern & Regex Rules (Native <details> Disclosure) */}
      <details
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
        data-testid="deny-list-advanced-disclosure"
        className="manta-disclosure rounded-[9px] border border-[#1a2234] bg-[#0a0e18]"
      >
        <summary
          data-testid="deny-list-advanced-summary"
          className="flex cursor-pointer items-center gap-[8px] px-[12px] py-[9px] text-[11.5px] font-semibold text-[#cbd5e1] select-none hover:text-[#f8fafc] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#00e599]"
        >
          <ChevronRight
            className="manta-disclosure-chevron size-[14px] shrink-0 text-[#64748b]"
            aria-hidden="true"
          />
          <span>
            Advanced Pattern &amp; Regex Rules ({value.entries.length}/
            {ADR_DENY_LIST_MAX_ENTRIES})
          </span>
          <span className="ml-auto font-mono text-[9.5px] font-normal text-[#64748b]">
            Typed literal / ReDoS-checked regex redaction
          </span>
        </summary>

        <div className="space-y-[10px] border-t border-[#182032] px-[12px] py-[11px]">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <label
              htmlFor={entryPatternId}
              className="font-mono text-[9.5px] font-semibold uppercase tracking-[0.04em] text-[#94a3b8]"
            >
              ADD TYPED SCRUBBING RULE
            </label>
            <span
              id={entryHintId}
              className="font-mono text-[9.5px] text-[#64748b]"
            >
              Nested quantifiers like (a+)+ and empty-match regexes are blocked
            </span>
          </div>

          <div className="grid grid-cols-1 gap-[8px] lg:grid-cols-[minmax(0,1fr)_112px_196px_auto_auto]">
            <input
              ref={entryPatternInputRef}
              id={entryPatternId}
              type="text"
              maxLength={ADR_DENY_LIST_MAX_LENGTH}
              disabled={disabled}
              placeholder={
                entryMode === "regex"
                  ? "e.g. ACME-[0-9]{4}"
                  : "e.g. internal-auth-v2"
              }
              value={entryPattern}
              onChange={(e) => {
                setEntryPattern(e.target.value);
                if (entryError) setEntryError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddEntry();
                }
              }}
              aria-invalid={entryError ? "true" : "false"}
              aria-describedby={
                entryError ? `${entryHintId} ${entryErrorId}` : entryHintId
              }
              data-testid="deny-list-entry-pattern-input"
              className={`h-[34px] min-w-0 rounded-[6px] border border-solid px-[10px] py-0 font-mono text-[11.5px] placeholder:text-[#475569] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${
                entryError
                  ? "border-[#ef4444] bg-[#1c0d13] text-[#fca5a5] focus-visible:outline-[#ef4444]"
                  : "border-[#252f44] bg-[#070a12] text-[#f8fafc] focus-visible:border-[#00e599] focus-visible:outline-[#00e599]"
              }`}
            />

            <div>
              <label htmlFor={entryModeId} className="sr-only">
                Match mode
              </label>
              <select
                id={entryModeId}
                disabled={disabled}
                value={entryMode}
                onChange={(e) => {
                  setEntryMode(
                    e.target.value === "regex" ? "regex" : "literal",
                  );
                  if (entryError) setEntryError(null);
                }}
                data-testid="deny-list-entry-mode-select"
                className="h-[34px] w-full rounded-[6px] border border-[#252f44] bg-[#070a12] py-0 pl-[9px] pr-[28px] font-mono text-[11.5px] leading-[32px] text-[#e2e8f0] focus-visible:border-[#00e599] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#00e599]"
              >
                <option value="literal">literal</option>
                <option value="regex">regex</option>
              </select>
            </div>

            <div>
              <label htmlFor={entryClassId} className="sr-only">
                Redaction class
              </label>
              <select
                id={entryClassId}
                disabled={disabled}
                value={entryClass}
                onChange={(e) =>
                  setEntryClass(e.target.value as ADRRedactionClass)
                }
                data-testid="deny-list-entry-class-select"
                className="h-[34px] w-full rounded-[6px] border border-[#252f44] bg-[#070a12] py-0 pl-[9px] pr-[28px] font-mono text-[11px] leading-[32px] text-[#e2e8f0] focus-visible:border-[#00e599] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#00e599]"
              >
                {ADR_REDACTION_CLASS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.value}
                  </option>
                ))}
              </select>
            </div>

            <label
              htmlFor={entryCaseId}
              className="inline-flex h-[34px] cursor-pointer items-center gap-[7px] rounded-[6px] border border-[#252f44] bg-[#070a12] px-[10px] text-[11px] text-[#cbd5e1] select-none hover:border-[#334155]"
            >
              <input
                id={entryCaseId}
                type="checkbox"
                disabled={disabled}
                checked={entryCaseSensitive}
                onChange={(e) => setEntryCaseSensitive(e.target.checked)}
                data-testid="deny-list-entry-case-checkbox"
                className="size-[14px] shrink-0 cursor-pointer rounded-[3px] border border-[#475569] bg-[#0f172a] accent-[#00e599] checked:border-[#00e599] checked:bg-[#00e599] focus:ring-[#00e599]"
              />
              <span>Case sensitive</span>
            </label>

            <button
              type="button"
              disabled={disabled}
              onClick={handleAddEntry}
              data-testid="deny-list-add-entry-button"
              className="inline-flex h-[34px] items-center justify-center gap-[5px] rounded-[6px] border border-[#252f44] bg-[#131a29] px-[12px] text-[11px] font-semibold text-[#e2e8f0] transition-colors hover:border-[#00e599]/50 hover:text-[#00e599] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599] disabled:opacity-50"
            >
              <Plus className="size-[12px]" aria-hidden="true" />
              <span>Add Rule</span>
            </button>
          </div>

          {entryError && (
            <div className="flex items-center gap-[6px]">
              <AlertTriangle
                className="size-[12px] shrink-0 text-[#f87171]"
                aria-hidden="true"
              />
              <p
                id={entryErrorId}
                data-testid="deny-list-entry-error"
                className="text-[11px] font-medium text-[#fca5a5]"
              >
                {entryError}
              </p>
            </div>
          )}

          {value.entries.length > 0 && (
            <div
              role="region"
              aria-label="Advanced ADR scrubbing rules"
              tabIndex={0}
              className="overflow-x-auto rounded-[7px] border border-[#182032] bg-[#070a12] focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
            >
              <table
                data-testid="deny-list-entries-table"
                className="w-full min-w-[560px] border-collapse text-left"
              >
                <thead>
                  <tr className="border-b border-[#182032] font-mono text-[9.5px] font-semibold uppercase tracking-[0.05em] text-[#64748b]">
                    <th className="px-[12px] py-[7px]">PATTERN</th>
                    <th className="px-[10px] py-[7px]">MODE</th>
                    <th className="px-[10px] py-[7px]">REPLACEMENT</th>
                    <th className="px-[10px] py-[7px]">CASE</th>
                    <th className="px-[12px] py-[7px] text-right">ACTION</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#131a2a]">
                  {value.entries.map((entry, idx) => (
                    <tr
                      key={`${entry.match_mode}-${entry.redaction_class}-${entry.case_sensitive}-${entry.pattern}`}
                      data-testid="deny-list-entry-row"
                      className="hover:bg-[#0f1422]/70"
                    >
                      <td className="px-[12px] py-[8px] font-mono text-[11px] font-medium text-[#f8fafc]">
                        {entry.pattern}
                      </td>
                      <td className="px-[10px] py-[8px]">
                        <span
                          className={`inline-flex rounded-[4px] border px-[6px] py-[1px] font-mono text-[9.5px] font-semibold ${
                            entry.match_mode === "regex"
                              ? "border-sky-400/35 bg-sky-400/10 text-sky-300"
                              : "border-[#252f44] bg-[#131a29] text-[#cbd5e1]"
                          }`}
                        >
                          {entry.match_mode}
                        </span>
                      </td>
                      <td className="px-[10px] py-[8px] font-mono text-[10.5px] text-[#00e599]">
                        {getRedactionPlaceholder(entry.redaction_class)}
                      </td>
                      <td className="px-[10px] py-[8px] font-mono text-[10px] text-[#94a3b8]">
                        {entry.case_sensitive ? "Sensitive" : "Insensitive"}
                      </td>
                      <td className="px-[12px] py-[8px] text-right">
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => handleRemoveEntry(idx)}
                          data-testid={`remove-deny-list-entry-${idx}`}
                          className="inline-flex h-[24px] items-center rounded-[5px] border border-[#ef4444]/35 bg-[#ef4444]/10 px-[8px] text-[10.5px] font-medium text-[#fca5a5] transition-colors hover:bg-[#ef4444]/20 disabled:opacity-50"
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </details>
    </section>
  );
}
