"use client";

import { useId } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import {
  ModalCloseButton,
  ProjectModalShell,
} from "@/components/projects/project-modal-shell";
import type {
  DiscordMemberItem,
  GithubDiscordMappingItem,
} from "@/types/discord-mappings";

interface RemoveDiscordMappingModalProps {
  open: boolean;
  mapping: GithubDiscordMappingItem | null;
  discordMember: DiscordMemberItem | null;
  projectName: string;
  isSubmitting: boolean;
  serverError: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

export function RemoveDiscordMappingModal({
  open,
  mapping,
  discordMember,
  projectName,
  isSubmitting,
  serverError,
  onClose,
  onConfirm,
}: RemoveDiscordMappingModalProps) {
  const titleId = useId();
  const descriptionId = useId();

  if (!mapping) {
    return null;
  }

  const discordLabel = discordMember
    ? `@${discordMember.username} (${mapping.discord_user_id})`
    : mapping.discord_user_id;

  return (
    <ProjectModalShell
      open={open}
      onClose={onClose}
      titleId={titleId}
      descriptionId={descriptionId}
      dismissLocked={isSubmitting}
      maxWidthClassName="max-w-[480px]"
      accentTone="danger"
    >
      <div className="flex items-start justify-between gap-3 border-b border-[#182032] px-[20px] pt-[18px] pb-[14px]">
        <div className="flex items-center gap-[10px]">
          <div className="flex size-[32px] shrink-0 items-center justify-center rounded-[8px] border border-[#ef4444]/45 bg-[#2a1216] text-[#f87171]">
            <AlertTriangle className="size-[16px]" aria-hidden="true" />
          </div>
          <h2
            id={titleId}
            className="text-[1rem] font-bold leading-[1.375rem] text-[#f8fafc]"
          >
            Remove GitHub-to-Discord Mapping?
          </h2>
        </div>
        <ModalCloseButton onClick={onClose} disabled={isSubmitting} />
      </div>

      <div className="space-y-[12px] px-[20px] py-[16px]">
        <p
          id={descriptionId}
          className="text-[0.78125rem] leading-[1.125rem] text-[#cbd5e1]"
        >
          Unlinking GitHub{" "}
          <code className="font-mono font-semibold text-[#f8fafc]">
            @{mapping.github_login}
          </code>{" "}
          from Discord{" "}
          <code className="font-mono font-semibold text-[#f8fafc]">
            {discordLabel}
          </code>{" "}
          removes direct Discord <code className="font-mono">&lt;@user_id&gt;</code>{" "}
          reviewer mentions for this contributor in {projectName}.
        </p>

        <div className="rounded-[8px] border border-[#ef4444]/45 bg-[#241015] px-[12px] py-[10px]">
          <p className="font-mono text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[#fca5a5]">
            Immediate Effect
          </p>
          <p className="mt-[4px] text-[0.71875rem] leading-[1rem] text-[#fecaca]">
            Outbound Discord alert routing falls back to unmentioned GitHub
            handles until re-mapped. You can re-add the mapping anytime.
          </p>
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
          type="button"
          onClick={onConfirm}
          disabled={isSubmitting}
          data-testid="confirm-remove-discord-mapping-button"
          className="inline-flex h-[34px] items-center gap-[6px] rounded-[7px] bg-[#dc2626] px-[14px] text-[0.75rem] font-semibold text-white hover:bg-[#b91c1c] disabled:cursor-not-allowed disabled:opacity-55"
        >
          {isSubmitting && (
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          )}
          <span>{isSubmitting ? "Removing..." : "Remove Mapping"}</span>
        </button>
      </div>
    </ProjectModalShell>
  );
}
