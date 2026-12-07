# Discord Developer Portal & Interactions Endpoint Setup (`TASK-424-1` / `TASK-424-2`)

This guide explains how Tenant Administrators connect a Discord Guild to M.A.N.T.A. and enable Ed25519-verified `/blocker` HTTP Interactions.

## 1. Create a Discord Application & Bot

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create (or select) your application.
2. Under **General Information**, copy the **Public Key** (64-character hex Ed25519 key; M.A.N.T.A. also resolves `verify_key` automatically during `/connect`).
3. Under **Bot**:
   - Generate and copy the **Bot Token**.
   - Enable **Server Members Intent** if you want `GET /api/v1/discord/members` to list guild members for GitHub-to-Discord user mapping.
4. Under **OAuth2 -> URL Generator**:
   - Select scopes: `bot` and `applications.commands`.
   - Select Bot Permissions: `View Channels`, `Send Messages`, `Read Message History`.
   - Open the generated URL to invite the bot into your target Guild (Server) and copy your **Guild ID** (enable *Developer Mode* in Discord settings to right-click -> *Copy Server ID*).

## 2. Connect Discord in M.A.N.T.A.

Call `POST /api/v1/integrations/discord/connect` as `TENANT_ADMIN`:

```json
{
  "bot_token": "<DISCORD_BOT_TOKEN>",
  "guild_id": "<17_TO_20_DIGIT_GUILD_SNOWFLAKE>"
}
```

M.A.N.T.A. automatically:
1. Validates the Bot Token (`GET /api/v10/users/@me`) and Guild access (`GET /api/v10/guilds/{guild_id}`).
2. Resolves `application_id` and Ed25519 `verify_key` (`GET /api/v10/oauth2/applications/@me`).
3. Registers the `/blocker` Guild Slash Command (`PUT /api/v10/applications/{application_id}/guilds/{guild_id}/commands`).
4. Encrypts credentials and the Ed25519 Public Key in the AES-256-GCM vault and returns a unique `webhook_url`:
   ```
   https://<your-api-domain>/api/v1/webhooks/integrations/<integration_id>
   ```

## 3. Configure Interactions Endpoint URL in Discord Developer Portal

1. Return to **Discord Developer Portal -> Your Application -> General Information**.
2. Paste the returned `webhook_url` into **Interactions Endpoint URL**.
3. Click **Save Changes**. Discord immediately sends:
   - An invalid-signature probe (M.A.N.T.A. rejects fail-closed with `HTTP 401`).
   - A signed Ed25519 `PING` (`{"type": 1}`) request (M.A.N.T.A. verifies `X-Signature-Ed25519` + `X-Signature-Timestamp` within a 5-minute replay window and returns `HTTP 200 {"type": 1}`).
4. Bind a Discord channel to a project via `PUT /api/v1/discord/projects/{project_id}/channel` and map GitHub handles via `POST /api/v1/discord/mappings`.
5. Running `/blocker` in Discord stages the interaction durably in `webhook_events`, replies immediately with an ephemeral `HTTP 200` acknowledgement (`"Blocker recorded in M.A.N.T.A."`), and ingests the event into `communication_events` under tenant RLS.
