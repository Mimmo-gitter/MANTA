"use client";

import { useEffect, useId, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Loader2,
  Lock,
  Search,
  X,
} from "lucide-react";
import {
  ModalCloseButton,
  ProjectModalShell,
} from "@/components/projects/project-modal-shell";
import {
  findGithubLoginConflict,
  findSlackUserConflict,
  formatSlackUserInitials,
  normalizeGithubLogin,
  normalizeSlackId,
  validateGithubLogin,
  validateSlackUserId,
} from "@/lib/slack-mappings-api";
import { cn } from "@/lib/utils";
import type {
  GithubSlackMappingItem,
  GithubSlackMappingPayload,
  SlackUserItem,
} from "@/types/slack-mappings";

interface SlackMappingModalProps {
  open: boolean;
  mode: "add" | "edit";
  initialMapping: GithubSlackMappingItem | null;
  existingMappings: GithubSlackMappingItem[];
  slackUsers: SlackUserItem[];
  usersScopeWarning?: string | null;
  isSubmitting: boolean;
  serverError: string | null;
  onClose: () => void;
  onSubmit: (payload: GithubSlackMappingPayload) => void;
}

export function SlackMappingModal({
  open,
  mode,
  initialMapping,
  existingMappings,
  slackUsers,
  usersScopeWarning,
  isSubmitting,
  serverError,
  onClose,
  onSubmit,
}: SlackMappingModalProps) {
  const titleId = useId();
  const githubInputId = useId();
  const manualSlackId = useId();

  const [githubLoginInput, setGithubLoginInput] = useState("");
  const [selectedSlackUserId, setSelectedSlackUserId] = useState("");
  const [slackSearch, setSlackSearch] = useState("");
  const [useManualSlackId, setUseManualSlackId] = useState(false);
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);

  const excludeId = mode === "edit" ? initialMapping?.id : undefined;

  useEffect(() => {
    if (!open) return;
    setGithubLoginInput(
      initialMapping ? `@${initialMapping.github_login}` : "",
    );
    setSelectedSlackUserId(initialMapping?.slack_user_id ?? "");
    setSlackSearch("");
    setUseManualSlackId(Boolean(usersScopeWarning && slackUsers.length === 0) || slackUsers.length === 0);
    setAttemptedSubmit(false);
  }, [open, initialMapping, slackUsers.length, usersScopeWarning]);

  const normalizedLogin = normalizeGithubLogin(githubLoginInput);
  const normalizedSlackId = normalizeSlackId(selectedSlackUserId);

  const selectedSlackUser = useMemo(
    () =>
      normalizedSlackId
        ? slackUsers.find((u) => u.id === normalizedSlackId) ?? null
        : null,
    [slackUsers, normalizedSlackId],
  );

  const previousSlackUser = useMemo(
    () =>
      initialMapping
        ? slackUsers.find((u) => u.id === initialMapping.slack_user_id) ?? null
        : null,
    [initialMapping, slackUsers],
  );

  const filteredUsers = useMemo(() => {
    const q = slackSearch.trim().toLowerCase().replace(/^@/, "");
    if (!q) return slackUsers;
    return slackUsers.filter(
      (u) =>
        u.display_name.toLowerCase().includes(q) ||
        u.real_name.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        u.id.toLowerCase().includes(q) ||
        (u.email?.toLowerCase().includes(q) ?? false),
    );
  }, [slackUsers, slackSearch]);

  const githubFormatError =
    mode === "add" ? validateGithubLogin(githubLoginInput) : null;
  const githubDuplicate =
    mode === "add"
      ? findGithubLoginConflict(existingMappings, githubLoginInput, excludeId)
      : undefined;
  const slackFormatError = validateSlackUserId(selectedSlackUserId);
  const slackUserConflict = findSlackUserConflict(
    existingMappings,
    selectedSlackUserId,
    excludeId,
  );

  const hasGithubError =
    attemptedSubmit && Boolean(githubFormatError || githubDuplicate);
  const hasSlackFormatError = attemptedSubmit && Boolean(slackFormatError);
  const hasConflictBlocked = Boolean(slackUserConflict);
  const validationIssueCount =
    (githubFormatError || githubDuplicate ? 1 : 0) +
    (slackFormatError || slackUserConflict ? 1 : 0);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setAttemptedSubmit(true);

    if (
      isSubmitting ||
      githubFormatError ||
      githubDuplicate ||
      slackFormatError ||
      slackUserConflict
    ) {
      return;
    }

    onSubmit({
      github_login: normalizedLogin,
      slack_user_id: normalizedSlackId,
    });
  };

  const slackMemberPreviewLabel = selectedSlackUser
    ? `@${selectedSlackUser.username} (${selectedSlackUser.id})`
    : normalizedSlackId;

  return (
    <ProjectModalShell
      open={open}
      onClose={onClose}
      titleId={titleId}
      dismissLocked={isSubmitting}
      maxWidthClassName="max-w-[520px]"
      accentTone={hasConflictBlocked ? "danger" : "emerald"}
    >
      <form
        onSubmit={handleSubmit}
        noValidate
        data-testid="slack-mapping-modal-form"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#182032] px-[20px] pt-[18px] pb-[14px]">
          <div>
            {mode === "add" ? (
              <span className="inline-flex items-center rounded-[5px] border border-[#00e599]/40 bg-[#062a1c] px-[7px] py-[2px] font-mono text-[0.6875rem] font-bold uppercase tracking-[0.05em] text-[#00e599]">
                New Identity Mapping
              </span>
            ) : hasConflictBlocked ? (
              <span className="inline-flex items-center rounded-[5px] border border-[#ef4444]/50 bg-[#2b1018] px-[7px] py-[2px] font-mono text-[0.6875rem] font-bold uppercase tracking-[0.05em] text-[#fca5a5]">
                Edit Mapping · Validation Blocked
              </span>
            ) : (
              <span className="inline-flex items-center rounded-[5px] border border-[#38bdf8]/40 bg-[#0c2233] px-[7px] py-[2px] font-mono text-[0.6875rem] font-bold uppercase tracking-[0.05em] text-[#7dd3fc]">
                Edit Mapping
              </span>
            )}
            <h2
              id={titleId}
              className="mt-[6px] text-[1.0625rem] font-bold leading-[1.375rem] text-[#f8fafc]"
            >
              {mode === "add"
                ? "Add GitHub-to-Slack Mapping"
                : "Edit GitHub-to-Slack Mapping"}
            </h2>
          </div>

          <ModalCloseButton onClick={onClose} disabled={isSubmitting} />
        </div>

        <div className="space-y-[14px] px-[20px] py-[16px]">
          {/* GitHub Username */}
          <div>
            <label
              htmlFor={githubInputId}
              className="block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#64748b]"
            >
              GitHub Username
            </label>

            {mode === "edit" && initialMapping ? (
              <div className="mt-[5px]">
                <div className="flex h-[36px] items-center justify-between rounded-[7px] border border-[#252f44] bg-[#080c15] px-[11px]">
                  <span className="font-mono text-[0.75rem] font-medium text-[#e2e8f0]">
                    @{initialMapping.github_login}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-[4px] border border-[#1e293b] bg-[#111622] px-[6px] py-[1.5px] font-mono text-[0.6875rem] font-semibold text-[#64748b]">
                    <Lock className="size-[9px]" aria-hidden="true" />
                    <span>LOCKED</span>
                  </span>
                </div>
                <p className="mt-[5px] text-[0.6875rem] text-[#64748b]">
                  Current mapping:{" "}
                  {previousSlackUser
                    ? `${previousSlackUser.display_name} (@${previousSlackUser.username} · ${initialMapping.slack_user_id})`
                    : initialMapping.slack_user_id}
                </p>
              </div>
            ) : (
              <div>
                <input
                  id={githubInputId}
                  type="text"
                  autoFocus
                  value={githubLoginInput}
                  onChange={(e) => {
                    setGithubLoginInput(e.target.value);
                    setAttemptedSubmit(false);
                  }}
                  placeholder="@o_kovalenko"
                  data-testid="mapping-github-login-input"
                  className={cn(
                    "mt-[5px] h-[36px] w-full rounded-[7px] border border-solid px-[11px] font-mono text-[0.75rem] text-[#f8fafc] placeholder:text-[#475569] focus:outline-none",
                    hasGithubError
                      ? "border-[#ef4444] bg-[#1c0d13]"
                      : "border-[#252f44] bg-[#080c15] focus:border-[#00e599]",
                  )}
                />
                {hasGithubError && (
                  <p
                    data-testid="mapping-github-login-error"
                    className="mt-[5px] text-[0.6875rem] text-[#fca5a5]"
                  >
                    {githubDuplicate
                      ? `GitHub user @${githubDuplicate.github_login} is already mapped to ${githubDuplicate.slack_user_id}.`
                      : githubFormatError}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Slack Workspace Member */}
          <div>
            <div className="flex items-center justify-between gap-2">
              {!useManualSlackId && slackUsers.length > 0 ? (
                <span className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#64748b]">
                  {mode === "edit"
                    ? "New Slack Workspace Member"
                    : "Slack Workspace Member"}
                </span>
              ) : (
                <label
                  htmlFor={manualSlackId}
                  className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#64748b]"
                >
                  {mode === "edit"
                    ? "New Slack Workspace Member"
                    : "Slack Workspace Member"}
                </label>
              )}
              {slackUsers.length > 0 && (
                <button
                  type="button"
                  onClick={() => setUseManualSlackId((prev) => !prev)}
                  data-testid="mapping-toggle-manual-slack-id"
                  className="font-mono text-[0.6875rem] text-[#94a3b8] hover:text-[#00e599]"
                >
                  {useManualSlackId
                    ? "Pick from directory"
                    : "Enter User ID manually"}
                </button>
              )}
            </div>

            {!useManualSlackId && slackUsers.length > 0 ? (
              <div className="mt-[5px] space-y-[8px]">
                <div
                  className={cn(
                    "flex h-[36px] items-center gap-[8px] rounded-[7px] border px-[10px]",
                    hasConflictBlocked
                      ? "border-[#ef4444] bg-[#1a0d14]"
                      : "border-[#00e599]/55 bg-[#080c15]",
                  )}
                >
                  <Search
                    className="size-[13px] shrink-0 text-[#64748b]"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={slackSearch}
                    onChange={(e) => setSlackSearch(e.target.value)}
                    placeholder="Search Slack members by name, @handle, or ID..."
                    aria-label="Search Slack members"
                    data-testid="mapping-slack-user-search"
                    className="min-w-0 flex-1 bg-transparent text-[0.75rem] text-[#f8fafc] placeholder:text-[#475569] focus:outline-none"
                  />
                  <span className="shrink-0 font-mono text-[0.6875rem] text-[#64748b]">
                    {filteredUsers.length} matches
                  </span>
                  {slackSearch && (
                    <button
                      type="button"
                      onClick={() => setSlackSearch("")}
                      aria-label="Clear Slack member search"
                      className="text-[#64748b] hover:text-[#e2e8f0]"
                    >
                      <X className="size-[12px]" aria-hidden="true" />
                    </button>
                  )}
                </div>

                <div
                  role="listbox"
                  aria-label="Slack workspace members"
                  className="max-h-[168px] space-y-[5px] overflow-y-auto rounded-[8px] border border-[#182032] bg-[#070a12] p-[6px]"
                >
                  {filteredUsers.length === 0 ? (
                    <p className="py-4 text-center text-[0.71875rem] text-[#64748b]">
                      No Slack members match &ldquo;{slackSearch}&rdquo;.
                    </p>
                  ) : (
                    filteredUsers.map((user) => {
                      const isSel = user.id === normalizedSlackId;
                      const ownerConflict = findSlackUserConflict(
                        existingMappings,
                        user.id,
                        excludeId,
                      );
                      return (
                        <button
                          key={user.id}
                          type="button"
                          role="option"
                          aria-selected={isSel}
                          data-testid={`mapping-slack-user-option-${user.id}`}
                          onClick={() => {
                            setSelectedSlackUserId(user.id);
                            setAttemptedSubmit(false);
                          }}
                          className={cn(
                            "flex w-full items-center justify-between gap-2 rounded-[7px] border px-[10px] py-[7px] text-left transition-colors",
                            isSel && ownerConflict
                              ? "border-[#ef4444] bg-[#241015]"
                              : isSel
                                ? "border-[#00e599] bg-[#062a1c]/80"
                                : "border-transparent hover:border-[#1e293b] hover:bg-[#0f1422]",
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-[10px]">
                            <span
                              className={cn(
                                "flex size-[28px] shrink-0 items-center justify-center rounded-full font-mono text-[0.6875rem] font-bold",
                                isSel
                                  ? "bg-[#00e599]/20 text-[#00e599]"
                                  : "bg-[#162033] text-[#94a3b8]",
                              )}
                            >
                              {formatSlackUserInitials(
                                user.display_name || user.username,
                              )}
                            </span>
                            <div className="min-w-0">
                              <p className="truncate text-[0.75rem] font-semibold text-[#f8fafc]">
                                {user.display_name}
                              </p>
                              <p className="truncate font-mono text-[0.6875rem] text-[#64748b]">
                                @{user.username} · {user.id}
                                {user.email ? ` · ${user.email}` : ""}
                              </p>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            {ownerConflict && (
                              <span className="rounded-[4px] border border-[#ef4444]/40 bg-[#2b1018] px-[5px] py-[1px] font-mono text-[0.6875rem] text-[#fca5a5]">
                                @{ownerConflict.github_login}
                              </span>
                            )}
                            {isSel && (
                              <Check
                                className={cn(
                                  "size-[14px]",
                                  ownerConflict
                                    ? "text-[#f87171]"
                                    : "text-[#00e599]",
                                )}
                                aria-hidden="true"
                              />
                            )}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            ) : (
              <div className="mt-[5px]">
                {usersScopeWarning && (
                  <p className="mb-[5px] text-[0.6875rem] text-[#fbbf24]">
                    Slack directory unavailable (
                    <code className="font-mono">{usersScopeWarning}</code>) —
                    enter Slack Member ID directly.
                  </p>
                )}
                <input
                  id={manualSlackId}
                  type="text"
                  value={selectedSlackUserId}
                  onChange={(e) => {
                    setSelectedSlackUserId(e.target.value);
                    setAttemptedSubmit(false);
                  }}
                  placeholder="U05L402TR"
                  data-testid="mapping-slack-user-id-input"
                  className={cn(
                    "h-[36px] w-full rounded-[7px] border border-solid px-[11px] font-mono text-[0.75rem] uppercase text-[#f8fafc] placeholder:normal-case placeholder:text-[#475569] focus:outline-none",
                    hasSlackFormatError || hasConflictBlocked
                      ? "border-[#ef4444] bg-[#1c0d13]"
                      : "border-[#252f44] bg-[#080c15] focus:border-[#00e599]",
                  )}
                />
              </div>
            )}

            {hasSlackFormatError && (
              <p
                data-testid="mapping-slack-user-error"
                className="mt-[5px] text-[0.6875rem] text-[#fca5a5]"
              >
                {slackFormatError}
              </p>
            )}
          </div>

          {/* Conflict Alert Banner (Figma 7D) */}
          {slackUserConflict && (
            <div
              role="alert"
              data-testid="mapping-conflict-alert"
              className="flex items-start gap-[10px] rounded-[8px] border border-[#ef4444]/55 bg-[#241015] px-[12px] py-[10px]"
            >
              <AlertTriangle
                className="mt-[2px] size-[14px] shrink-0 text-[#f87171]"
                aria-hidden="true"
              />
              <div className="space-y-[2px]">
                <p className="text-[0.75rem] font-semibold text-[#fee2e2]">
                  Mapping conflict detected
                </p>
                <p className="text-[0.6875rem] leading-[0.9375rem] text-[#fecaca]">
                  Slack member {slackMemberPreviewLabel} is already mapped to
                  GitHub user{" "}
                  <code className="font-mono font-semibold">
                    @{slackUserConflict.github_login}
                  </code>
                  . Choose a different Slack member or remove the existing
                  mapping first.
                </p>
              </div>
            </div>
          )}

          {/* Live Preview Strip (Figma 7C) */}
          {!slackUserConflict &&
            normalizedLogin &&
            !githubFormatError &&
            !slackFormatError && (
              <div
                data-testid="mapping-preview-strip"
                className="flex items-center gap-[8px] rounded-[7px] border border-[#182032] bg-[#070a12] px-[11px] py-[8px] font-mono text-[0.6875rem]"
              >
                <span className="text-[0.6875rem] uppercase tracking-[0.05em] text-[#64748b]">
                  Preview
                </span>
                <span className="truncate font-medium text-[#00e599]">
                  GitHub @{normalizedLogin} → Slack {slackMemberPreviewLabel}
                </span>
              </div>
            )}

          {serverError && (
            <div
              role="alert"
              data-testid="mapping-modal-server-error"
              className="rounded-[8px] border border-[#ef4444]/45 bg-[#241015] px-[12px] py-[9px] text-[0.71875rem] text-[#fca5a5]"
            >
              {serverError}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-[#182032] bg-[#0c111d] px-[20px] py-[12px]">
          <span
            className={cn(
              "font-mono text-[0.6875rem]",
              hasConflictBlocked || (attemptedSubmit && validationIssueCount > 0)
                ? "text-[#fca5a5]"
                : "text-[#64748b]",
            )}
          >
            {hasConflictBlocked || (attemptedSubmit && validationIssueCount > 0)
              ? `${Math.max(1, validationIssueCount)} validation ${
                  validationIssueCount === 1 ? "issue" : "issues"
                } · Save blocked`
              : mode === "add"
                ? "Ready to map contributor"
                : "Ready to update mapping"}
          </span>

          <div className="flex items-center gap-[8px]">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="h-[32px] rounded-[7px] border border-[#252f44] bg-[#131826] px-[12px] text-[0.75rem] font-medium text-[#cbd5e1] transition-colors hover:border-[#3b455e] hover:text-[#f8fafc] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || hasConflictBlocked}
              data-testid="mapping-modal-submit"
              className={cn(
                "inline-flex h-[32px] items-center gap-1.5 rounded-[7px] px-[14px] text-[0.75rem] font-semibold transition-colors",
                isSubmitting || hasConflictBlocked
                  ? "cursor-not-allowed border border-[#252f44] bg-[#1c2433] text-[#64748b]"
                  : "bg-[#00e599] text-[#05100c] hover:bg-[#2df0b0]",
              )}
            >
              {isSubmitting && (
                <Loader2
                  className="size-[12px] animate-spin"
                  aria-hidden="true"
                />
              )}
              <span>{mode === "add" ? "Save Mapping" : "Save Changes"}</span>
            </button>
          </div>
        </div>
      </form>
    </ProjectModalShell>
  );
}
