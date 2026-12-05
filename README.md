# Elsisy Kick Attendance

Discord button-based attendance controlled by a Kick livestream, with PostgreSQL storage.

## Railway setup

Create a **PostgreSQL** database service in the same Railway project as the bot.

In the bot service → Variables, add/reference:

| Variable | Required | Description |
| --- | --- | --- |
| `TOKEN` | Yes | Discord bot token. |
| `SHIFT_CHANNEL_ID` | Yes | Discord text channel ID where the attendance panel should appear. |
| `KICK_USERNAME` | Yes | Kick channel username, without the URL. |
| `KICK_CLIENT_ID` | Yes | Kick application client ID. |
| `KICK_CLIENT_SECRET` | Yes | Kick application client secret. |
| `DATABASE_URL` | Yes | Reference the PostgreSQL service variable, e.g. `${{Postgres.DATABASE_URL}}`. Select the actual PostgreSQL service name if it differs. |
| `KICK_API_POLL_MS` | No | Kick live-status polling interval in milliseconds; defaults to 30000 and is clamped to at least 15000. |

Use Railway's **private** PostgreSQL connection reference. The bot uses the private network and does not need a downloaded CA certificate.

After adding the variables, redeploy the bot service. The app creates its required tables automatically on first successful connection.

## Behavior

- The attendance panel contains IN, OUT, and BREAK lists.
- Clock In, Clock Out, and Break / Resume buttons are enabled only while the configured Kick channel is live.
- When the Kick stream goes offline, active IN and BREAK sessions are closed.
- The bot stores panel and attendance state in the PostgreSQL `public.kv` table.
- Old slash commands and the legacy leaderboard are removed during startup.
- If Discord cannot create or edit the attendance panel temporarily, the bot retries on the next Kick polling cycle.

## Local setup

1. Install Node.js 20 or later.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and fill in the variables.
4. Run `npm start`.
