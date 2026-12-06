# Elsisy Kick Attendance

Discord button-based attendance controlled by a Kick livestream, using **Supabase PostgreSQL** for persistent storage.

## Railway deployment

The bot is hosted on Railway, but the database remains in **Supabase**. Do not create a Railway PostgreSQL service.

In Railway → bot service → Variables, configure:

| Variable | Required | Description |
| --- | --- | --- |
| `TOKEN` | Yes | Discord bot token. |
| `SHIFT_CHANNEL_ID` | Yes | Discord text channel ID for the attendance panel. |
| `KICK_USERNAME` | Yes | Kick channel username, without the URL. |
| `KICK_CLIENT_ID` | Yes | Kick application client ID. |
| `KICK_CLIENT_SECRET` | Yes | Kick application client secret. |
| `SUPABASE_DB_URL` | Yes | PostgreSQL connection string copied from the Supabase project. |
| `KICK_API_POLL_MS` | No | Kick live-status polling interval in milliseconds; defaults to 5000 (5 seconds). |
| `MODERATION_LOG_CHANNEL_ID` | Yes for moderation logs | Discord text channel ID where Ban/Timeout embeds are sent. |
| `KICK_MODERATOR_USERNAMES` | Yes for Kick registration | Comma-separated allowlist of Kick moderator usernames, e.g. `mod_one,mod_two`. Registration checks this list because the official public API does not expose a documented endpoint to list every channel moderator. |
| `KICK_WEBHOOK_PATH` | No | Webhook route; defaults to `/kick/webhook`.
| `SUPABASE_CA_CERT` | No | Supabase database CA certificate in PEM format, only if required by the selected endpoint. |
| `SUPABASE_CA_CERT_BASE64` | No | Base64 form of the optional CA certificate. Use either CA variable, not both. |

### Supabase connection

1. Open your Supabase project and go to **Connect**.
2. Select the **Session pooler** connection method and copy its PostgreSQL URI.
3. Add that URI to Railway as `SUPABASE_DB_URL`. Make sure the username, password, host, port, and database are copied exactly.
4. If the direct database connection times out from Railway, use the Session Pooler URI.
5. Keep TLS certificate verification enabled. Only add the database CA certificate variables if the selected Supabase endpoint requires a CA that Node.js does not already trust.

Do not add `DATABASE_URL` and do not create a Railway PostgreSQL database. The bot creates its required tables in Supabase automatically after a successful connection.

## Behavior

- The attendance panel contains IN, OUT, and BREAK lists.
- Clock In, Clock Out, and Break / Resume buttons are enabled only while the configured Kick channel is live.
- Kick status is checked every 5 seconds by default. The bot resolves the channel ID once and polls Kick's dedicated `/public/v1/users/livestreams` endpoint for live status instead of repeatedly relying on the channel-details endpoint. Kick API propagation can still introduce some delay.
- When the Kick stream starts, the bot mentions role `<@&1529144154045808843>` in the **same message** as the refreshed attendance embed. The bot needs permission to mention that role, and the role must be mentionable or the bot must have permission to mention all roles.
- `/leaderboard` shows cumulative staff work time and rankings with Previous / Next pagination. It refreshes automatically every 10 seconds when displayed values change.
- `/total action` posts a persistent moderation summary with total Bans and Timeouts plus per-moderator counts. The same message refreshes every 60 seconds.
- `/register` posts a Kick moderator registration panel. A moderator uses the **تسجيل كيك** button and enters their Kick username; the bot validates it against `KICK_MODERATOR_USERNAMES` and links it to their Discord account. Linked moderators appear as Discord mentions in `/total action`.
- `/modstats` accepts a Discord member and reads their Kick moderation statistics after their Kick account is linked. `/time`, `/addtime`, and `/removetime` display the Discord member as a mention.
- Break time is excluded from work totals. Pressing Clock In while on Break resumes the current shift.
- The bot stores panel and attendance state in the Supabase `public.kv` table.
- Kick moderation logging subscribes to `chat.message.sent` and `moderation.banned`. Ban and timeout actions are sent as embeds to `MODERATION_LOG_CHANNEL_ID`; timeout duration is calculated from Kick’s `created_at` and `expires_at` fields.
- The webhook endpoint verifies Kick signatures using Kick’s published public key. In the Kick Developer app, enable Webhooks and set the public URL to `https://YOUR-RAILWAY-DOMAIN/kick/webhook` (or the path configured by `KICK_WEBHOOK_PATH`). The app must be allowed to subscribe to events (`events:subscribe`).
- The Member Log shows the last five chat messages received by the webhook for that user. It starts collecting after the webhook is enabled and subscribed; messages from before setup are not available through this event feed.
- Old slash commands and the legacy leaderboard are removed during startup.
- If Discord cannot create or edit the attendance panel temporarily, the bot retries on the next Kick polling cycle.

## Local setup

1. Install Node.js 20 or later.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and fill in the variables.
4. Run `npm start`.
