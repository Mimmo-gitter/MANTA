import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { User } from "oidc-client-ts";

import { getUserManager, resetUserManagerForTesting } from "@/lib/auth";
import {
  createSlackMapping,
  deleteSlackMapping,
  findGithubLoginConflict,
  findSlackUserConflict,
  formatSlackUserInitials,
  getProjectSlackChannel,
  getSlackChannels,
  getSlackMappings,
  getSlackUsers,
  normalizeGithubLogin,
  normalizeSlackId,
  sendProjectSlackTestAlert,
  setProjectSlackChannel,
  updateSlackMapping,
  validateGithubLogin,
  validateSlackChannelId,
  validateSlackUserId,
} from "@/lib/slack-mappings-api";
import type { GithubSlackMappingItem } from "@/types/slack-mappings";

const SAMPLE_MAPPINGS: GithubSlackMappingItem[] = [
  {
    id: "map-1",
    github_login: "o-kovalenko",
    slack_user_id: "U04K892QA",
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-11-20T10:00:00Z",
  },
  {
    id: "map-2",
    github_login: "d-moroz",
    slack_user_id: "U04M318LP",
    created_at: "2026-11-21T10:00:00Z",
    updated_at: "2026-11-21T10:00:00Z",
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
    "https://manta.example.com/projects/core-payment-gateway/settings?tab=slack-alerts",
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

describe("slack-mappings-api helpers & validators", () => {
  it("normalizes GitHub logins and Slack IDs consistently", () => {
    assert.equal(normalizeGithubLogin("  @@O_Kovalenko  "), "o_kovalenko");
    assert.equal(normalizeSlackId("  c07pay91k2 "), "C07PAY91K2");
    assert.equal(normalizeSlackId(" u04k892qa "), "U04K892QA");
  });

  it("validates GitHub handles, Slack user IDs, and Slack channel IDs", () => {
    assert.equal(validateGithubLogin("@o_kovalenko"), "Enter a valid GitHub handle (letters, digits, hyphens, up to 39 chars).");
    assert.equal(validateGithubLogin("@pavlo-zhuk"), null);
    assert.equal(validateGithubLogin(""), "GitHub username is required.");

    assert.equal(validateSlackUserId(""), "Slack member selection or User ID is required.");
    assert.equal(
      validateSlackUserId("C07PAY91K2"),
      "Slack User ID must start with U or W followed by 8+ alphanumeric characters.",
    );
    assert.equal(validateSlackUserId("u04k892qa"), null);
    assert.equal(validateSlackUserId("W0123ABCD"), null);

    assert.equal(validateSlackChannelId(""), "Slack Channel ID is required.");
    assert.equal(
      validateSlackChannelId("U04K892QA"),
      "Slack Channel ID must start with C or G followed by 8+ alphanumeric characters.",
    );
    assert.equal(validateSlackChannelId("c07pay91k2"), null);
    assert.equal(validateSlackChannelId("g01private1"), null);
  });

  it("detects duplicate GitHub logins and duplicate Slack users with optional exclude id", () => {
    const ghConflict = findGithubLoginConflict(SAMPLE_MAPPINGS, "@O-KOVALENKO");
    assert.equal(ghConflict?.id, "map-1");
    assert.equal(
      findGithubLoginConflict(SAMPLE_MAPPINGS, "@O-KOVALENKO", "map-1"),
      undefined,
    );

    const slackConflict = findSlackUserConflict(SAMPLE_MAPPINGS, "u04m318lp");
    assert.equal(slackConflict?.github_login, "d-moroz");
    assert.equal(
      findSlackUserConflict(SAMPLE_MAPPINGS, "u04m318lp", "map-2"),
      undefined,
    );
  });

  it("formats 2-letter avatar initials cleanly", () => {
    assert.equal(formatSlackUserInitials("Olena Kovalenko"), "OK");
    assert.equal(formatSlackUserInitials("@d_moroz"), "DM");
    assert.equal(formatSlackUserInitials("Ihor"), "IH");
    assert.equal(formatSlackUserInitials("   "), "SL");
  });
});

describe("slack-mappings-api HTTP client", () => {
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

  it("calls all 9 Slack endpoints with expected methods, paths, and normalized payloads", async () => {
    const calls: Array<{ url: string; method: string; body: string | null; auth: string | null }> =
      [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
        auth: headers.get("Authorization"),
      });

      const urlStr = String(input);
      if (urlStr.endsWith("/api/v1/slack/mappings") && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify(SAMPLE_MAPPINGS), { status: 200 });
      }
      if (urlStr.endsWith("/api/v1/slack/mappings") && init?.method === "POST") {
        return new Response(JSON.stringify(SAMPLE_MAPPINGS[0]), { status: 201 });
      }
      if (urlStr.includes("/api/v1/slack/mappings/map-1") && init?.method === "PUT") {
        return new Response(JSON.stringify(SAMPLE_MAPPINGS[0]), { status: 200 });
      }
      if (urlStr.includes("/api/v1/slack/mappings/map-1") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (urlStr.includes("/api/v1/slack/projects/proj-1/channel") && (init?.method ?? "GET") === "GET") {
        return new Response(
          JSON.stringify({ project_id: "proj-1", slack_channel_id: "C07PAY91K2" }),
          { status: 200 },
        );
      }
      if (urlStr.includes("/api/v1/slack/projects/proj-1/channel") && init?.method === "PUT") {
        return new Response(
          JSON.stringify({ project_id: "proj-1", slack_channel_id: null }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith("/api/v1/slack/channels")) {
        return new Response(
          JSON.stringify({ connected: true, channels: [], scope_warning: null }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith("/api/v1/slack/users")) {
        return new Response(
          JSON.stringify({ connected: true, users: [], scope_warning: null }),
          { status: 200 },
        );
      }
      if (urlStr.includes("/api/v1/slack/projects/proj-1/test-alert")) {
        return new Response(
          JSON.stringify({
            ok: true,
            project_id: "proj-1",
            slack_channel_id: "C07PAY91K2",
            message_ts: "1733300000.000100",
            latency_ms: 145,
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const list = await getSlackMappings();
    assert.equal(list.length, 2);

    await createSlackMapping({ github_login: "@Pavlo-Zhuk", slack_user_id: "u09abcdef" });
    await updateSlackMapping("map-1", { github_login: "pavlo-zhuk", slack_user_id: "w09abcdef" });
    await deleteSlackMapping("map-1");

    const ch = await getProjectSlackChannel("proj-1");
    assert.equal(ch.slack_channel_id, "C07PAY91K2");

    const cleared = await setProjectSlackChannel("proj-1", null);
    assert.equal(cleared.slack_channel_id, null);

    const channels = await getSlackChannels();
    assert.equal(channels.connected, true);

    const users = await getSlackUsers();
    assert.equal(users.connected, true);

    const alert = await sendProjectSlackTestAlert("proj-1", "c07pay91k2");
    assert.equal(alert.ok, true);
    assert.equal(alert.latency_ms, 145);

    assert.equal(calls.length, 9);
    for (const call of calls) {
      assert.equal(call.auth, "Bearer test-access-token");
    }

    assert.deepEqual(JSON.parse(calls[1].body ?? "{}"), {
      github_login: "pavlo-zhuk",
      slack_user_id: "U09ABCDEF",
    });
    assert.deepEqual(JSON.parse(calls[2].body ?? "{}"), {
      github_login: "pavlo-zhuk",
      slack_user_id: "W09ABCDEF",
    });
    assert.deepEqual(JSON.parse(calls[5].body ?? "{}"), {
      slack_channel_id: null,
    });
    assert.deepEqual(JSON.parse(calls[8].body ?? "{}"), {
      slack_channel_id: "C07PAY91K2",
    });
  });
});
