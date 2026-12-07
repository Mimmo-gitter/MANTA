import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { User } from "oidc-client-ts";

import { getUserManager, resetUserManagerForTesting } from "@/lib/auth";
import { connectDiscord } from "@/lib/integrations-api";
import {
  createDiscordMapping,
  deleteDiscordMapping,
  findDiscordGithubLoginConflict,
  findDiscordUserConflict,
  formatDiscordMemberInitials,
  getDiscordChannels,
  getDiscordMappings,
  getDiscordMembers,
  getProjectDiscordChannel,
  normalizeDiscordSnowflake,
  normalizeGithubLogin,
  sendProjectDiscordTestAlert,
  setProjectDiscordChannel,
  updateDiscordMapping,
  validateDiscordChannelId,
  validateDiscordGuildId,
  validateDiscordPublicKey,
  validateDiscordUserId,
  validateGithubLogin,
} from "@/lib/discord-mappings-api";
import type { GithubDiscordMappingItem } from "@/types/discord-mappings";

const SAMPLE_MAPPINGS: GithubDiscordMappingItem[] = [
  {
    id: "dmap-1",
    github_login: "o-kovalenko",
    discord_user_id: "200000000000000002",
    created_at: "2026-12-06T10:00:00Z",
    updated_at: "2026-12-06T10:00:00Z",
  },
  {
    id: "dmap-2",
    github_login: "d-moroz",
    discord_user_id: "200000000000000099",
    created_at: "2026-12-06T10:00:00Z",
    updated_at: "2026-12-06T10:00:00Z",
  },
];

const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function installAuthenticatedBrowser(): void {
  const parsed = new URL(
    "https://manta.example.com/projects/core-payment-gateway/settings?tab=chat-alerts&provider=discord",
  );
  const mockWindow = {
    location: {
      href: parsed.toString(),
      origin: parsed.origin,
      hostname: parsed.hostname,
      protocol: parsed.protocol,
    },
    localStorage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    dispatchEvent: () => true,
    __MANTA_RUNTIME_CONFIG__: Object.freeze({
      apiUrl: "https://api.manta.example.com",
      keycloakUrl: "https://auth.manta.example.com",
      keycloakRealm: "manta",
      keycloakClientId: "manta-portal",
    }),
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: mockWindow,
  });

  const manager = getUserManager();
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const user = new User({
    access_token: "test-access-token",
    token_type: "Bearer",
    expires_at: futureExp,
    profile: {
      sub: "admin-1",
      iss: "https://auth.manta.example.com/realms/manta",
      aud: "manta-portal",
      exp: futureExp,
      iat: futureExp - 3600,
    },
  });
  manager.getUser = async () => user;
}

describe("discord-mappings-api helpers & validators", () => {
  it("normalizes GitHub handles and Discord Snowflake IDs", () => {
    assert.equal(normalizeGithubLogin("  @O-Kovalenko "), "o-kovalenko");
    assert.equal(
      normalizeDiscordSnowflake("  123456789012345678  "),
      "123456789012345678",
    );
  });

  it("validates Snowflake IDs for Guilds, Channels, Users, and optional Ed25519 Public Key", () => {
    assert.equal(validateGithubLogin(""), "GitHub username is required.");
    assert.equal(validateGithubLogin("alex-dev"), null);

    assert.equal(
      validateDiscordUserId("12345"),
      "Discord User ID must be a 17-20 digit Snowflake ID.",
    );
    assert.equal(validateDiscordUserId("200000000000000002"), null);

    assert.equal(
      validateDiscordChannelId("invalid-channel"),
      "Discord Channel ID must be a 17-20 digit Snowflake ID.",
    );
    assert.equal(validateDiscordChannelId("100000000000000003"), null);

    assert.equal(
      validateDiscordGuildId("987654321"),
      "Discord Guild ID must be a 17-20 digit Snowflake ID.",
    );
    assert.equal(validateDiscordGuildId("12345678901234567890"), null);

    assert.equal(validateDiscordPublicKey(""), null);
    assert.equal(
      validateDiscordPublicKey("not-hex"),
      "Discord Application Public Key must be a 64-character hex Ed25519 key.",
    );
    assert.equal(validateDiscordPublicKey("a".repeat(64)), null);
  });

  it("detects duplicate GitHub logins and Discord user IDs respecting excludeMappingId", () => {
    const ghConflict = findDiscordGithubLoginConflict(SAMPLE_MAPPINGS, "@O-KOVALENKO");
    assert.equal(ghConflict?.id, "dmap-1");
    assert.equal(
      findDiscordGithubLoginConflict(SAMPLE_MAPPINGS, "@O-KOVALENKO", "dmap-1"),
      undefined,
    );

    const dcConflict = findDiscordUserConflict(SAMPLE_MAPPINGS, " 200000000000000099 ");
    assert.equal(dcConflict?.github_login, "d-moroz");
    assert.equal(
      findDiscordUserConflict(SAMPLE_MAPPINGS, "200000000000000099", "dmap-2"),
      undefined,
    );
  });

  it("formats 2-letter Discord member avatar initials cleanly", () => {
    assert.equal(formatDiscordMemberInitials("Olena Kovalenko"), "OK");
    assert.equal(formatDiscordMemberInitials("@alex_dev"), "AD");
    assert.equal(formatDiscordMemberInitials("Manta"), "MA");
    assert.equal(formatDiscordMemberInitials("   "), "DC");
  });
});

