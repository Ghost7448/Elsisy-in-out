# Elsisy Kick Attendance

Discord button-based attendance controlled by a Kick livestream, with Supabase PostgreSQL storage.

## Railway environment variables

Set these in Railway → your bot service → Variables:

| Variable | Required | Description |
| --- | --- | --- |
| `TOKEN` | Yes | Discord bot token. |
| `SHIFT_CHANNEL_ID` | Yes | Discord text channel ID where the attendance panel should appear. |
| `KICK_USERNAME` | Yes | Kick channel username, without the URL. |
| `KICK_CLIENT_ID` | Yes | Kick application client ID. |
| `KICK_CLIENT_SECRET` | Yes | Kick application client secret. |
| `SUPABASE_DB_URL` | Yes | PostgreSQL connection string from Supabase Connect. Prefer Session Pooler for hosted environments. |
| `SUPABASE_CA_CERT` | Yes | Full PEM certificate downloaded from Supabase Database → Settings → SSL Configuration. |
| `KICK_API_POLL_MS` | No | Kick live-status polling interval in milliseconds; defaults to 30000 and is clamped to at least 15000. |

### Configure Supabase TLS

1. In Supabase, open **Database → Settings → SSL Configuration**.
2. Download the database root CA certificate.
3. In Railway Variables, add `SUPABASE_CA_CERT` and paste the complete PEM contents, including the `BEGIN CERTIFICATE` and `END CERTIFICATE` lines.
4. Keep `SUPABASE_DB_URL` as the PostgreSQL URL copied from Supabase Connect. The application removes URL SSL query overrides and configures TLS using the supplied CA certificate with certificate verification enabled.
5. Redeploy the Railway service.

If multiline variables are inconvenient, you may instead set `SUPABASE_CA_CERT_BASE64` to the Base64-encoded contents of the certificate. Do not share the database URL, password, certificate environment values, or bot secrets publicly.

## Behavior

- The attendance panel contains IN, OUT, and BREAK lists.
- Clock In, Clock Out, and Break / Resume buttons are enabled only while the configured Kick channel is live.
- When the Kick stream goes offline, active IN and BREAK sessions are closed.
- The bot stores panel and attendance state in the Supabase `public.kv` table.
- Old slash commands and the legacy leaderboard are removed during startup.
- If Discord cannot create or edit the attendance panel temporarily, the bot retries on the next Kick polling cycle.

## Local setup

1. Install Node.js 20 or later.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and fill in the variables.
4. Run `npm start`.
