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
  findDiscordGithubLoginConflict,
  findDiscordUserConflict,
  formatDiscordMemberInitials,
  normalizeDiscordSnowflake,
  normalizeGithubLogin,
  validateDiscordUserId,
  validateGithubLogin,
} from "@/lib/discord-mappings-api";
import { cn } from "@/lib/utils";
import type {
  DiscordMemberItem,
  GithubDiscordMappingItem,
  GithubDiscordMappingPayload,
} from "@/types/discord-mappings";

interface DiscordMappingModalProps {
  open: boolean;
  mode: "add" | "edit";
  initialMapping: GithubDiscordMappingItem | null;
  existingMappings: GithubDiscordMappingItem[];
  discordMembers: DiscordMemberItem[];
  membersPermissionWarning?: string | null;
  isSubmitting: boolean;
  serverError: string | null;
  onClose: () => void;
  onSubmit: (payload: GithubDiscordMappingPayload) => void;
}

export function DiscordMappingModal({
  open,
  mode,
  initialMapping,
  existingMappings,
  discordMembers,
  membersPermissionWarning,
  isSubmitting,
  serverError,
  onClose,
  onSubmit,
}: DiscordMappingModalProps) {
  const titleId = useId();
  const githubInputId = useId();
  const manualDiscordId = useId();

  const [githubLoginInput, setGithubLoginInput] = useState("");
  const [selectedDiscordUserId, setSelectedDiscordUserId] = useState("");
  const [memberSearch, setMemberSearch] = useState("");
  const [useManualDiscordId, setUseManualDiscordId] = useState(false);
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);

  const excludeId = mode === "edit" ? initialMapping?.id : undefined;

  useEffect(() => {
    if (!open) return;
    setGithubLoginInput(
      initialMapping ? `@${initialMapping.github_login}` : "",
    );
    setSelectedDiscordUserId(initialMapping?.discord_user_id ?? "");
    setMemberSearch("");
    setUseManualDiscordId(
      Boolean(membersPermissionWarning && discordMembers.length === 0) ||
        discordMembers.length === 0,
    );
    setAttemptedSubmit(false);
  }, [open, initialMapping, discordMembers.length, membersPermissionWarning]);

  const normalizedLogin = normalizeGithubLogin(githubLoginInput);
  const normalizedDiscordId = normalizeDiscordSnowflake(selectedDiscordUserId);

  const selectedDiscordMember = useMemo(
    () =>
      normalizedDiscordId
        ? discordMembers.find((m) => m.id === normalizedDiscordId) ?? null
        : null,
    [discordMembers, normalizedDiscordId],
  );

  const previousDiscordMember = useMemo(
    () =>
      initialMapping
        ? discordMembers.find((m) => m.id === initialMapping.discord_user_id) ??
          null
        : null,
    [initialMapping, discordMembers],
  );

  const filteredMembers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase().replace(/^@/, "");
    if (!q) return discordMembers;
    return discordMembers.filter(
      (m) =>
        m.display_name.toLowerCase().includes(q) ||
        m.username.toLowerCase().includes(q) ||
        (m.global_name?.toLowerCase().includes(q) ?? false) ||
        (m.nick?.toLowerCase().includes(q) ?? false) ||
        m.id.toLowerCase().includes(q),
    );
  }, [discordMembers, memberSearch]);

  const githubFormatError =
    mode === "add" ? validateGithubLogin(githubLoginInput) : null;
  const githubDuplicate =
    mode === "add"
      ? findDiscordGithubLoginConflict(existingMappings, githubLoginInput, excludeId)
      : undefined;
  const discordFormatError = validateDiscordUserId(selectedDiscordUserId);
  const discordUserConflict = findDiscordUserConflict(
    existingMappings,
    selectedDiscordUserId,
    excludeId,
  );

  const hasGithubError =
    attemptedSubmit && Boolean(githubFormatError || githubDuplicate);
  const hasDiscordFormatError = attemptedSubmit && Boolean(discordFormatError);
  const hasConflictBlocked = Boolean(discordUserConflict);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setAttemptedSubmit(true);

    if (
      isSubmitting ||
      githubFormatError ||
      githubDuplicate ||
      discordFormatError ||
      discordUserConflict
    ) {
      return;
    }

    onSubmit({
      github_login: normalizedLogin,
      discord_user_id: normalizedDiscordId,
    });
  };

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
        data-testid="discord-mapping-modal-form"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#182032] px-[20px] pt-[18px] pb-[14px]">
          <div>
            {mode === "add" ? (
              <span className="inline-flex items-center rounded-[5px] border border-[#00e599]/40 bg-[#062a1c] px-[7px] py-[2px] font-mono text-[0.6875rem] font-bold uppercase tracking-[0.05em] text-[#00e599]">
                New Identity Mapping
              </span>
            ) : hasConflictBlocked ? (
              <span className="inline-flex items-center rounded-[5px] border border-[#ef4444]/50 bg-[#2b1018] px-[7px] py-[2px] font-mono text-[0.6875rem] font-bold uppercase tracking-[0.05em] text-[#fca5a5]">
                Edit Mapping · Conflict Blocked
              </span>
            ) : (
              <span className="inline-flex items-center rounded-[5px] border border-[#5865F2]/50 bg-[#1a1f42] px-[7px] py-[2px] font-mono text-[0.6875rem] font-bold uppercase tracking-[0.05em] text-[#a5b4fc]">
                Edit Mapping
              </span>
            )}
            <h2
              id={titleId}
              className="mt-[6px] text-[1.0625rem] font-bold leading-[1.375rem] text-[#f8fafc]"
            >
              {mode === "add"
                ? "Add GitHub-to-Discord Mapping"
                : "Edit GitHub-to-Discord Mapping"}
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
                  {previousDiscordMember
                    ? `${previousDiscordMember.display_name} (@${previousDiscordMember.username} · ${initialMapping.discord_user_id})`
                    : initialMapping.discord_user_id}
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
                  data-testid="discord-mapping-github-login-input"
                  className={cn(
                    "mt-[5px] h-[36px] w-full rounded-[7px] border bg-[#080c15] px-[11px] font-mono text-[0.75rem] text-[#f8fafc] placeholder:text-[#64748b] focus:outline-none focus:ring-2",
                    hasGithubError
                      ? "border-[#ef4444]/60 focus:border-[#ef4444] focus:ring-[#ef4444]/20"
                      : "border-[#252f44] focus:border-[#00e599]/60 focus:ring-[#00e599]/20",
                  )}
                />
                {hasGithubError && (
                  <p role="alert" className="mt-[5px] text-[0.6875rem] text-[#f87171]">
                    {githubDuplicate
                      ? `GitHub user @${githubDuplicate.github_login} is already mapped to ${githubDuplicate.discord_user_id}.`
                      : githubFormatError}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Discord Guild Member Picker */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#64748b]">
                Discord Guild Member
              </span>
              {discordMembers.length > 0 && (
                <button
                  type="button"
                  onClick={() => setUseManualDiscordId((prev) => !prev)}
                  className="text-[0.6875rem] font-medium text-[#67e8f9] hover:underline"
                >
                  {useManualDiscordId
                    ? "Pick from Guild members"
                    : "Enter Snowflake User ID manually"}
                </button>
              )}
            </div>

            {membersPermissionWarning && (
              <div
                data-testid="discord-members-intent-warning"
                className="mt-[6px] flex items-start gap-2 rounded-[7px] border border-[#f59e0b]/30 bg-[#f59e0b]/[0.08] px-3 py-2 text-[0.6875rem] leading-[0.9375rem] text-[#fde68a]"
              >
                <AlertTriangle
                  className="mt-0.5 size-3.5 shrink-0 text-[#fbbf24]"
                  aria-hidden="true"
                />
                <span>
                  Discord returned{" "}
                  <code className="font-mono font-semibold">
                    {membersPermissionWarning}
                  </code>
                  . Enable the{" "}
                  <strong>Server Members Intent</strong> in Discord Developer
                  Portal &rarr; Bot, or paste a 17-20 digit Discord User ID
                  below.
                </span>
              </div>
            )}

            {!useManualDiscordId && discordMembers.length > 0 ? (
              <div className="mt-[6px] overflow-hidden rounded-[8px] border border-[#252f44] bg-[#080c15]">
                <div className="relative border-b border-[#182032] p-2">
                  <Search
                    className="pointer-events-none absolute left-4 top-1/2 size-3.5 -translate-y-1/2 text-[#64748b]"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={memberSearch}
                    onChange={(e) => setMemberSearch(e.target.value)}
                    placeholder="Search Guild members by display name, handle, or ID..."
                    data-testid="discord-member-search-input"
                    className="h-[30px] w-full rounded-[6px] border border-[#1e293b] bg-[#05080f] pl-8 pr-2.5 text-[0.71875rem] text-[#e2e8f0] placeholder:text-[#64748b] focus:border-[#00e599]/60 focus:outline-none"
                  />
                </div>

                <div className="max-h-[180px] overflow-y-auto p-1.5">
                  {filteredMembers.length === 0 ? (
                    <p className="px-2 py-4 text-center text-[0.71875rem] text-[#94a3b8]">
                      No Discord members match &ldquo;{memberSearch}&rdquo;.
                    </p>
                  ) : (
                    filteredMembers.map((member) => {
                      const isPicked = normalizedDiscordId === member.id;
                      return (
                        <button
                          key={member.id}
                          type="button"
                          onClick={() => {
                            setSelectedDiscordUserId(member.id);
                            setAttemptedSubmit(false);
                          }}
                          data-testid={`discord-member-option-${member.id}`}
                          className={cn(
                            "flex w-full items-center justify-between gap-2.5 rounded-[6px] px-2.5 py-2 text-left transition-colors",
                            isPicked
                              ? "bg-[#00e599]/12 text-[#00e599]"
                              : "text-[#e2e8f0] hover:bg-white/[0.04]",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <span className="flex size-[26px] shrink-0 items-center justify-center rounded-full border border-[#5865F2]/40 bg-[#5865F2]/15 font-mono text-[0.6875rem] font-bold text-[#a5b4fc]">
                              {formatDiscordMemberInitials(member.display_name)}
                            </span>
                            <span className="min-w-0">
                              <span className="block truncate text-[0.75rem] font-medium">
                                {member.display_name}
                              </span>
                              <span className="block truncate font-mono text-[0.6875rem] text-[#94a3b8]">
                                @{member.username} · {member.id}
                              </span>
                            </span>
                          </span>
                          {isPicked && (
                            <Check
                              className="size-3.5 shrink-0 text-[#00e599]"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            ) : (
              <div className="mt-[6px]">
                <input
                  id={manualDiscordId}
                  type="text"
                  inputMode="numeric"
                  value={selectedDiscordUserId}
                  onChange={(e) => {
                    setSelectedDiscordUserId(e.target.value);
                    setAttemptedSubmit(false);
                  }}
                  placeholder="17-20 digit Discord Snowflake User ID"
                  data-testid="discord-manual-user-id-input"
                  className={cn(
                    "h-[36px] w-full rounded-[7px] border bg-[#080c15] px-[11px] font-mono text-[0.75rem] text-[#f8fafc] placeholder:text-[#64748b] focus:outline-none focus:ring-2",
                    hasDiscordFormatError
                      ? "border-[#ef4444]/60 focus:border-[#ef4444] focus:ring-[#ef4444]/20"
                      : "border-[#252f44] focus:border-[#00e599]/60 focus:ring-[#00e599]/20",
                  )}
                />
                <p className="mt-1 text-[0.6875rem] text-[#64748b]">
                  Right-click user in Discord (Developer Mode enabled) &rarr;
                  Copy User ID.
                </p>
              </div>
            )}

            {selectedDiscordMember && !hasConflictBlocked && (
              <p className="mt-[6px] flex items-center gap-1.5 text-[0.6875rem] text-[#00e599]">
                <Check className="size-3" aria-hidden="true" />
                <span>
                  Selected:{" "}
                  <strong className="font-semibold">
                    {selectedDiscordMember.display_name}
                  </strong>{" "}
                  <span className="font-mono text-[#94a3b8]">
                    (@{selectedDiscordMember.username} ·{" "}
                    {selectedDiscordMember.id})
                  </span>
                </span>
              </p>
            )}

            {hasDiscordFormatError && !discordUserConflict && (
              <p role="alert" className="mt-[5px] text-[0.6875rem] text-[#f87171]">
                {discordFormatError}
              </p>
            )}

            {discordUserConflict && (
              <div
                role="alert"
                className="mt-[6px] flex items-start gap-2 rounded-[7px] border border-[#ef4444]/45 bg-[#241015] px-3 py-2 text-[0.71875rem] text-[#fecaca]"
              >
                <X
                  className="mt-0.5 size-3.5 shrink-0 text-[#f87171]"
                  aria-hidden="true"
                />
                <span>
                  Discord user{" "}
                  <code className="font-mono font-semibold">
                    {discordUserConflict.discord_user_id}
                  </code>{" "}
                  is already mapped to{" "}
                  <code className="font-mono font-semibold">
                    @{discordUserConflict.github_login}
                  </code>
                  . Pick a different member.
                </span>
              </div>
            )}
          </div>

          {serverError && (
            <div
              role="alert"
              className="rounded-[8px] border border-[#ef4444]/45 bg-[#241015] px-[12px] py-[8px] text-[0.75rem] text-[#fca5a5]"
            >
              {serverError}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-[8px] border-t border-[#182032] bg-[#090d16] px-[20px] py-[14px]">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="inline-flex h-[34px] items-center rounded-[7px] border border-[#252f44] bg-[#111622] px-[14px] text-[0.75rem] font-medium text-[#e2e8f0] hover:border-[#3b4764] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSubmitting || Boolean(discordUserConflict)}
            data-testid="save-discord-mapping-button"
            className="inline-flex h-[34px] items-center gap-[6px] rounded-[7px] bg-[#00e599] px-[14px] text-[0.75rem] font-semibold text-[#05080f] hover:bg-[#2df0b0] disabled:cursor-not-allowed disabled:opacity-55"
          >
            {isSubmitting && (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            )}
            <span>
              {isSubmitting
                ? "Saving..."
                : mode === "add"
                  ? "Save Mapping"
                  : "Update Mapping"}
            </span>
          </button>
        </div>
      </form>
    </ProjectModalShell>
  );
}
