"use client";

import { useId } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import {
  ModalCloseButton,
  ProjectModalShell,
} from "@/components/projects/project-modal-shell";
import type {
  GithubSlackMappingItem,
  SlackUserItem,
} from "@/types/slack-mappings";

interface RemoveSlackMappingModalProps {
  open: boolean;
  mapping: GithubSlackMappingItem | null;
  slackUser: SlackUserItem | null;
  projectName: string;
  isSubmitting: boolean;
  serverError: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

export function RemoveSlackMappingModal({
  open,
  mapping,
  slackUser,
  projectName,
  isSubmitting,
  serverError,
  onClose,
  onConfirm,
}: RemoveSlackMappingModalProps) {
  const titleId = useId();
  const descriptionId = useId();

  if (!mapping) {
    return null;
  }

  const slackLabel = slackUser
    ? `@${slackUser.username} (${mapping.slack_user_id})`
    : mapping.slack_user_id;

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
            Remove GitHub-to-Slack Mapping?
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
          from Slack{" "}
          <code className="font-mono font-semibold text-[#f8fafc]">
            {slackLabel}
          </code>{" "}
          removes direct Slack <code className="font-mono">@mentions</code> for
          this contributor in {projectName}.
        </p>

        <div className="rounded-[8px] border border-[#ef4444]/45 bg-[#241015] px-[12px] py-[10px]">
          <p className="font-mono text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[#fca5a5]">
            Immediate Effect
          </p>
          <ul className="mt-[6px] list-disc space-y-[3px] pl-[16px] text-[0.71875rem] leading-[1rem] text-[#fecaca]">
            <li>
              Stale PR nudges &amp; scope alerts will fall back to GitHub handle{" "}
              <code className="font-mono">@{mapping.github_login}</code>
            </li>
            <li>
              <code className="font-mono">@{mapping.github_login}</code> can be
              re-linked anytime
            </li>
          </ul>
        </div>

        {serverError && (
          <div
            role="alert"
            data-testid="remove-mapping-server-error"
            className="rounded-[8px] border border-[#ef4444]/45 bg-[#241015] px-[12px] py-[9px] text-[0.71875rem] text-[#fca5a5]"
          >
            {serverError}
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-[8px] border-t border-[#182032] bg-[#0c111d] px-[20px] py-[12px]">
        <button
          type="button"
          autoFocus
          onClick={onClose}
          disabled={isSubmitting}
          className="h-[32px] rounded-[7px] border border-[#252f44] bg-[#131826] px-[12px] text-[0.75rem] font-medium text-[#cbd5e1] transition-colors hover:border-[#3b455e] hover:text-[#f8fafc] disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={isSubmitting}
          data-testid="confirm-remove-mapping-button"
          className="inline-flex h-[32px] items-center gap-1.5 rounded-[7px] bg-[#ef4444] px-[14px] text-[0.75rem] font-semibold text-white transition-colors hover:bg-[#f87171] disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSubmitting && (
            <Loader2 className="size-[12px] animate-spin" aria-hidden="true" />
          )}
          <span>Remove Mapping</span>
        </button>
      </div>
    </ProjectModalShell>
  );
}
