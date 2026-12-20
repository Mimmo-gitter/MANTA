"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Info,
  ShieldCheck,
} from "lucide-react";
import {
  Badge,
  ConnectedWebhookCredentials,
  ConnectingStep,
  FailedStep,
  ModalShell,
  PrimaryButton,
  SectionLabel,
} from "@/components/integrations/connect-dialog-shell";
import { isApiHttpError } from "@/lib/api-client";
import { connectDiscord as connectDiscordApi } from "@/lib/integrations-api";
import { cn } from "@/lib/utils";

type Step = "intro" | "connecting" | "connected" | "failed";

export type DiscordConnection = Awaited<ReturnType<typeof connectDiscordApi>>;

interface DiscordConnectDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called when the user presses "Done" on the success screen. */
  onConnected?: (connection: DiscordConnection) => void;
}

const SNOWFLAKE_RE = /^\d{17,20}$/;
const PUBLIC_KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;

const PERMISSIONS = [
  "Deliver project health alerts and delivery threshold notifications to bound channels",
  "Register and handle the /blocker Guild Slash Command via verified Ed25519 HTTP Interactions",
];

function stripBotPrefix(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.toLowerCase().startsWith("bot ") ? trimmed.slice(4).trim() : trimmed;
}

export function DiscordMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      fill="none"
    >
      <path
        fill="#5865F2"
        d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028ZM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z"
      />
    </svg>
  );
}

const ICON = <DiscordMark className="size-[20px]" />;
const LINK_CLASS =
  "rounded-[2px] text-[#67e8f9] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]";

function ExternalHelpLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={LINK_CLASS}
    >
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function IntroStep({
  botToken,
  guildId,
  publicKey,
  onBotTokenChange,
  onGuildIdChange,
  onPublicKeyChange,
  onClose,
  onConnect,
}: {
  botToken: string;
  guildId: string;
  publicKey: string;
  onBotTokenChange: (value: string) => void;
  onGuildIdChange: (value: string) => void;
  onPublicKeyChange: (value: string) => void;
  onClose: () => void;
  onConnect: () => void;
}) {
  const titleId = useId();
  const formId = useId();
  const botTokenId = useId();
  const guildIdInputId = useId();
  const publicKeyId = useId();
  const [tokenVisible, setTokenVisible] = useState(false);

  const cleanedToken = stripBotPrefix(botToken);
  const cleanedGuild = guildId.trim();
  const cleanedPublicKey = publicKey.trim();

  const guildError =
    cleanedGuild.length > 0 && !SNOWFLAKE_RE.test(cleanedGuild)
      ? "Guild ID must be a 17-20 digit Discord Snowflake ID."
      : undefined;

  const publicKeyError =
    cleanedPublicKey.length > 0 && !PUBLIC_KEY_HEX_RE.test(cleanedPublicKey)
      ? "Application Public Key must be a 64-character hex Ed25519 key."
      : undefined;

  const canSubmit =
    cleanedToken.length > 0 &&
    SNOWFLAKE_RE.test(cleanedGuild) &&
    !publicKeyError;

  return (
    <ModalShell
      size="xl"
      icon={ICON}
      titleId={titleId}
      title="Connect Discord"
      subtitle="Guild bot & HTTP Interactions integration for M.A.N.T.A."
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-1.5 font-mono text-[0.6875rem] text-[#7c839b]">
            <Check className="size-3 shrink-0 text-[#00e599]" aria-hidden="true" />
            Live Discord REST API v10 validation
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-[32px] items-center rounded-[6px] border border-[#252b3b] bg-[#0f131d] px-3.5 text-[0.75rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#7c839b]/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
            >
              Cancel
            </button>
            <PrimaryButton
              type="submit"
              form={formId}
              disabled={!canSubmit}
              data-testid="discord-connect-submit"
            >
              Connect Discord
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </PrimaryButton>
          </div>
        </div>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) onConnect();
        }}
        className="flex flex-col gap-5 px-6 pb-6 pt-6"
      >
        <p className="text-[0.8125rem] leading-[1.25rem] text-[#a3acc2]">
          Connect your Discord server (Guild) to route project delivery alerts,
          reviewer nudges, and interactive{" "}
          <code className="font-mono text-[0.75rem] text-[#e2e8f0]">/blocker</code>{" "}
          commands.
        </p>

        {/* Bot Token */}
        <div>
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <label
              htmlFor={botTokenId}
              className="text-[0.8125rem] font-medium leading-[1.125rem] text-[#e2e8f0]"
            >
              Bot Token <span className="text-[#ef4444]">*</span>
            </label>
            <span className="font-mono text-[0.6875rem] leading-[0.875rem] text-[#7c839b]">
              masked secret
            </span>
          </div>
          <div className="relative">
            <input
              id={botTokenId}
              data-testid="discord-bot-token-input"
              type={tokenVisible ? "text" : "password"}
              value={botToken}
              onChange={(e) => onBotTokenChange(e.target.value)}
              placeholder="Paste your Discord Bot Token"
              required
              autoComplete="off"
              className="h-[38px] w-full rounded-[6px] border border-[#252b3b] bg-[#0a0d14] pl-3.5 pr-10 font-mono text-[0.75rem] text-[#e2e8f0] placeholder:text-[#7c839b]/70 transition-colors focus:border-[#00e599]/60 focus:outline-none focus:ring-2 focus:ring-[#00e599]/20"
            />
            <button
              type="button"
              onClick={() => setTokenVisible((prev) => !prev)}
              aria-label={tokenVisible ? "Hide bot token" : "Reveal bot token"}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[#7c839b] transition-colors hover:text-[#e2e8f0]"
            >
              {tokenVisible ? (
                <EyeOff className="size-3.5" aria-hidden="true" />
              ) : (
                <Eye className="size-3.5" aria-hidden="true" />
              )}
            </button>
          </div>
          <p className="mt-1.5 text-[0.6875rem] leading-[1rem] text-[#7c839b]">
            Found in{" "}
            <ExternalHelpLink href="https://discord.com/developers/applications">
              Discord Developer Portal &rarr; Your App &rarr; Bot &rarr; Token
            </ExternalHelpLink>
            . Encrypted with AES-256-GCM at rest.
          </p>
        </div>

        {/* Guild ID */}
        <div>
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <label
              htmlFor={guildIdInputId}
              className="text-[0.8125rem] font-medium leading-[1.125rem] text-[#e2e8f0]"
            >
              Guild (Server) ID <span className="text-[#ef4444]">*</span>
            </label>
            <span className="font-mono text-[0.6875rem] leading-[0.875rem] text-[#7c839b]">
              17-20 digit Snowflake
            </span>
          </div>
          <input
            id={guildIdInputId}
            data-testid="discord-guild-id-input"
            type="text"
            inputMode="numeric"
            value={guildId}
            onChange={(e) => onGuildIdChange(e.target.value)}
            placeholder="e.g. 123456789012345678"
            required
            aria-invalid={guildError ? true : undefined}
            className={cn(
              "h-[38px] w-full rounded-[6px] border bg-[#0a0d14] px-3.5 font-mono text-[0.75rem] text-[#e2e8f0] placeholder:text-[#7c839b]/70 transition-colors focus:outline-none focus:ring-2",
              guildError
                ? "border-[#ef4444]/60 focus:border-[#ef4444] focus:ring-[#ef4444]/20"
                : "border-[#252b3b] focus:border-[#00e599]/60 focus:ring-[#00e599]/20",
            )}
          />
          {guildError ? (
            <p role="alert" className="mt-1.5 text-[0.6875rem] text-[#f87171]">
              {guildError}
            </p>
          ) : (
            <p className="mt-1.5 text-[0.6875rem] leading-[1rem] text-[#7c839b]">
              Enable Developer Mode in Discord &rarr; right-click your server icon
              &rarr; <span className="text-[#e2e8f0]">Copy Server ID</span>.
            </p>
          )}
        </div>

        {/* Optional Application Public Key + Clear Outbound vs Inbound Guidance */}
        <div>
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <label
              htmlFor={publicKeyId}
              className="text-[0.8125rem] font-medium leading-[1.125rem] text-[#e2e8f0]"
            >
              Application Public Key{" "}
              <span className="font-mono text-[0.6875rem] font-normal text-[#7c839b]">
                (Optional)
              </span>
            </label>
            <span className="font-mono text-[0.6875rem] leading-[0.875rem] text-[#7c839b]">
              64-hex Ed25519
            </span>
          </div>
          <input
            id={publicKeyId}
            data-testid="discord-public-key-input"
            type="text"
            value={publicKey}
            onChange={(e) => onPublicKeyChange(e.target.value)}
            placeholder="Optional 64-char hex key (auto-resolved if omitted)"
            aria-invalid={publicKeyError ? true : undefined}
            className={cn(
              "h-[38px] w-full rounded-[6px] border bg-[#0a0d14] px-3.5 font-mono text-[0.75rem] text-[#e2e8f0] placeholder:text-[#7c839b]/70 transition-colors focus:outline-none focus:ring-2",
              publicKeyError
                ? "border-[#ef4444]/60 focus:border-[#ef4444] focus:ring-[#ef4444]/20"
                : "border-[#252b3b] focus:border-[#00e599]/60 focus:ring-[#00e599]/20",
            )}
          />
          {publicKeyError && (
            <p role="alert" className="mt-1.5 text-[0.6875rem] text-[#f87171]">
              {publicKeyError}
            </p>
          )}

          <div
            data-testid="discord-public-key-note"
            className="mt-2.5 flex items-start gap-2.5 rounded-[8px] border border-[#22d3ee]/25 bg-[#22d3ee]/[0.06] px-3.5 py-2.5"
          >
            <Info
              className="mt-0.5 size-4 shrink-0 text-[#22d3ee]"
              aria-hidden="true"
            />
            <p className="text-[0.71875rem] leading-[1.0625rem] text-[#cbd5e1]">
              <strong className="font-semibold text-[#f8fafc]">
                Outbound alerts vs. inbound /blocker:
              </strong>{" "}
              Public Key is{" "}
              <span className="text-[#00e599]">optional for outbound-only</span>{" "}
              channel alerts and nudges (M.A.N.T.A. also auto-fetches your
              application&apos;s verify key via{" "}
              <code className="font-mono text-[0.6875rem]">/oauth2/applications/@me</code>
              ), but it is{" "}
              <span className="text-[#fbbf24]">
                required for inbound <code className="font-mono text-[0.6875rem]">/blocker</code> HTTP Interactions
              </span>{" "}
              alongside configuring the Interactions Endpoint URL generated in the
              next step.
            </p>
          </div>
        </div>

        {/* Inline Setup Hint */}
        <section className="rounded-[8px] border border-[#252b3b] bg-[#161b26]/60 p-4">
          <div className="flex items-start gap-3">
            <ShieldCheck
              className="mt-0.5 size-4 shrink-0 text-[#00e599]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <h3 className="text-[0.8125rem] font-medium leading-[1.125rem] text-[#e2e8f0]">
                After connecting: Developer Portal Setup
              </h3>
              <p className="mt-0.5 text-[0.6875rem] leading-[1rem] text-[#7c839b]">
                M.A.N.T.A. generates a unique tenant-scoped{" "}
                <span className="text-[#e2e8f0]">Interactions Endpoint URL</span>{" "}
                and registers the{" "}
                <code className="font-mono text-[0.6875rem] text-[#e2e8f0]">
                  /blocker
                </code>{" "}
                slash command automatically. Paste that URL into{" "}
                <span className="text-[#e2e8f0]">
                  General Information &rarr; Interactions Endpoint URL
                </span>{" "}
                to complete Discord&apos;s Ed25519 PING handshake.
              </p>
            </div>
          </div>
        </section>

        <section aria-labelledby="discord-perm-heading">
          <h3 id="discord-perm-heading" className="sr-only">
            Requested permissions
          </h3>
          <div aria-hidden="true">
            <SectionLabel>Requested permissions</SectionLabel>
          </div>
          <ul className="mt-3 flex flex-col gap-2">
            {PERMISSIONS.map((permission) => (
              <li
                key={permission}
                className="flex items-start gap-2.5 text-[0.75rem] leading-[1.125rem] text-[#a3acc2]"
              >
                <Check
                  className="mt-[3px] size-3.5 shrink-0 text-[#00e599]"
                  aria-hidden="true"
                />
                <span>{permission}.</span>
              </li>
            ))}
          </ul>
        </section>
      </form>
    </ModalShell>
  );
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-[#1f2433] px-3.5 py-3 first:border-t-0">
      <dt className="text-[0.6875rem] text-[#e2e8f0]">{label}</dt>
      <dd className="m-0">{children}</dd>
    </div>
  );
}

function ConnectedStep({
  connection,
  onDone,
  onClose,
}: {
  connection: DiscordConnection | null;
  onDone: () => void;
  onClose: () => void;
}) {
  const titleId = useId();

  return (
    <ModalShell
      size="md"
      icon={ICON}
      titleId={titleId}
      title="Discord Connected"
      subtitle="Your Discord Guild is connected to M.A.N.T.A."
      onClose={onClose}
      footer={
        <div className="flex items-center justify-between gap-3">
          <p className="flex items-center gap-1.5 font-mono text-[0.6875rem] text-[#7c839b]">
            <ShieldCheck
              className="size-3 shrink-0 text-[#00e599]"
              aria-hidden="true"
            />
            Ed25519 signature verification ready
          </p>
          <PrimaryButton onClick={onDone} data-testid="discord-connect-done">
            <Check className="size-3.5" aria-hidden="true" />
            Done
          </PrimaryButton>
        </div>
      }
    >
      <div className="flex flex-col items-center px-4 pb-5 pt-7">
        <div
          aria-hidden="true"
          className="mb-4 flex size-[40px] items-center justify-center rounded-[10px] border border-[#00e599]/30 bg-[#00e599]/10"
        >
          <CheckCircle2 className="size-5 text-[#00e599]" />
        </div>
        <h2 className="text-[1rem] font-semibold leading-[1.5rem] text-[#e2e8f0]">
          Discord Connected Successfully
        </h2>
        <p className="mt-0.5 max-w-[340px] text-center text-[0.6875rem] leading-[1rem] text-[#7c839b]">
          Guild alerts are ready. Paste the Interactions Endpoint URL below into
          your Discord Developer Portal to activate{" "}
          <code className="font-mono text-[#e2e8f0]">/blocker</code>.
        </p>

        <dl className="mt-5 w-full overflow-hidden rounded-[8px] border border-[#1f2433] bg-[#0f131d]">
          <Row label="Connection">
            <Badge tone="green" dot>
              Connected
            </Badge>
          </Row>
          {connection?.external_account_id && (
            <Row label="Guild ID">
              <span className="font-mono text-[0.6875rem] text-[#e2e8f0]">
                {connection.external_account_id}
              </span>
            </Row>
          )}
          <Row label="/blocker slash command">
            <Badge tone="green" dot>
              Registered
            </Badge>
          </Row>
          <Row label="Ed25519 HTTP verification">
            <Badge tone="green" dot>
              Ready
            </Badge>
          </Row>
        </dl>

        <div className="mt-4 w-full">
          <ConnectedWebhookCredentials
            webhookUrl={connection?.webhook_url}
            webhookSecret={connection?.webhook_secret}
            webhookSecretMasked={connection?.webhook_secret_masked}
            urlLabel="Interactions Endpoint URL"
            urlDescription="Paste this URL into Discord Developer Portal -> Your App -> General Information -> Interactions Endpoint URL."
            secretLabel="Application Public Key (Ed25519)"
            secretDescription="Used by M.A.N.T.A. to verify Discord X-Signature-Ed25519 headers on inbound /blocker HTTP Interactions."
            verifiedBadge="Ed25519 Ready"
          />
        </div>
      </div>
    </ModalShell>
  );
}

export function DiscordConnectDialog({
  open,
  onClose,
  onConnected,
}: DiscordConnectDialogProps) {
  const [step, setStep] = useState<Step>("intro");
  const [progress, setProgress] = useState(0);
  const [botToken, setBotToken] = useState("");
  const [guildId, setGuildId] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [connection, setConnection] = useState<DiscordConnection | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (open) {
      setStep("intro");
      setProgress(0);
      setBotToken("");
      setGuildId("");
      setPublicKey("");
      setErrorDetail(null);
      setConnection(null);
    }
    return () => abortRef.current?.abort();
  }, [open]);

  useEffect(() => {
    if (step !== "connecting") return;
    const id = window.setInterval(() => {
      setProgress((p) => (p < 90 ? p + (90 - p) * 0.18 : p));
    }, 350);
    return () => window.clearInterval(id);
  }, [step]);

  const start = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setProgress(10);
    setErrorDetail(null);
    setStep("connecting");

    try {
      const trimmedPubKey = publicKey.trim();
      const result = await connectDiscordApi(
        {
          bot_token: stripBotPrefix(botToken),
          guild_id: guildId.trim(),
          ...(trimmedPubKey ? { public_key: trimmedPubKey } : {}),
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;

      // Drop sensitive token input from browser state immediately
      setBotToken("");
      setGuildId("");
      setPublicKey("");
      setConnection(result);
      setProgress(100);
      setStep("connected");
    } catch (err) {
      if (controller.signal.aborted) return;
      if (isApiHttpError(err)) {
        setErrorDetail(err.detail || err.message);
      } else if (err instanceof Error && err.message.trim().length > 0) {
        setErrorDetail(err.message);
      } else {
        setErrorDetail("Unable to validate Discord credentials.");
      }
      setStep("failed");
    }
  }, [botToken, guildId, publicKey]);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    setStep("intro");
    setProgress(0);
  }, []);

  const close = useCallback(() => {
    abortRef.current?.abort();
    onClose();
  }, [onClose]);

  if (!open) return null;

  switch (step) {
    case "intro":
      return (
        <IntroStep
          botToken={botToken}
          guildId={guildId}
          publicKey={publicKey}
          onBotTokenChange={setBotToken}
          onGuildIdChange={setGuildId}
          onPublicKeyChange={setPublicKey}
          onClose={close}
          onConnect={start}
        />
      );
    case "connecting":
      return (
        <ConnectingStep
          icon={ICON}
          providerName="Discord"
          description="Validating Bot Token, Guild membership, and registering /blocker command."
          progress={progress}
          onCancel={cancel}
        />
      );
    case "connected":
      return (
        <ConnectedStep
          connection={connection}
          onClose={close}
          onDone={() => {
            if (connection) {
              onConnected?.(connection);
            }
            close();
          }}
        />
      );
    case "failed":
      return (
        <FailedStep
          icon={ICON}
          providerName="Discord"
          errorDetail={errorDetail}
          onClose={close}
          onRetry={() => {
            setStep("intro");
            setProgress(0);
          }}
        />
      );
  }
}