describe("discord-mappings-api & connectDiscord HTTP client", () => {
  beforeEach(() => {
    resetUserManagerForTesting();
    installAuthenticatedBrowser();
  });

  afterEach(() => {
    resetUserManagerForTesting();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
    globalThis.fetch = originalFetch;
  });

  it("calls all 9 Discord endpoints and POST /integrations/discord/connect with Bearer auth", async () => {
    const calls: Array<{
      url: string;
      method: string;
      body: string | null;
      auth: string | null;
    }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
        auth: headers.get("Authorization"),
      });

      const urlStr = String(input);
      if (urlStr.endsWith("/api/v1/integrations/discord/connect") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "int-dc-1",
            provider: "discord",
            external_account_id: "123456789012345678",
            webhook_url: "https://api.manta.example.com/api/v1/webhooks/integrations/int-dc-1",
            webhook_secret: "a".repeat(64),
            is_active: true,
            created_at: "2026-12-07T10:00:00Z",
          }),
          { status: 201 },
        );
      }
      if (urlStr.endsWith("/api/v1/discord/mappings") && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify(SAMPLE_MAPPINGS), { status: 200 });
      }
      if (urlStr.endsWith("/api/v1/discord/mappings") && init?.method === "POST") {
        return new Response(JSON.stringify(SAMPLE_MAPPINGS[0]), { status: 201 });
      }
      if (urlStr.includes("/api/v1/discord/mappings/dmap-1") && init?.method === "PUT") {
        return new Response(JSON.stringify(SAMPLE_MAPPINGS[0]), { status: 200 });
      }
      if (urlStr.includes("/api/v1/discord/mappings/dmap-1") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (urlStr.includes("/api/v1/discord/projects/proj-1/channel") && (init?.method ?? "GET") === "GET") {
        return new Response(
          JSON.stringify({ project_id: "proj-1", discord_channel_id: "100000000000000003" }),
          { status: 200 },
        );
      }
      if (urlStr.includes("/api/v1/discord/projects/proj-1/channel") && init?.method === "PUT") {
        return new Response(
          JSON.stringify({ project_id: "proj-1", discord_channel_id: null }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith("/api/v1/discord/channels")) {
        return new Response(
          JSON.stringify({ connected: true, channels: [], permission_warning: null }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith("/api/v1/discord/members")) {
        return new Response(
          JSON.stringify({ connected: true, members: [], permission_warning: null }),
          { status: 200 },
        );
      }
      if (urlStr.includes("/api/v1/discord/projects/proj-1/test-alert") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            project_id: "proj-1",
            discord_channel_id: "100000000000000003",
            message_id: "1314555666777888999",
            latency_ms: 48,
          }),
          { status: 200 },
        );
      }

      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const connected = await connectDiscord({
      bot_token: "discord-bot-secret",
      guild_id: "123456789012345678",
    });
    assert.equal(connected.provider, "discord");

    const mappings = await getDiscordMappings();
    assert.equal(mappings.length, 2);

    await createDiscordMapping({
      github_login: "  @O-Kovalenko ",
      discord_user_id: " 200000000000000002 ",
    });
    await updateDiscordMapping("dmap-1", {
      github_login: "o-kovalenko",
      discord_user_id: "200000000000000002",
    });
    await deleteDiscordMapping("dmap-1");

    const projChannel = await getProjectDiscordChannel("proj-1");
    assert.equal(projChannel.discord_channel_id, "100000000000000003");

    const unlinked = await setProjectDiscordChannel("proj-1", null);
    assert.equal(unlinked.discord_channel_id, null);

    await getDiscordChannels();
    await getDiscordMembers();

    const alertRes = await sendProjectDiscordTestAlert("proj-1", " 100000000000000003 ");
    assert.equal(alertRes.ok, true);
    assert.equal(alertRes.message_id, "1314555666777888999");

    assert.equal(calls.length, 10);
    assert.equal(
      calls.every((call) => call.auth === "Bearer test-access-token"),
      true,
    );
    assert.deepEqual(JSON.parse(calls[2].body ?? "{}"), {
      github_login: "o-kovalenko",
      discord_user_id: "200000000000000002",
    });
    assert.deepEqual(JSON.parse(calls[6].body ?? "{}"), {
      discord_channel_id: null,
    });
    assert.deepEqual(JSON.parse(calls[9].body ?? "{}"), {
      discord_channel_id: "100000000000000003",
    });
  });
});
