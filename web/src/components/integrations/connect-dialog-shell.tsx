"use client";

import { useEffect, useId, useRef, useState } from "react";
import { AlertCircle, Check, Copy, Eye, EyeOff, RefreshCw, X } from "lucide-react";
import { cn } from "@/lib/utils";

/* -------------------------------------------------------------------------- */
/* Small shared elements                                                      */
/* -------------------------------------------------------------------------- */

export function Badge({
  tone,
  dot = false,
  children,
}: {
  tone: "green" | "amber" | "muted";
  dot?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-[4px] border px-1.5 py-0.5 font-mono text-[0.6875rem] leading-[0.875rem]",
        tone === "green" &&
          "border-[#00e599]/25 bg-[#00e599]/10 text-[#00e599]",
        tone === "amber" &&
          "border-[#fbbf24]/25 bg-[#fbbf24]/10 text-[#fbbf24]",
        tone === "muted" && "border-[#252b3b] bg-[#0f131d] text-[#a3acc2]",
      )}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 rounded-full",
            tone === "green" && "bg-[#00e599]",
            tone === "amber" && "bg-[#fbbf24]",
            tone === "muted" && "bg-[#a3acc2]",
          )}
        />
      )}
      {children}
    </span>
  );
}

export function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="font-mono text-[0.6875rem] font-semibold uppercase leading-[0.9375rem] tracking-[0.8px] text-[#a3acc2]">
      {children}
    </h3>
  );
}

export function PrimaryButton({
  className,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "inline-flex h-[32px] items-center justify-center gap-1.5 rounded-[6px] bg-[#00e599] px-3.5 text-[0.75rem] font-semibold text-[#0f131d] transition-colors hover:bg-[#2df0b0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#131824] disabled:opacity-60",
        className,
      )}
    >
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* Modal shell                                                                */
/* -------------------------------------------------------------------------- */

export function ModalShell({
  size,
  headerLayout = "inline",
  icon,
  title,
  subtitle,
  titleId,
  onClose,
  closeLabel = "Close dialog",
  dismissOnBackdrop = true,
  footer,
  children,
}: {
  size: "sm" | "md" | "xl" | "lg";
  /** "inline": boxed icon beside title/subtitle, divider below.
   *  "stacked": bare icon + title on one row, subtitle full-width beneath, no divider. */
  headerLayout?: "inline" | "stacked";
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  titleId: string;
  onClose: () => void;
  closeLabel?: string;
  dismissOnBackdrop?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);

  // Each step remounts the shell, so this focuses the dialog on every step change
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;
      const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const closeButton = (
    <button
      type="button"
      onClick={onClose}
      aria-label={closeLabel}
      className="flex size-[28px] shrink-0 items-center justify-center rounded-[6px] text-[#7c839b] transition-colors hover:bg-white/[0.05] hover:text-[#e2e8f0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
    >
      <X className="size-4" aria-hidden="true" />
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-[90] !mt-0 flex items-start justify-center overflow-y-auto bg-[#05070b]/80 p-4 backdrop-blur-[2px] sm:items-center"
      onMouseDown={(e) => {
        if (dismissOnBackdrop && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn(
          "my-auto flex max-h-[calc(100dvh-2rem)] w-full flex-col overflow-hidden rounded-[12px] border border-[#252b3b] bg-[#171b26] shadow-[0px_25px_50px_-12px_rgba(0,0,0,0.7)] outline-none",
          size === "lg"
            ? "h-[580px] max-w-[610px]"
            : size === "xl"
              ? "h-auto max-w-[540px]"
              : size === "md"
                ? "h-auto max-w-[440px]"
                : "h-auto max-w-[400px]",
        )}
      >
        {headerLayout === "stacked" ? (
          <header className="shrink-0 px-6 pb-2 pt-5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <span aria-hidden="true" className="flex shrink-0">
                  {icon}
                </span>
                <h2
                  id={titleId}
                  className="truncate text-[1.125rem] font-semibold leading-[1.5rem] text-[#e2e8f0]"
                >
                  {title}
                </h2>
              </div>
              {closeButton}
            </div>
            {subtitle && (
              <p className="mt-1 text-[0.75rem] leading-[1.0625rem] text-[#7c839b]">
                {subtitle}
              </p>
            )}
          </header>
        ) : (
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[#1f2433] bg-[#161b26] px-6 py-4">
            <div className="flex min-w-0 items-center gap-3">
              <div
                aria-hidden="true"
                className="flex size-[40px] shrink-0 items-center justify-center rounded-[8px] border border-[#252b3b] bg-[#0a0d14]"
              >
                {icon}
              </div>
              <div className="min-w-0">
                <h2
                  id={titleId}
                  className={cn(
                    "truncate font-semibold text-[#e2e8f0]",
                    subtitle
                      ? "text-[1rem] leading-[1.375rem]"
                      : "text-[0.875rem] leading-[1.25rem]",
                  )}
                >
                  {title}
                </h2>
                {subtitle && (
                  <p className="truncate text-[0.75rem] leading-[1.0625rem] text-[#7c839b]">
                    {subtitle}
                  </p>
                )}
              </div>
            </div>
            {closeButton}
          </header>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {children}
        </div>

        {footer && (
          <footer className="shrink-0 border-t border-[#1f2433] bg-[#161b26] px-6 py-4">
            {footer}
          </footer>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* "Connecting…" and "Connection failed" screens (identical across providers) */
/* -------------------------------------------------------------------------- */

export function ConnectingStep({
  icon,
  providerName,
  description,
  progress,
  onCancel,
}: {
  icon: React.ReactNode;
  providerName: string;
  description: string;
  progress: number;
  onCancel: () => void;
}) {
  const titleId = useId();

  return (
    <ModalShell
      size="sm"
      icon={icon}
      titleId={titleId}
      title={`Connecting to ${providerName}`}
      onClose={onCancel}
      closeLabel="Cancel connection"
      dismissOnBackdrop={false}
      footer={
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex h-[28px] items-center rounded-[6px] border border-[#252b3b] bg-[#0f131d] px-3 text-[0.6875rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#7c839b]/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
          >
            Cancel
          </button>
        </div>
      }
    >
      <div
        role="status"
        aria-live="polite"
        className="flex flex-col items-center px-6 py-8 text-center"
      >
        <div
          aria-hidden="true"
          className="relative mb-5 flex size-[36px] items-center justify-center"
        >
          <div className="absolute inset-0 rounded-full border-2 border-[#00e599]/15 border-t-[#00e599] animate-spin" />
          <div className="size-1.5 rounded-full bg-[#00e599]" />
        </div>
        <h2 className="text-[1rem] font-semibold leading-[1.5rem] text-[#e2e8f0]">
          Connecting to {providerName}&hellip;
        </h2>
        <p className="mt-1 text-[0.6875rem] leading-[1rem] text-[#7c839b]">
          {description}
        </p>

        <div
          role="progressbar"
          aria-label="Connection progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
          className="mt-5 h-[3px] w-full overflow-hidden rounded-full bg-[#1f2433]"
        >
          <div
            className="h-full rounded-full bg-[#00e599] transition-[width] duration-500 ease-out"
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>
    </ModalShell>
  );
}

export function FailedStep({
  icon,
  providerName,
  errorDetail,
  onClose,
  onRetry,
}: {
  icon: React.ReactNode;
  providerName: string;
  errorDetail?: string | null;
  onClose: () => void;
  onRetry: () => void;
}) {
  const titleId = useId();

  return (
    <ModalShell
      size="sm"
      icon={icon}
      titleId={titleId}
      title="Connection Failed"
      onClose={onClose}
      footer={
        <PrimaryButton onClick={onRetry} className="h-[34px] w-full">
          <RefreshCw className="size-3" aria-hidden="true" />
          Retry
        </PrimaryButton>
      }
    >
      <div
        role="alert"
        className="flex flex-col items-center px-6 pb-8 pt-8 text-center"
      >
        <div
          aria-hidden="true"
          className="mb-4 flex size-[40px] items-center justify-center rounded-full border border-[#ef4444]/30 bg-[#ef4444]/10"
        >
          <AlertCircle className="size-[18px] text-[#ef4444]" />
        </div>
        <h2 className="text-[1rem] font-semibold leading-[1.5rem] text-[#e2e8f0]">
          Unable to connect to {providerName}
        </h2>
        <p className="mt-1 text-[0.6875rem] leading-[1rem] text-[#7c839b]">
          {errorDetail && errorDetail.trim().length > 0
            ? errorDetail
            : "Please check your settings and try again."}
        </p>
      </div>
    </ModalShell>
  );
}

/* -------------------------------------------------------------------------- */
/* Shared webhook payload URL & signing secret block                          */
/* -------------------------------------------------------------------------- */

export function ConnectedWebhookCredentials({
  webhookUrl,
  webhookSecret,
  webhookSecretMasked,
  urlLabel = "Webhook payload URL",
  urlDescription,
  secretLabel = "Webhook signing secret",
  secretDescription,
  verifiedBadge,
}: {
  webhookUrl?: string;
  webhookSecret?: string | null;
  webhookSecretMasked?: string | null;
  urlLabel?: string;
  urlDescription?: string;
  secretLabel?: string;
  secretDescription?: string;
  verifiedBadge?: string;
}) {
  const [copiedField, setCopiedField] = useState<"url" | "secret" | null>(null);
  const [secretVisible, setSecretVisible] = useState(false);
  const resetTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  const copyValue = async (field: "url" | "secret", value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.clearTimeout(resetTimer.current);
      resetTimer.current = window.setTimeout(() => setCopiedField(null), 1800);
    } catch {
      // Clipboard may be unavailable in insecure contexts; input stays selectable.
    }
  };

  if (!webhookUrl && !webhookSecret && !webhookSecretMasked) {
    return null;
  }

  return (
    <div className="flex w-full flex-col gap-3.5 text-left">
      {webhookUrl && (
        <section>
          <div className="flex items-center justify-between gap-2">
            <SectionLabel>{urlLabel}</SectionLabel>
            {verifiedBadge && (
              <span className="inline-flex items-center gap-1 font-mono text-[0.6875rem] text-[#22d3ee]">
                {verifiedBadge}
              </span>
            )}
          </div>
          {urlDescription && (
            <p className="mt-1.5 text-[0.6875rem] leading-[1rem] text-[#7c839b]">
              {urlDescription}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-stretch gap-2 sm:flex-nowrap">
            <input
              readOnly
              aria-label="Webhook payload URL"
              value={webhookUrl}
              onFocus={(e) => e.currentTarget.select()}
              className="h-[36px] min-w-[140px] flex-1 rounded-[6px] border border-[#252b3b] bg-[#0a0d14] px-3 font-mono text-[0.6875rem] text-[#e2e8f0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]/40"
            />
            <button
              type="button"
              onClick={() => void copyValue("url", webhookUrl)}
              data-testid="webhook-url-copy-button"
              className="inline-flex h-[36px] shrink-0 items-center gap-1.5 rounded-[6px] border border-[#252b3b] bg-[#0f131d] px-3 text-[0.6875rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#7c839b]/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
            >
              {copiedField === "url" ? (
                <Check className="size-3 text-[#00e599]" aria-hidden="true" />
              ) : (
                <Copy className="size-3" aria-hidden="true" />
              )}
              <span aria-live="polite">
                {copiedField === "url" ? "Copied" : "Copy URL"}
              </span>
            </button>
          </div>
        </section>
      )}

      {(webhookSecret || webhookSecretMasked) && (
        <section>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SectionLabel>{secretLabel}</SectionLabel>
            <Badge tone={webhookSecret ? "amber" : "muted"}>
              {webhookSecret ? "Shown once — store securely" : "Configured"}
            </Badge>
          </div>

          {webhookSecret ? (
            <>
              <p className="mt-1.5 text-[0.6875rem] leading-[1rem] text-[#7c839b]">
                {secretDescription ??
                  "Save this HMAC-SHA256 signing secret now. For security, the plaintext secret cannot be viewed again after closing this dialog."}
              </p>
              <div className="mt-2 flex flex-wrap items-stretch gap-2 sm:flex-nowrap">
                <input
                  readOnly
                  type={secretVisible ? "text" : "password"}
                  aria-label="Webhook signing secret"
                  value={webhookSecret}
                  onFocus={(e) => e.currentTarget.select()}
                  className="h-[36px] min-w-[140px] flex-1 rounded-[6px] border border-[#252b3b] bg-[#0a0d14] px-3 font-mono text-[0.6875rem] text-[#e2e8f0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]/40"
                />
                <button
                  type="button"
                  onClick={() => setSecretVisible((prev) => !prev)}
                  aria-label={
                    secretVisible
                      ? "Hide webhook secret"
                      : "Reveal webhook secret"
                  }
                  className="inline-flex h-[36px] shrink-0 items-center justify-center rounded-[6px] border border-[#252b3b] bg-[#0f131d] px-2.5 text-[#a3acc2] transition-colors hover:text-[#e2e8f0]"
                >
                  {secretVisible ? (
                    <EyeOff className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Eye className="size-3.5" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void copyValue("secret", webhookSecret)}
                  data-testid="webhook-secret-copy-button"
                  className="inline-flex h-[36px] shrink-0 items-center gap-1.5 rounded-[6px] border border-[#252b3b] bg-[#0f131d] px-3 text-[0.6875rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#7c839b]/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                >
                  {copiedField === "secret" ? (
                    <Check className="size-3 text-[#00e599]" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3" aria-hidden="true" />
                  )}
                  <span aria-live="polite">
                    {copiedField === "secret" ? "Copied" : "Copy Secret"}
                  </span>
                </button>
              </div>
            </>
          ) : (
            <div className="mt-2 rounded-[6px] border border-[#252b3b] bg-[#0a0d14] px-3 py-2.5">
              <p
                data-testid="webhook-secret-masked-value"
                className="font-mono text-[0.6875rem] text-[#e2e8f0]"
              >
                {webhookSecretMasked}
              </p>
              <p className="mt-1 text-[0.6875rem] leading-[0.875rem] text-[#7c839b]">
                Plaintext signing secrets are shown once on creation. Reconnect
                the integration to rotate if lost.
              </p>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
