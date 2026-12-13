require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  Events,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  MessageFlags,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} = require("discord.js");

const db = require("./database");
const http = require("node:http");
const crypto = require("node:crypto");
const util = require("node:util");

// ================= CONFIG =================

const DISCORD_TOKEN = process.env.TOKEN || process.env.DISCORD_TOKEN;
const SHIFT_CHANNEL_ID =
  process.env.SHIFT_CHANNEL_ID || "1503153290928717990";
const LEADERBOARD_CHANNEL_ID = "1578875696380379136";
const LIVE_ANNOUNCE_ROLE_ID = "1529144154045808843";
const LIVE_ANNOUNCE_ROLE_ID_2 = "1552071475643687073";

const KICK_USERNAME = (
  process.env.KICK_USERNAME ||
  process.env.KICK_CHANNEL ||
  ""
).trim().replace(/^@/, "").replace(/^https?:\/\/(www\.)?kick\.com\//i, "").replace(/\/$/, "");

const KICK_CLIENT_ID = process.env.KICK_CLIENT_ID;
const KICK_CLIENT_SECRET = process.env.KICK_CLIENT_SECRET;
// Clean Railway env values: pasted channel IDs sometimes contain spaces or quote characters.
const cleanChannelId = value => String(value || "").trim().replace(/^["']+|["']+$/g, "").trim();
const MODERATION_LOG_CHANNEL_ID = cleanChannelId(process.env.MODERATION_LOG_CHANNEL_ID);
// Separate destinations for each moderation action; legacy channel remains a fallback.
const BAN_LOG_CHANNEL_ID = cleanChannelId(process.env.BAN_LOG_CHANNEL_ID) || MODERATION_LOG_CHANNEL_ID;
const TIMEOUT_LOG_CHANNEL_ID = cleanChannelId(process.env.TIMEOUT_LOG_CHANNEL_ID) || MODERATION_LOG_CHANNEL_ID;
const STREAM_REPORT_CHANNEL_ID = cleanChannelId(process.env.STREAM_REPORT_CHANNEL_ID);
const VACATION_ROLE_ID = "1540678957580689408";
const REQUIRED_COMMAND_ROLE_ID = "1529144144096919623";
const KICK_WEBHOOK_PATH = process.env.KICK_WEBHOOK_PATH || "/kick/webhook";
// Poll frequently as a fallback; verified Kick webhooks remain the primary instant signal.
const KICK_API_POLL_MS = Math.max(
  3000,
  Number(process.env.KICK_API_POLL_MS) || 3000
);
const BREAK_DURATION_MS = 10 * 60 * 1000;
const MAX_BREAKS_PER_STREAM = 3;
const BREAK_EXPIRY_CHECK_MS = 5000;
const attendanceActionLocks = new Set();
let breakExpiryCheckRunning = false;

if (!DISCORD_TOKEN) {
  throw new Error("Missing TOKEN (or DISCORD_TOKEN) environment variable.");
}

if (!KICK_USERNAME || !KICK_CLIENT_ID || !KICK_CLIENT_SECRET) {
  throw new Error(
    "Missing Kick settings. Set KICK_USERNAME, KICK_CLIENT_ID and KICK_CLIENT_SECRET."
  );
}

// ================= CLIENT =================

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

let statusMessage = null;
let kickAccessToken = null;
let kickTokenExpiresAt = 0;
let kickLive = false;
let kickStatusKnown = false;
let kickStatusError = null;
let kickCheckPromise = null;
let kickBroadcasterUserId = null;
let currentLiveStreamData = null;
let streamFinalizationPromise = null;
// Kick status webhooks are the fastest signal. Keep them authoritative briefly
// while the public API catches up, then let polling reconcile normally.
let kickWebhookStatusOverride = null;

// ================= KICK API =================

async function getKickAccessToken() {
  if (kickAccessToken && Date.now() < kickTokenExpiresAt) {
    return kickAccessToken;
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: KICK_CLIENT_ID,
    client_secret: KICK_CLIENT_SECRET
  });

  const response = await fetch("https://id.kick.com/oauth/token", {
    signal: AbortSignal.timeout(15000),
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data.access_token) {
    throw new Error(
      "Kick OAuth failed (" + response.status + "): " +
      (data.error_description || data.message || data.error || "Unknown error")
    );
  }

  kickAccessToken = data.access_token;
  const expiresIn = Number(data.expires_in) || 3600;
  kickTokenExpiresAt = Date.now() + Math.max(60, expiresIn - 120) * 1000;

  return kickAccessToken;
}

async function kickApiRequest(url, retry = true) {
  let token;
  try {
    token = await getKickAccessToken();
  } catch (error) {
    throw new Error("Kick OAuth token request failed: " + (error.message || String(error)), { cause: error });
  }

  let response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json"
      }
    });
  } catch (error) {
    let requestPath = url;
    try { requestPath = new URL(url).pathname; } catch {}
    throw new Error("Kick API network request failed at " + requestPath + ": " + (error.message || String(error)), { cause: error });
  }

  if (response.status === 401 && retry) {
    kickAccessToken = null;
    kickTokenExpiresAt = 0;
    return kickApiRequest(url, false);
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      "Kick API failed (" + response.status + "): " +
      (data.message || data.error || "Unknown error")
    );
  }

  return data;
}

async function fetchKickLiveStatus() {
  // Resolve the broadcaster ID once, then poll Kick's dedicated live-streams endpoint.
  if (!kickBroadcasterUserId) {
    const channelUrl =
      "https://api.kick.com/public/v1/channels?slug=" +
      encodeURIComponent(KICK_USERNAME.toLowerCase());
    const channelResult = await kickApiRequest(channelUrl);
    const channel = Array.isArray(channelResult.data) ? channelResult.data[0] : null;

    if (!channel) {
      throw new Error("Kick channel not found for username: " + KICK_USERNAME);
    }

    kickBroadcasterUserId = channel.broadcaster_user_id || channel.user_id || null;
    if (!kickBroadcasterUserId) {
      throw new Error("Kick API did not return broadcaster_user_id for: " + KICK_USERNAME);
    }
  }

  const liveUrl =
    "https://api.kick.com/public/v1/users/livestreams?user_id=" +
    encodeURIComponent(String(kickBroadcasterUserId));
  const liveResult = await kickApiRequest(liveUrl);
  const liveStream = Array.isArray(liveResult.data) && liveResult.data.length ? liveResult.data[0] : null;
  currentLiveStreamData = liveStream;
  if (!kickEventsSubscribed) { try { await ensureKickEventSubscriptions(); } catch (error) { console.error("Could not subscribe to Kick moderation/chat/stream webhooks:", error.message); } }
  return Boolean(liveStream);
}

// ================= KICK WEBHOOKS / MODERATION LOGS =================
let kickWebhookPublicKey = null;
let kickWebhookPublicKeyFetchedAt = 0;
let webhookServer = null;
let kickEventsSubscribed = false;

// Serialize per-user message writes to prevent concurrent webhook requests
// from overwriting one another and losing chat history.
const recentMessageQueues = new Map();
const DEFAULT_MODERATION_BAD_WORDS = [
  // Common Egyptian Arabic insults and vulgar terms (including common spelling variants).
  "غبي", "غبيه", "حمار", "حماره", "كلب", "كلبه", "وسخ", "وسخه", "قذر", "قذره",
  "حقير", "حقيره", "تافه", "تافهه", "متخلف", "متخلفه", "اهبل", "هبله", "عبيط", "عيط",
  "عرص", "معرص", "معرصة", "شرموط", "شرموطه", "شرموطة", "شرموطه", "شراميط",
  "خول", "خولات", "قحبه", "قحبة", "قحاب", "منيوك", "منيوكه", "منيوكة", "منايك",
  "متناك", "متناكة", "متناكه", "نيك", "نيكك", "ينيك", "ناك", "ناكت", "منيك",
  "زب", "زبر", "زبي", "زبك", "طيز", "طيزي", "طيزك", "كس", "كسمك", "كسمي",
  "كسم", "كسمين", "بضان", "بضاني", "بيض", "ابن المتناكة", "ابن متناكة",
  "ابن الشرموطة", "ابن شرموطة", "ابن القحبة", "ابن الكلب", "يا عرص", "يا خول",
  "يا شرموط", "يا متناك", "يا منيوك", "يلعن", "ملعون", "يلعن شكلك", "يلعن أبوك",
  "يلعن امك", "يلعن أمك", "كس امك", "كسم امك", "كسم أمك", "كسم أبوك",
  "خرا", "خره", "خرا عليك", "وساخة", "نجس", "نجسة", "قليل الادب", "قليل الأدب"
];
const MODERATION_BAD_WORDS = [...new Set([
  ...DEFAULT_MODERATION_BAD_WORDS,
  ...(process.env.MODERATION_BAD_WORDS || "").split(",")
].map(word => word.trim()).filter(Boolean))];

function escapeRegExp(value) {
  return value.replace(/[.*+?^$()|[\]\\]/g, match => "\\" + match);
}

function formatMemberMessage(value) {
  const message = safeLogText(value, 125).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const green = "\u001b[2;32m";
  const red = "\u001b[2;31m";
  const reset = "\u001b[0m";
  if (!message) return green + "(رسالة فارغة)" + reset;

  const terms = MODERATION_BAD_WORDS.slice().sort((a, b) => b.length - a.length).map(escapeRegExp);
  // Also flag censored/filtered words such as ****, ***, or *****.
  const patterns = ["\\*{2,}", ...terms];
  const matcher = new RegExp("(?<![\\p{L}\\p{N}])(" + patterns.join("|") + ")(?![\\p{L}\\p{N}])", "giu");
  let output = "";
  let cursor = 0;
  for (const match of message.matchAll(matcher)) {
    output += green + message.slice(cursor, match.index) + red + match[0];
    cursor = match.index + match[0].length;
  }
  output += green + message.slice(cursor) + reset;
  return output;
}

async function appendRecentKickMessage(userId, entry) {
  const previous = recentMessageQueues.get(userId) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const key = "kickRecentMessages_" + userId;
    const stored = await db.get(key).catch(() => []);
    const history = Array.isArray(stored) ? stored : [];
    history.push(entry);
    await db.set(key, history.slice(-5));
  });
  recentMessageQueues.set(userId, current);
  try {
    await current;
  } finally {
    if (recentMessageQueues.get(userId) === current) recentMessageQueues.delete(userId);
  }
}


async function getKickWebhookPublicKey() {
  if (kickWebhookPublicKey && Date.now() - kickWebhookPublicKeyFetchedAt < 21600000) return kickWebhookPublicKey;
  const response = await fetch("https://api.kick.com/public/v1/public-key");
  if (!response.ok) throw new Error("Could not fetch Kick webhook public key: HTTP " + response.status);
  const raw = await response.text();
  let key = raw.trim();
  try { const parsed = JSON.parse(raw); key = parsed.public_key || parsed.data?.public_key || parsed.data || raw; if (typeof key !== "string") key = raw; } catch {}
  if (!key.includes("BEGIN PUBLIC KEY")) throw new Error("Kick public-key endpoint returned an unexpected format.");
  kickWebhookPublicKey = key;
  kickWebhookPublicKeyFetchedAt = Date.now();
  return key;
}

async function verifyKickWebhook(req, rawBody) {
  const messageId = req.headers["kick-event-message-id"];
  const timestamp = req.headers["kick-event-message-timestamp"];
  const signature = req.headers["kick-event-signature"];
  if (!messageId || !timestamp || !signature) return false;
  const key = await getKickWebhookPublicKey();
  const signed = Buffer.from(String(messageId) + "." + String(timestamp) + "." + rawBody.toString("utf8"));
  return crypto.verify("RSA-SHA256", signed, key, Buffer.from(String(signature), "base64"));
}

function safeLogText(value, max = 900) {
  return String(value ?? "غير متاح").replace(/@/g, "@\u200b").replace(/\x60{3}/g, "'''").slice(0, max) || "غير متاح";
}

function formatModerationDuration(start, end) {
  const ms = Math.max(0, new Date(end).getTime() - new Date(start).getTime());
  if (!Number.isFinite(ms) || !ms) return "غير محددة";
  const total = Math.round(ms / 60000), days = Math.floor(total / 1440), hours = Math.floor((total % 1440) / 60), minutes = total % 60;
  return [days ? days + " يوم" : "", hours ? hours + " ساعة" : "", minutes ? minutes + " دقيقة" : ""].filter(Boolean).join(" ") || "أقل من دقيقة";
}

async function sendModerationActionLog(payload, eventMessageId) {
  const moderator = payload.moderator || {}, target = payload.banned_user || {}, metadata = payload.metadata || {};
  const userId = target.user_id ? String(target.user_id) : "";
  const createdAt = metadata.created_at || new Date().toISOString();
  const expiresAt = metadata.expires_at || null;
  const isTimeout = Boolean(expiresAt);
  const logChannelId = isTimeout ? TIMEOUT_LOG_CHANNEL_ID : BAN_LOG_CHANNEL_ID;
  if (!logChannelId) {
    console.error((isTimeout ? "Timeout" : "Ban") + " log skipped: configure " + (isTimeout ? "TIMEOUT_LOG_CHANNEL_ID" : "BAN_LOG_CHANNEL_ID") + " (or MODERATION_LOG_CHANNEL_ID fallback) in Railway.");
    return;
  }
  if (!/^\d{17,20}$/.test(logChannelId)) {
    throw new Error((isTimeout ? "TIMEOUT_LOG_CHANNEL_ID" : "BAN_LOG_CHANNEL_ID") + " is not a valid Discord channel ID after trimming spaces/quotes.");
  }
  const durationMs = isTimeout ? Math.max(0, new Date(expiresAt).getTime() - new Date(createdAt).getTime()) : 0;
  const type = isTimeout ? "timeout" : "ban";
  const moderatorId = moderator.user_id || moderator.id || "";
  const countEventKey = eventMessageId ? "kickModerationCounted_" + eventMessageId : "";
  const alreadyCounted = countEventKey ? await db.get(countEventKey).catch(() => false) : false;
  if (moderatorId && !alreadyCounted) {
    const key = "moderationStats_" + String(moderatorId);
    const stats = await db.get(key).catch(() => null) || { ban: 0, timeout: 0, kick: 0 };
    stats[type] = (Number(stats[type]) || 0) + 1;
    stats.lastAction = { type, target: target.username || "Unknown", at: createdAt, reason: metadata.reason || "" };
    stats.moderatorUsername = String(moderator.username || "").replace(/^@/, "");
    const linkedDiscordId = stats.moderatorUsername
      ? await db.get("kickModeratorByUsername_" + stats.moderatorUsername.toLowerCase()).catch(() => null)
      : null;
    if (linkedDiscordId) {
      stats.discordUserId = String(linkedDiscordId);
      await db.set("kickModeratorDiscord_" + String(linkedDiscordId), String(moderatorId));
    }
    await db.set(key, stats);
    if (countEventKey) await db.set(countEventKey, true);
  }
  if (userId) {
    const activeStream = await db.get("activeStreamSession").catch(() => null);
    if (activeStream && new Date(createdAt).getTime() >= new Date(activeStream.startedAt).getTime()) {
      if (type === "ban") activeStream.banCount = (Number(activeStream.banCount) || 0) + 1;
      else activeStream.timeoutCount = (Number(activeStream.timeoutCount) || 0) + 1;
      await db.set("activeStreamSession", activeStream);
    }
    const receivedKey = "moderationReceivedStats_" + userId;
    const received = await db.get(receivedKey).catch(() => null) || { ban: 0, timeout: 0 };
    received[type] = (Number(received[type]) || 0) + 1;
    await db.set(receivedKey, received);
  }
  const history = userId ? ((await db.get("kickRecentMessages_" + userId).catch(() => [])) || []) : [];
  const memberLog = history.length
    ? "```ansi\n" + history.slice(-5).map((m, i) => ["1", "2", "3", "4", "5"][i] + ". " + formatMemberMessage(m.content)).join("\n") + "\n```"
    : "لا توجد رسائل محفوظة لهذا العضو قبل تنفيذ العقوبة.";
  const color = !isTimeout || durationMs >= 86400000 ? 0xe74c3c : 0xf1c40f;
  const title = isTimeout ? "⏱️ TIMEOUT Action" : "🔨 BAN Action";
  const embed = new EmbedBuilder().setColor(color).setTitle(title)
    .addFields(
      { name: "Mod", value: (await getRegisteredDiscordIdByKickUsername(moderator.username) ? "<@" + await getRegisteredDiscordIdByKickUsername(moderator.username) + "> — " : "") + "**" + safeLogText(moderator.username, 100) + "**", inline: true },
      { name: "User", value: (await getRegisteredDiscordIdByKickUsername(target.username) ? "<@" + await getRegisteredDiscordIdByKickUsername(target.username) + "> — " : "") + "**" + safeLogText(target.username, 100) + "**", inline: true },
      { name: "السبب", value: safeLogText(metadata.reason || "لم يتم تحديد سبب", 1000), inline: false },
      { name: "المدة", value: isTimeout ? formatModerationDuration(createdAt, expiresAt) : "دائم", inline: true },
      { name: "Member Log • آخر 5 رسائل", value: memberLog, inline: false }
    ).setFooter({ text: "Kick Moderation • " + String(eventMessageId || "").slice(0, 24) }).setTimestamp(new Date(createdAt));
  const channel = await client.channels.fetch(logChannelId);
  if (!channel || !channel.isTextBased() || !channel.send) throw new Error((isTimeout ? "TIMEOUT_LOG_CHANNEL_ID" : "BAN_LOG_CHANNEL_ID") + " is inaccessible or not a text channel.");
  await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
}

async function handleKickLivestreamStatusEvent(payload) {
  const startedAt = payload.started_at ? String(payload.started_at) : "";
  const eventIsLive = payload.is_live === true;
  const activeSession = await db.get("activeStreamSession").catch(() => null);
  const currentStartedAt = String(currentLiveStreamData?.started_at || activeSession?.streamId || "");

  // Ignore delayed events for an older stream. Kick uses the same started_at
  // value in the start and end events, making it the session identity.
  if (startedAt && currentStartedAt && startedAt !== currentStartedAt) {
    const eventTime = Date.parse(startedAt);
    const currentTime = Date.parse(currentStartedAt);
    if (Number.isFinite(eventTime) && Number.isFinite(currentTime) && eventTime < currentTime) {
      console.warn("Ignoring stale Kick stream event:", { eventIsLive, startedAt, currentStartedAt });
      return { ignored: true, reason: "stale_stream_event" };
    }
  }

  const previousLive = kickLive;
  kickWebhookStatusOverride = {
    isLive: eventIsLive,
    startedAt: startedAt || null,
    title: String(payload.title || "Kick Stream"),
    receivedAt: Date.now()
  };
  kickStatusKnown = true;
  kickStatusError = null;
  kickLive = eventIsLive;

  if (eventIsLive) {
    currentLiveStreamData = {
      started_at: startedAt || new Date().toISOString(),
      title: String(payload.title || "Kick Stream"),
      viewer_count: activeSession && String(activeSession.streamId) === startedAt
        ? activeSession.lastViewers
        : null
    };

    // Start the visible panel refresh immediately; session bookkeeping continues
    // in parallel so a slow database read cannot hold up the LIVE indicator.
    updateBoardStatusFast().catch(error => console.error("Live-start panel update failed:", error.message));
    if (!previousLive) {
      const announcement = "<@&" + LIVE_ANNOUNCE_ROLE_ID + "> | <@&" + LIVE_ANNOUNCE_ROLE_ID_2 + ">";
      updateBoard(announcement).catch(error => console.error("Live-start full panel refresh failed:", error.message));
    }
    await ensureStreamSession(currentLiveStreamData);
    console.log("Kick stream start applied immediately:", currentLiveStreamData.started_at);
    return { live: true, startedAt: currentLiveStreamData.started_at };
  }

  // An end event may belong to an older stream while a newer session is active.
  const sessionToClose = await db.get("activeStreamSession").catch(() => null);
  if (sessionToClose && startedAt && String(sessionToClose.streamId) !== startedAt) {
    const sessionTime = Date.parse(String(sessionToClose.streamId));
    const eventTime = Date.parse(startedAt);
    if (Number.isFinite(sessionTime) && Number.isFinite(eventTime) && sessionTime > eventTime) {
      console.warn("Ignoring old stream-end event; a newer session is active:", {
        endedStreamId: startedAt,
        activeStreamId: sessionToClose.streamId
      });
      kickLive = true;
      kickWebhookStatusOverride = {
        isLive: true,
        startedAt: String(sessionToClose.streamId),
        title: String(sessionToClose.title || "Kick Stream"),
        receivedAt: Date.now()
      };
      currentLiveStreamData = {
        started_at: String(sessionToClose.streamId),
        title: String(sessionToClose.title || "Kick Stream"),
        viewer_count: sessionToClose.lastViewers ?? null
      };
      await updateBoard();
      return { ignored: true, reason: "older_stream_ended" };
    }
    if (Number.isFinite(sessionTime) && Number.isFinite(eventTime) && sessionTime < eventTime) {
      // A previous session was left open. Finalize it at the new stream's
      // start boundary, then do not attribute this end event to that session.
      await finishStreamSession(startedAt);
    } else {
      console.warn("Ignoring stream-end event with a mismatched session identity:", {
        endedStreamId: startedAt,
        activeStreamId: sessionToClose.streamId
      });
      return { ignored: true, reason: "stream_identity_mismatch" };
    }
  }

  currentLiveStreamData = null;
  // Change LIVE/OFFLINE and disable attendance buttons without waiting for DB reads or member lookups.
  updateBoardStatusFast().catch(error => console.error("Live-end fast panel update failed:", error.message));
  // Refresh the member lists separately after the immediate status edit.
  updateBoard().catch(error => console.error("Live-end full panel refresh failed:", error.message));
  const matchingSession = await db.get("activeStreamSession").catch(() => null);
  if (matchingSession && (!startedAt || String(matchingSession.streamId) === startedAt)) {
    // finishStreamSession closes active shifts itself; do not clock everyone out twice.
    await finishStreamSession(payload.ended_at || new Date().toISOString());
  }
  console.log("Kick stream end applied immediately:", startedAt || "unknown stream");
  return { live: false, startedAt: startedAt || null };
}

async function processKickWebhook(req, rawBody) {
  if (!await verifyKickWebhook(req, rawBody)) throw Object.assign(new Error("Invalid Kick webhook signature."), { statusCode: 401 });
  const eventId = String(req.headers["kick-event-message-id"] || ""), eventType = String(req.headers["kick-event-type"] || "");
  const payload = JSON.parse(rawBody.toString("utf8"));
  if (eventId && await db.get("kickWebhookSeen_" + eventId)) return { duplicate: true };
  const broadcasterId = String(payload.broadcaster?.user_id || "");
  if (kickBroadcasterUserId && broadcasterId && broadcasterId !== String(kickBroadcasterUserId)) return { ignored: true };
  if (eventType === "chat.message.sent") {
    const sender = payload.sender || {}, userId = sender.user_id ? String(sender.user_id) : "";
    if (userId) {
      await appendRecentKickMessage(userId, {
        username: sender.username || "Unknown",
        content: String(payload.content || ""),
        created_at: payload.created_at || new Date().toISOString()
      });
    }
  } else if (eventType === "moderation.banned") {
    await sendModerationActionLog(payload, eventId);
  } else if (eventType === "livestream.status.updated") {
    console.log("Kick livestream status webhook received:", {
      isLive: Boolean(payload.is_live),
      startedAt: payload.started_at || null,
      endedAt: payload.ended_at || null,
      eventId: eventId || null
    });
    await handleKickLivestreamStatusEvent(payload);
  }
  if (eventId) await db.set("kickWebhookSeen_" + eventId, true);
  return { processed: true, eventType };
}

function startKickWebhookServer() {
  if (webhookServer) return;
  webhookServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); return; }
    if (req.method !== "POST" || url.pathname !== KICK_WEBHOOK_PATH) { res.writeHead(404); res.end("Not found"); return; }
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 1048576) { res.writeHead(413); res.end("Payload too large"); return; } chunks.push(chunk); }
      const result = await processKickWebhook(req, Buffer.concat(chunks));
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, ...result }));
    } catch (error) {
      console.error("Kick webhook processing failed:", { eventType: req.headers["kick-event-type"], message: error.message, statusCode: error.statusCode });
      res.writeHead(error.statusCode || 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error.statusCode === 401 ? "Invalid signature" : "Webhook processing failed" }));
    }
  });
  const port = Number(process.env.PORT) || 3000;
  webhookServer.listen(port, "0.0.0.0", () => console.log("Kick webhook server listening on port", port, "path", KICK_WEBHOOK_PATH));
}

async function ensureKickEventSubscriptions() {
  if (kickEventsSubscribed || !kickBroadcasterUserId) return;
  const token = await getKickAccessToken();
  const response = await fetch("https://api.kick.com/public/v1/events/subscriptions", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ broadcaster_user_id: Number(kickBroadcasterUserId), events: [{ name: "chat.message.sent", version: 1 }, { name: "moderation.banned", version: 1 }, { name: "livestream.status.updated", version: 1 }], method: "webhook" })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Kick event subscription failed (" + response.status + "): " + (result.message || result.error || JSON.stringify(result)));
  kickEventsSubscribed = true;
  console.log("Kick webhook subscriptions active: chat.message.sent, moderation.banned, livestream.status.updated.");
}


async function recordStreamAttendanceEvent(userId, type, at = Date.now()) {
  const session = await db.get("activeStreamSession").catch(() => null);
  if (!session) return;
  session.attendance = session.attendance || {};
  const record = session.attendance[String(userId)] || {};
  if (type === "in" && !record.firstClockInAt) record.firstClockInAt = at;
  if (type === "out") record.lastClockOutAt = at;
  session.attendance[String(userId)] = record;
  await db.set("activeStreamSession", session);
}

async function startStreamBreakEvent(userId, at = Date.now()) {
  const session = await db.get("activeStreamSession").catch(() => null);
  if (!session) throw new Error("There is no active stream session for break tracking.");
  session.breaks = session.breaks || {};
  const entries = Array.isArray(session.breaks[String(userId)]) ? session.breaks[String(userId)] : [];
  if (entries.some(item => item && item.endedAt == null)) {
    return { allowed: true, count: entries.length, alreadyActive: true };
  }
  if (entries.length >= MAX_BREAKS_PER_STREAM) {
    return { allowed: false, count: entries.length };
  }
  entries.push({ startedAt: at, endedAt: null, durationMs: 0, reason: "active" });
  session.breaks[String(userId)] = entries;
  await db.set("activeStreamSession", session);
  return { allowed: true, count: entries.length };
}

async function finishStreamBreakEvent(userId, endedAt = Date.now(), reason = "manual") {
  const session = await db.get("activeStreamSession").catch(() => null);
  if (!session) return null;
  session.breaks = session.breaks || {};
  const entries = Array.isArray(session.breaks[String(userId)]) ? session.breaks[String(userId)] : [];
  let active = [...entries].reverse().find(item => item && item.endedAt == null);
  if (!active) {
    const legacyBreakStart = Number(await db.get("breakStart_" + userId).catch(() => 0)) || 0;
    if (!legacyBreakStart) return null;
    active = { startedAt: legacyBreakStart, endedAt: null, durationMs: 0, reason: "legacy_break" };
    entries.push(active);
  }
  active.endedAt = endedAt;
  active.durationMs = Math.max(0, endedAt - Number(active.startedAt || endedAt));
  active.reason = reason;
  session.breaks[String(userId)] = entries;
  await db.set("activeStreamSession", session);
  return active;
}

async function ensureStreamSession(stream) {
  if (!stream) return null;
  const startedAt = stream.started_at || new Date().toISOString();
  const streamId = String(startedAt || stream.id || new Date().toISOString());
  if (await db.get("reportedStream_" + streamId).catch(() => false)) return null;
  const existing = await db.get("activeStreamSession").catch(() => null);
  if (existing && String(existing.streamId) === streamId) {
    await updateStreamViewerSnapshot(stream);
    return existing;
  }
  // If a previous session was left open after a restart, close it before opening another.
  if (existing) await finishStreamSession(startedAt);

  const all = await db.all();
  const registeredIds = all
    .filter(item => item.id.startsWith("kickModeratorUsernameByDiscord_"))
    .map(item => item.id.slice("kickModeratorUsernameByDiscord_".length));
  const expected = [];
  const attendance = {};
  for (const discordId of registeredIds) {
    expected.push({ discordId, baselineMs: await getMemberWorkMs(discordId) });
    const status = await db.get("status_" + discordId);
    if (status === "working") attendance[discordId] = { firstClockInAt: new Date(startedAt).getTime(), lastClockOutAt: null };
  }
  const session = {
    streamId,
    startedAt,
    title: String(stream.title || "Kick Stream"),
    expected,
    attendance,
    breaks: {},
    vacations: {},
    peakViewers: stream.viewer_count == null ? 0 : Number(stream.viewer_count),
    lastViewers: stream.viewer_count == null ? null : Number(stream.viewer_count),
    banCount: 0,
    timeoutCount: 0,
    createdAt: new Date().toISOString()
  };
  await db.set("activeStreamSession", session);
  console.log("Stream attendance session started:", streamId, "expected moderators:", expected.length);
  return session;
}

async function updateStreamViewerSnapshot(stream) {
  if (!stream) return;
  const session = await db.get("activeStreamSession").catch(() => null);
  if (!session) return;
  const viewers = Number(stream.viewer_count);
  if (Number.isFinite(viewers) && viewers >= 0) {
    session.lastViewers = viewers;
    session.peakViewers = Math.max(Number(session.peakViewers) || 0, viewers);
    await db.set("activeStreamSession", session);
  }
}

async function getVacationMemberIds(discordIds) {
  const guilds = [...client.guilds.cache.values()].filter(guild => guild.roles.cache.has(VACATION_ROLE_ID));
  if (!guilds.length) {
    console.warn("Vacation role was not found in any connected Discord server:", VACATION_ROLE_ID);
    return new Set();
  }
  // Prefer cached members; only fetch uncached members, all in parallel.
  const checks = await Promise.all(discordIds.map(async discordId => {
    for (const guild of guilds) {
      const cached = guild.members.cache.get(discordId);
      if (cached) {
        if (cached.roles.cache.has(VACATION_ROLE_ID)) return discordId;
        continue;
      }
      const member = await guild.members.fetch(discordId).catch(() => null);
      if (member?.roles.cache.has(VACATION_ROLE_ID)) return discordId;
    }
    return null;
  }));
  return new Set(checks.filter(Boolean));
}

async function buildStreamReportEmbed(session, results, endedAt) {
  const vacation = results.filter(item => item.isVacation);
  const attended = results.filter(item => item.workedMs > 0 || item.attendance?.firstClockInAt);
  const vacationTotal = results.filter(item => item.isVacation).length;
  const absent = results.filter(item => !item.isVacation && item.workedMs <= 0 && !item.attendance?.firstClockInAt);
  const breakEntries = Object.entries(session.breaks || {})
    .map(([discordId, entries]) => ({
      discordId,
      entries: Array.isArray(entries) ? entries.filter(Boolean) : []
    }))
    .filter(item => item.entries.length);
  const totalBreaks = breakEntries.reduce((sum, item) => sum + item.entries.length, 0);
  const totalBreakMs = breakEntries.reduce((sum, item) =>
    sum + item.entries.reduce((part, entry) => {
      const end = entry.endedAt == null ? new Date(endedAt).getTime() : Number(entry.endedAt);
      return part + Math.max(0, Number(entry.durationMs) || end - Number(entry.startedAt || end));
    }, 0), 0);

  const duration = Math.max(0, new Date(endedAt).getTime() - new Date(session.startedAt).getTime());
  const embed = new EmbedBuilder()
    .setColor(0x8b0000)
    .setTitle("📊 تقرير نهاية الستريم")
    .setDescription(
      "**القناة:** [" + safeLogText(KICK_USERNAME, 80) + "](https://kick.com/" + encodeURIComponent(KICK_USERNAME) + ")\n" +
      "**عنوان البث:** " + safeLogText(session.title, 180) + "\n" +
      "**بدأ:** <t:" + Math.floor(new Date(session.startedAt).getTime() / 1000) + ":f>\n" +
      "**انتهى:** <t:" + Math.floor(new Date(endedAt).getTime() / 1000) + ":f>"
    )
    .addFields(
      {
        name: "📌 ملخص الحضور",
        value:
          "🟢 حضروا: **" + attended.length + "**\n" +
          "🔴 غياب: **" + absent.length + "**\n" +
          "🌴 إجازة: **" + vacationTotal + "**",
        inline: true
      },
      {
        name: "⏱️ مدة الستريم",
        value: "**" + formatWorkDuration(duration) + "**",
        inline: true
      },
      {
        name: "👀 المشاهدون",
        value:
          "آخر قراءة: **" + (session.lastViewers == null ? "غير متاح" : String(session.lastViewers)) + "**\n" +
          "أعلى عدد: **" + (Number(session.peakViewers) || 0) + "**",
        inline: true
      },
      {
        name: "🛡️ إجراءات الموديريشن",
        value:
          "🔨 Bans: **" + (Number(session.banCount) || 0) + "**\n" +
          "⏳ Timeouts: **" + (Number(session.timeoutCount) || 0) + "**",
        inline: true
      },
      {
        name: "☕ ملخص البريك",
        value:
          "👥 أشخاص أخذوا بريك: **" + breakEntries.length + "**\n" +
          "🔢 إجمالي فترات البريك: **" + totalBreaks + "**\n" +
          "⏱️ إجمالي مدة البريك: **" + formatWorkDuration(totalBreakMs) + "**",
        inline: true
      }
    );

  const sections = [
    { name: "🟢 قائمة الحضور", items: attended, kind: "attended", budget: 1050 },
    { name: "☕ قائمة البريك", items: breakEntries, kind: "break", budget: 1050 },
    { name: "🌴 قائمة الإجازات", items: vacation, kind: "vacation", budget: 700 },
    { name: "🔴 قائمة الغياب", items: absent, kind: "absent", budget: 700 }
  ];

  for (const section of sections) {
    if (!section.items.length) {
      embed.addFields({ name: section.name + " (0)", value: "لا يوجد", inline: false });
      continue;
    }

    const rows = await Promise.all(section.items.map(async item => {
      const member = await formatDiscordMemberLabel(item.discordId);
      if (section.kind === "absent") {
        return member + "\n🔴 إجمالي الغياب: **" + (Number(item.absenceCount) || 0) + "**";
      }
      if (section.kind === "vacation") return member + "\n🌴 إجازة";
      if (section.kind === "break") {
        const totalMs = item.entries.reduce((sum, entry) => {
          const end = entry.endedAt == null ? new Date(endedAt).getTime() : Number(entry.endedAt);
          return sum + Math.max(0, Number(entry.durationMs) || end - Number(entry.startedAt || end));
        }, 0);
        const details = item.entries.map((entry, index) => {
          const start = Number(entry.startedAt) || 0;
          const end = entry.endedAt == null ? new Date(endedAt).getTime() : Number(entry.endedAt);
          const breakMs = Math.max(0, Number(entry.durationMs) || end - start);
          const endLabel = entry.endedAt == null ? "انتهى الستريم" : "<t:" + Math.floor(end / 1000) + ":t>";
          return "• " + (index + 1) + ") <t:" + Math.floor(start / 1000) + ":t> → " + endLabel + " — **" + formatWorkDuration(breakMs) + "**";
        });
        return member + " — **" + item.entries.length + " بريك**\n⏱️ إجمالي البريك: **" + formatWorkDuration(totalMs) + "**\n" + details.join("\n");
      }

      const attendance = item.attendance || {};
      const entered = attendance.firstClockInAt
        ? "<t:" + Math.floor(attendance.firstClockInAt / 1000) + ":t>"
        : "غير مسجل";
      const exited = attendance.lastClockOutAt
        ? "<t:" + Math.floor(attendance.lastClockOutAt / 1000) + ":t>"
        : "غير مسجل";
      const vacationLabel = item.isVacation ? "\n🌴 إجازة • حضر" : "";
      return member +
        "\n⏱️ مدة العمل: **" + formatWorkDuration(item.workedMs) + "**" +
        "\n📥 الدخول: " + entered +
        "\n📤 الخروج: " + exited +
        vacationLabel;
    }));

    let budget = section.budget;
    let current = "";
    let chunkIndex = 0;
    let omitted = 0;
    const flush = () => {
      if (!current) return;
      chunkIndex++;
      embed.addFields({
        name: section.name + " (" + section.items.length + ")" + (chunkIndex > 1 ? " • تكملة " + chunkIndex : ""),
        value: current,
        inline: false
      });
      current = "";
    };

    for (const originalRow of rows) {
      const row = originalRow.length > 650 ? originalRow.slice(0, 647) + "…" : originalRow;
      const extra = row.length + (current ? 1 : 0);
      if (extra > budget) {
        omitted++;
        continue;
      }
      if (current && current.length + 1 + row.length > 950) flush();
      current = current ? current + "\n\n" + row : row;
      budget -= extra;
    }
    flush();

    if (omitted) {
      const note = "… وتم اختصار " + omitted + " سجل.";
      const lastField = embed.data.fields?.[embed.data.fields.length - 1];
      if (lastField && lastField.value.length + note.length + 1 <= 1024) {
        lastField.value += "\n" + note;
      }
    }
  }

  embed.setFooter({ text: "Elsisy • Stream ID: " + String(session.streamId).slice(0, 80) })
    .setTimestamp(new Date(endedAt));
  return embed;
}
async function finishStreamSession(endedAt = new Date().toISOString()) {
  if (streamFinalizationPromise) return streamFinalizationPromise;
  streamFinalizationPromise = (async () => {
    const session = await db.get("activeStreamSession").catch(() => null);
    if (!session) return false;
    const reportKey = "reportedStream_" + String(session.streamId);
    if (await db.get(reportKey).catch(() => false)) {
      await db.delete("activeStreamSession").catch(() => {});
      return false;
    }
    if (!STREAM_REPORT_CHANNEL_ID) {
      console.error("Stream report skipped: STREAM_REPORT_CHANNEL_ID is empty in Railway.");
      return false;
    }

    console.log("Stream report finalization started:", {
      streamId: session.streamId,
      endedAt,
      channelId: STREAM_REPORT_CHANNEL_ID
    });

    // Close active shifts once, then reload the session so its final exit timestamps
    // are included in the report (the previous in-memory copy was stale).
    await clockOutEveryone();
    const refreshedSession = await db.get("activeStreamSession").catch(() => null);
    if (refreshedSession && String(refreshedSession.streamId) === String(session.streamId)) {
      Object.assign(session, refreshedSession);
    }

    // A stream-end forced clock-out must be visible in the report even if a
    // member's status was already changed to OFF before clockOutEveryone ran.
    // Only close records that prove the member clocked in during this stream.
    const forcedClockOutAt = new Date(endedAt).getTime();
    session.attendance = session.attendance || {};
    for (const person of session.expected || []) {
      const discordId = String(person.discordId);
      const attendance = session.attendance[discordId] || {};
      if (attendance.firstClockInAt && !attendance.lastClockOutAt) {
        attendance.lastClockOutAt = Number.isFinite(forcedClockOutAt) ? forcedClockOutAt : Date.now();
        session.attendance[discordId] = attendance;
        console.log("Stream-end forced clock-out recorded:", discordId, attendance.lastClockOutAt);
      }
    }
    await db.set("activeStreamSession", session);

    const snapshotKey = "streamFinalization_" + String(session.streamId);
    let results = await db.get(snapshotKey).catch(() => null);
    if (!Array.isArray(results)) {
      results = [];
      const expectedPeople = session.expected || [];
      const vacationIds = await getVacationMemberIds(expectedPeople.map(person => person.discordId));
      const computed = await Promise.all(expectedPeople.map(async person => {
        const isVacation = vacationIds.has(person.discordId) || Boolean(session.vacations?.[person.discordId]);
        const totalMs = await getMemberWorkMs(person.discordId);
        const workedMs = Math.max(0, totalMs - (Number(person.baselineMs) || 0));
        const attendance = session.attendance?.[person.discordId] || {};
        if (workedMs > 0 || attendance.firstClockInAt) {
          return {
            discordId: person.discordId,
            workedMs,
            attendance,
            isVacation
          };
        }
        if (isVacation) return { discordId: person.discordId, workedMs: 0, attendance, isVacation: true };
        return { discordId: person.discordId, workedMs: 0, attendance, isVacation: false };
      }));
      results = await Promise.all(computed.map(async item => {
        if (item.workedMs > 0 || item.attendance?.firstClockInAt) {
          const countKey = "streamAttendanceCount_" + item.discordId;
          const count = (Number(await db.get(countKey).catch(() => 0)) || 0) + 1;
          return { ...item, attendanceCount: count };
        }
        if (!item.isVacation) {
          const countKey = "streamAbsenceCount_" + item.discordId;
          const count = (Number(await db.get(countKey).catch(() => 0)) || 0) + 1;
          return { ...item, absenceCount: count };
        }
        return item;
      }));
      // Save the exact counts and durations before sending; retries reuse this snapshot.
      await db.set(snapshotKey, results);
    }

    let channel;
    try {
      channel = await client.channels.fetch(STREAM_REPORT_CHANNEL_ID);
    } catch (error) {
      console.error("Stream report channel fetch failed:", error.message);
      throw error;
    }
    if (!channel || !channel.isTextBased() || !channel.send) {
      throw new Error("STREAM_REPORT_CHANNEL_ID is inaccessible or not a text channel.");
    }
    const embed = await buildStreamReportEmbed(session, results, endedAt);
    const streamMarker = "Stream ID: " + String(session.streamId).slice(0, 80);
    // Reading recent history is required for duplicate protection. If it fails,
    // stop and retry later instead of risking a second report message.
    const recentReports = await channel.messages.fetch({ limit: 100 });
    const existingReport = [...recentReports.values()].find(message =>
      message.author?.id === client.user.id &&
      message.embeds?.some(item => String(item.footer?.text || "").includes(streamMarker))
    ) || null;

    if (existingReport) {
      console.log("Stream report already exists; skipping duplicate send:", session.streamId, existingReport.id);
    } else {
      try {
        await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
      } catch (error) {
        console.error("Stream report Discord send failed:", error.message);
        throw error;
      }
    }
    // Commit attendance/absence counters only after the report was sent successfully.
    for (const result of results) {
      if (result.attendanceCount != null) {
        await db.set("streamAttendanceCount_" + result.discordId, result.attendanceCount);
      } else if (result.absenceCount != null) {
        await db.set("streamAbsenceCount_" + result.discordId, result.absenceCount);
      }
    }
    await db.set(reportKey, true);
    await db.delete("activeStreamSession");
    await db.delete(snapshotKey).catch(() => {});
    console.log(existingReport ? "Stream report reconciled without duplicate:" : "Stream end report sent:", session.streamId);
    return true;
  })().finally(() => { streamFinalizationPromise = null; });
  return streamFinalizationPromise;
}

// ================= ATTENDANCE STATE =================

async function getAttendanceLists() {
  const all = await db.all();

  const lists = {
    working: [],
    off: [],
    break: []
  };
  const hiddenUsers = new Set(all
    .filter(item => item.id.startsWith("attendanceHidden_") && item.value === true)
    .map(item => item.id.slice("attendanceHidden_".length)));

  for (const item of all) {
    if (!item.id.startsWith("status_")) continue;

    const userId = item.id.slice("status_".length);
    if (hiddenUsers.has(userId)) continue;

    if (item.value === "working") {
      lists.working.push(userId);
    } else if (item.value === "break") {
      lists.break.push(userId);
    } else {
      // OUT contains only members who have a saved attendance status.
      // A status key is created the first time a member clocks in.
      lists.off.push(userId);
    }
  }

  return lists;
}

function formatDuration(ms) {
  const totalSeconds=Math.max(0,Math.floor(Number(ms||0)/1000));
  const d=Math.floor(totalSeconds/86400);
  const h=Math.floor((totalSeconds%86400)/3600);
  const m=Math.floor((totalSeconds%3600)/60);
  const s=totalSeconds%60;
  const clock=[h,m,s].map(value=>String(value).padStart(2,"0")).join(":");
  return d ? d+"d "+clock : clock;
}
async function getLeaderboardEntries() {
  const all=await db.all(), totals=new Map(), statuses=new Map(), starts=new Map(), breaks=new Map();
  const hiddenUsers = new Set(all
    .filter(x => x.id.startsWith("leaderboardHidden_") && x.value === true)
    .map(x => x.id.slice("leaderboardHidden_".length)));
  for(const x of all){
    if(x.id.startsWith("totalWorkMs_")) totals.set(x.id.slice(12),Number(x.value)||0);
    else if(x.id.startsWith("status_")) statuses.set(x.id.slice(7),x.value);
    else if(x.id.startsWith("shiftStart_")) starts.set(x.id.slice(11),Number(x.value)||0);
    else if(x.id.startsWith("breakStart_")) breaks.set(x.id.slice(11),Number(x.value)||0);
  }
  const ids=new Set([...totals.keys(),...statuses.keys()]), now=Date.now(), entries=[];
  for(const userId of ids){if(hiddenUsers.has(userId))continue;let ms=totals.get(userId)||0, st=starts.get(userId)||0, status=statuses.get(userId);
    if(status==="working"&&st) ms+=Math.max(0,now-st);
    else if(status==="break"&&st) ms+=Math.max(0,(breaks.get(userId)||now)-st);
    if(ms>0)entries.push({userId,milliseconds:ms});
  }
  return entries.sort((a,b)=>b.milliseconds-a.milliseconds);
}
async function buildLeaderboardEmbed(entries){
  const rows=await Promise.all(entries.map(async(e,i)=>{
    const rank=i+1,medal=rank===1?"🥇":rank===2?"🥈":rank===3?"🥉":"**"+rank+".**";
    const memberLabel=await formatDiscordMemberLabel(e.userId);
    return medal+" "+memberLabel+" — **"+formatDuration(e.milliseconds)+"**";
  }));
  const embed=new EmbedBuilder().setColor(0x8b0000).setTitle("🏆 Staff Attendance Leaderboard");
  let description="",shown=0,totalChars=embed.data.title.length;
  for(const row of rows){
    const addition=(description?"\n\n":"")+row;
    if(totalChars+addition.length>3900)break;
    description+=addition;totalChars+=addition.length;shown++;
  }
  embed.setDescription(description||"لسه مفيش ساعات حضور مسجلة.");
  let chunk=[],chunkLength=0,fieldNumber=shown+1,fieldCount=0;
  for(let i=shown;i<rows.length && fieldCount<20;i++){
    const row=rows[i],addition=(chunk.length?"\n\n":"")+row;
    if(chunkLength+addition.length>950 || totalChars+addition.length+35>5700){
      if(!chunk.length)break;
      const value=chunk.join("\n");
      embed.addFields({name:"باقي الترتيب "+fieldNumber,value});
      fieldCount++;totalChars+=value.length+35;fieldNumber+=chunk.length;chunk=[];chunkLength=0;
    }
    if(totalChars+addition.length+35>5700)break;
    chunk.push(row);chunkLength+=addition.length;shown++;
  }
  if(chunk.length && fieldCount<20){
    const value=chunk.join("\n");
    embed.addFields({name:"باقي الترتيب "+fieldNumber,value});
  }
  embed.setFooter({text:shown<entries.length?"تم عرض "+shown+" من "+entries.length+" عضو • الحد الأقصى لحجم Embed":"إجمالي الأعضاء: "+entries.length+" • LIVE"});
  return embed.setTimestamp();
}

// Compare only the visible leaderboard content. Discord embed timestamps are deliberately
// excluded so Refresh never changes the message date/time unless a displayed value changed.
function isLeaderboardContentUnchanged(currentEmbed, nextEmbed) {
  if (!currentEmbed || !nextEmbed) return false;
  const current = currentEmbed.toJSON ? currentEmbed.toJSON() : currentEmbed;
  const next = nextEmbed.toJSON ? nextEmbed.toJSON() : nextEmbed;
  return (current.title || "") === (next.title || "") &&
    (current.description || "") === (next.description || "") &&
    (current.footer?.text || "") === (next.footer?.text || "") &&
    (current.color ?? null) === (next.color ?? null) &&
    JSON.stringify(current.fields || []) === JSON.stringify(next.fields || []);
}
const LEADERBOARD_STATE_KEY = "leaderboardMessage";
const leaderboardMessages = new Map();
const leaderboardRefreshLocks = new Set();

async function saveLeaderboardTracking(message, page = 0) {
  const state = { messageId: message.id, channelId: message.channelId, page };
  await db.set(LEADERBOARD_STATE_KEY, state);
  await db.set("leaderboardMessage_" + message.id, { channelId: message.channelId, page });
  leaderboardMessages.clear();
  leaderboardMessages.set(message.id, { message, channelId: message.channelId, page });
}

async function pruneOldLeaderboardTracking(keepMessageId = null) {
  const all = await db.all();
  for (const item of all) {
    if (!item.id.startsWith("leaderboardMessage_")) continue;
    const id = item.id.slice("leaderboardMessage_".length);
    if (id !== keepMessageId) await db.delete(item.id).catch(() => {});
  }
}

async function refreshLeaderboardMessages(force = false) {
  if (!leaderboardMessages.size) return;
  const entries = await getLeaderboardEntries();
  if (!entries.length && !force) {
    console.warn("Leaderboard auto-refresh skipped: no attendance data; current message preserved.");
    return;
  }

  for (const [id, item] of [...leaderboardMessages]) {
    if (leaderboardRefreshLocks.has(id)) continue;
    leaderboardRefreshLocks.add(id);
    try {
      const pages = Math.max(1, Math.ceil(entries.length / 10));
      const page = Math.min(Math.max(0, Number(item.page) || 0), pages - 1);
      const channel = await client.channels.fetch(item.channelId);
      if (!channel?.messages) throw new Error("Leaderboard channel is unavailable.");
      const message = await channel.messages.fetch(id);
      const embed = await buildLeaderboardEmbed(entries, page);

      // Always edit the canonical message on each refresh cycle. This also
      // refreshes the embed timestamp and makes the LIVE timer visibly advance.
      await message.edit({
        embeds: [embed],
        components: message.components || [],
        allowedMentions: { parse: [] }
      });
      await saveLeaderboardTracking(message, page);
    } catch (error) {
      if (Number(error.code) === 10008) {
        leaderboardMessages.delete(id);
        await db.delete("leaderboardMessage_" + id).catch(() => {});
        const state = await db.get(LEADERBOARD_STATE_KEY).catch(() => null);
        if (state?.messageId === id) await db.delete(LEADERBOARD_STATE_KEY).catch(() => {});
        console.warn("Tracked leaderboard message was deleted; no replacement was sent:", id);
      } else if (Number(error.code) === 10003) {
        leaderboardMessages.delete(id);
        await db.delete("leaderboardMessage_" + id).catch(() => {});
        const state = await db.get(LEADERBOARD_STATE_KEY).catch(() => null);
        if (state?.messageId === id) await db.delete(LEADERBOARD_STATE_KEY).catch(() => {});
        console.warn("Tracked leaderboard channel was deleted; tracking cleared:", id);
      } else {
        console.error("Leaderboard auto-refresh failed; retrying next cycle:", {
          messageId: id, message: error.message, code: error.code, status: error.status
        });
      }
    } finally {
      leaderboardRefreshLocks.delete(id);
    }
  }
}

async function findRecentLeaderboardMessage(channel, limit = 100) {
  if (!channel?.messages || !client.user) return null;
  const recent = await channel.messages.fetch({ limit: Math.min(100, Math.max(1, limit)) });
  return recent.find(message =>
    message.author?.id === client.user.id &&
    message.embeds?.some(embed => embed.title === "🏆 Staff Attendance Leaderboard")
  ) || null;
}

async function restoreLeaderboardMessages() {
  leaderboardMessages.clear();
  const savedState=await db.get(LEADERBOARD_STATE_KEY).catch(()=>null);
  if(!savedState?.messageId || String(savedState.channelId)!==LEADERBOARD_CHANNEL_ID) {
    await pruneOldLeaderboardTracking(null);
    console.log("No saved leaderboard message; waiting for /leaderboard.");
    return;
  }
  try {
    const channel=await client.channels.fetch(LEADERBOARD_CHANNEL_ID);
    if(!channel?.messages) throw new Error("Leaderboard channel is unavailable.");
    const message=await channel.messages.fetch(String(savedState.messageId));
    await saveLeaderboardTracking(message,0);
    await pruneOldLeaderboardTracking(message.id);
    console.log("Restored leaderboard message:",message.id);
  } catch(error) {
    if(Number(error.code)===10008 || Number(error.code)===10003) {
      await db.delete(LEADERBOARD_STATE_KEY).catch(()=>{});
      await pruneOldLeaderboardTracking(null);
      console.warn("Saved leaderboard no longer exists; waiting for /leaderboard.");
      return;
    }
    throw error;
  }
}
async function formatMemberList(userIds) {
  if (!userIds.length) return "لا يوجد";
  const lines = await Promise.all(userIds.map(id => formatDiscordMemberLabel(id)));
  let value = lines.join("\n");
  if (value.length > 1000) value = value.slice(0, 990) + "\n…";
  return value;
}

async function buildAttendanceContainer(lists, announcement = null) {
  // Always show a simple LIVE/OFFLINE state; never expose the startup checking state.
  const statusText = kickLive ? "🟢 LIVE" : "🔴 OFFLINE";
  const container = new ContainerBuilder()
    .setAccentColor(kickLive ? 0x2ecc71 : 0xe74c3c);

  if (announcement) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(announcement)
    );
    container.addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
    );
  }

  container
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        "# 🎙️ Staff Attendance\n" +
        statusText + "\n" +
        (kickStatusError ? "السبب: " + String(kickStatusError).slice(0, 250) + "\n" : "") +
        "القناة: [" + KICK_USERNAME + "](https://kick.com/" + KICK_USERNAME + ")"
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        "### 🟢 IN (" + lists.working.length + ")\n" +
        await formatMemberList(lists.working)
      )
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        "### 🔴 OUT (" + lists.off.length + ")\n" +
        await formatMemberList(lists.off)
      )
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        "### 🟡 BREAK (" + lists.break.length + ")\n" +
        await formatMemberList(lists.break)
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
    )
    .addActionRowComponents(buildButtons());

  return container;
}

function buildButtons() {
  const disabled = !kickStatusKnown || !kickLive;

  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("attendance_clock_in")
      .setLabel("Clock In")
      .setEmoji("📥")
      .setStyle(ButtonStyle.Success)
      .setDisabled(disabled),

    new ButtonBuilder()
      .setCustomId("attendance_clock_out")
      .setLabel("Clock Out")
      .setEmoji("📤")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),

    new ButtonBuilder()
      .setCustomId("attendance_break")
      .setLabel("Break / Resume")
      .setEmoji("☕")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled)
  );
}

async function updateBoard(announcement = null) {
  if (!statusMessage) return;

  const lists = await getAttendanceLists();

  try {
    await statusMessage.edit({
      flags: MessageFlags.IsComponentsV2,
      components: [await buildAttendanceContainer(lists, announcement)],
      allowedMentions: announcement
        ? { parse: [], roles: [LIVE_ANNOUNCE_ROLE_ID, LIVE_ANNOUNCE_ROLE_ID_2] }
        : { parse: [] }
    });
  } catch (error) {
    console.error("Could not update the attendance panel; it will be recreated:", error.message);
    statusMessage = null;
    throw error;
  }
}

async function updateBoardStatusFast() {
  if (!statusMessage) return;
  const startedAt = Date.now();
  const statusText = kickLive ? "🟢 LIVE" : "🔴 OFFLINE";
  const description = statusText + "\n" +
    (kickStatusError ? "السبب: " + String(kickStatusError).slice(0, 250) + "\n" : "") +
    "القناة: [" + KICK_USERNAME + "](https://kick.com/" + KICK_USERNAME + ")";
  try {
    const lists = await getAttendanceLists();
    await statusMessage.edit({
      flags: MessageFlags.IsComponentsV2,
      components: [await buildAttendanceContainer(lists)],
      allowedMentions: { parse: [] }
    });
    console.log("Attendance panel status-only update completed:", {
      status: kickLive ? "LIVE" : "OFFLINE",
      durationMs: Date.now() - startedAt
    });
  } catch (error) {
    console.error("Fast attendance status update failed:", {
      message: error.message,
      durationMs: Date.now() - startedAt
    });
    throw error;
  }
}

async function closeAttendanceSession(userId, reason = "manual_clock_out", closedAt = Date.now(), expectedBreakDeadline = null) {
  const [statusValue,startValue,breakValue,totalValue,deadlineValue]=await Promise.all([
    db.get("status_"+userId),db.get("shiftStart_"+userId),
    db.get("breakStart_"+userId),db.get("totalWorkMs_"+userId),
    db.get("breakDeadline_"+userId)
  ]);
  if (expectedBreakDeadline != null &&
      (statusValue !== "break" || Number(deadlineValue) !== Number(expectedBreakDeadline) || closedAt < Number(expectedBreakDeadline))) {
    return false;
  }
  const start=Number(startValue)||0,breakStart=Number(breakValue)||0,total=Number(totalValue)||0;
  if (statusValue === "break") await finishStreamBreakEvent(userId, closedAt, reason);
  if (statusValue === "working" || statusValue === "break") await recordStreamAttendanceEvent(userId, "out", closedAt);
  let worked=0;
  if(statusValue==="working"&&start)worked=Math.max(0,closedAt-start);
  else if(statusValue==="break"&&start)worked=Math.max(0,breakStart-start);
  const writes=[
    db.set("status_"+userId,"off"),
    db.delete("shiftStart_"+userId),
    db.delete("breakStart_"+userId),
    db.delete("breakDeadline_"+userId)
  ];
  if(worked>0)writes.push(db.set("totalWorkMs_"+userId,total+worked));
  await Promise.all(writes);
  return statusValue === "working" || statusValue === "break";
}

async function sendBreakExpiredDm(userId) {
  const liveUrl = "https://kick.com/" + encodeURIComponent(KICK_USERNAME);
  try {
    const user = await client.users.fetch(String(userId));
    await user.send({
      embeds: [
        responseEmbed(
          "⏰ انتهى وقت الـ Break",
          "فترة البريك بتاعتك خلصت بعد 10 دقايق، وتم وضعك تلقائيًا في **Clock Out**.\n\nعشان ترجع للشيفت، ادخل على روم Kick من الزر تحت، وبعدها اعمل **Clock In** من لوحة الحضور.",
          0xe74c3c
        )
      ],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setLabel("الدخول إلى روم Kick")
            .setStyle(ButtonStyle.Link)
            .setURL(liveUrl)
        )
      ],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    console.warn("Could not send break-expired DM:", { userId, message: error.message });
  }
}

async function checkExpiredBreaks() {
  if (breakExpiryCheckRunning) return;
  breakExpiryCheckRunning = true;
  let boardChanged = false;
  try {
    const all = await db.all();
    const activeBreaks = all
      .filter(item => item.id.startsWith("status_") && item.value === "break")
      .map(item => item.id.slice("status_".length));
    const now = Date.now();
    for (const userId of activeBreaks) {
      if (attendanceActionLocks.has(userId)) continue;
      let deadline = Number(await db.get("breakDeadline_" + userId).catch(() => 0)) || 0;
      if (!deadline) {
        const legacyBreakStart = Number(await db.get("breakStart_" + userId).catch(() => 0)) || 0;
        if (!legacyBreakStart) continue;
        deadline = legacyBreakStart + BREAK_DURATION_MS;
        await db.set("breakDeadline_" + userId, deadline);
      }
      if (now < deadline) continue;
      attendanceActionLocks.add(userId);
      try {
        const closed = await closeAttendanceSession(userId, "break_expired", now, deadline);
        if (closed) {
          boardChanged = true;
          await sendBreakExpiredDm(userId);
          console.log("Break expired; member automatically clocked out:", userId);
        }
      } finally {
        attendanceActionLocks.delete(userId);
      }
    }
    if (boardChanged) await updateBoard();
  } catch (error) {
    console.error("Break expiry check failed:", error);
  } finally {
    breakExpiryCheckRunning = false;
  }
}

async function waitForAttendanceAction(userId, maxWaitMs = 5000) {
  const deadline = Date.now() + maxWaitMs;
  while (attendanceActionLocks.has(userId) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !attendanceActionLocks.has(userId);
}

async function clockOutEveryone() {
  const all = await db.all();
  let changed = false;

  const activeUsers=all
    .filter(item=>item.id.startsWith("status_")&&(item.value==="working"||item.value==="break"))
    .map(item=>item.id.slice("status_".length));
  if(activeUsers.length){
    await Promise.all(activeUsers.map(async userId => {
      await waitForAttendanceAction(userId);
      if (attendanceActionLocks.has(userId)) {
        console.warn("Could not acquire attendance lock during stream finalization:", userId);
        return;
      }
      attendanceActionLocks.add(userId);
      try { await closeAttendanceSession(userId, "stream_end"); }
      finally { attendanceActionLocks.delete(userId); }
    }));
    changed=true;
  }

  return changed;
}

// ================= LIVE STATUS =================

function describeKickError(error) {
  if (!error) return "Unknown error";
  return util.inspect(error, {
    depth: 10,
    colors: false,
    showHidden: true,
    maxArrayLength: 30,
    breakLength: 120
  });
}

async function refreshKickStatus() {
  if (kickCheckPromise) return kickCheckPromise;

  kickCheckPromise = (async () => {
    try {
      const previousKnown = kickStatusKnown;
      const previousLive = kickLive;
      const webhookOverrideIsFresh = kickWebhookStatusOverride &&
        Date.now() - kickWebhookStatusOverride.receivedAt < 120000;
      // Do not wait for the public API when a verified webhook has just told us
      // the exact live state. This avoids a slow/stale API response delaying UI updates.
      let currentLive = webhookOverrideIsFresh
        ? kickWebhookStatusOverride.isLive
        : await fetchKickLiveStatus();
      if (webhookOverrideIsFresh) {
        currentLive = kickWebhookStatusOverride.isLive;
        if (currentLive && !currentLiveStreamData) {
          currentLiveStreamData = {
            started_at: kickWebhookStatusOverride.startedAt || new Date().toISOString(),
            title: kickWebhookStatusOverride.title || "Kick Stream",
            viewer_count: null
          };
        }
      }

      kickStatusError = null;
      kickStatusKnown = true;
      kickLive = currentLive;
      if (currentLive) {
        await ensureStreamSession(currentLiveStreamData);
        await updateStreamViewerSnapshot(currentLiveStreamData);
      } else {
        const activeSession = await db.get("activeStreamSession").catch(() => null);
        if (previousLive || activeSession) {
          console.log("Kick stream is offline; attempting stream report:", {
            wasPreviouslyLive: previousLive,
            activeSessionId: activeSession?.streamId || null
          });
          await finishStreamSession(new Date().toISOString());
        }
      }

      const wentLive = currentLive && previousKnown && !previousLive;
      const changed = !previousKnown || previousLive !== currentLive;
      if (!currentLive) await clockOutEveryone();

      // Refresh the attendance embed on every successful poll so its LIVE/OFFLINE
      // state and updated timestamp do not remain visually frozen.
      const announcement = changed && wentLive
        ? "<@&" + LIVE_ANNOUNCE_ROLE_ID + "> | <@&" + LIVE_ANNOUNCE_ROLE_ID_2 + ">"
        : null;
      await updateBoard(announcement);

      return currentLive;
    } catch (error) {
      kickStatusKnown = false;
      kickStatusError = error.name === "TimeoutError"
        ? "Kick API اتأخر في الرد لأكتر من 15 ثانية."
        : (error.message || "Unknown Kick API error");
      const detailedKickError = describeKickError(error);
      console.error("Kick live status check failed (full details):\n" + detailedKickError);

      // Always refresh the panel, including the first failed check, so it does not
      // remain stuck on the generic checking message.
      await updateBoard().catch(updateError => {
        console.error("Could not display Kick status error on the panel:", updateError.message);
      });

      throw error;
    } finally {
      kickCheckPromise = null;
    }
  })();

  return kickCheckPromise;
}

// ================= PANEL =================

async function createOrUpdatePanel() {
  const channel = await client.channels.fetch(SHIFT_CHANNEL_ID);

  if (!channel || !channel.isTextBased() || !channel.messages) {
    throw new Error(
      "SHIFT_CHANNEL_ID is invalid or the bot cannot access the channel."
    );
  }

  const savedMessageId = await db.get("panelMessage");
  let canonical = null;

  // Recognize both the legacy Embed and the Components V2 attendance Container.
  const isAttendancePanel = message => {
    if (!message || message.author?.id !== client.user.id) return false;
    if (message.embeds?.some(embed => embed.title === "📋 Staff Attendance")) return true;
    return (message.components || []).some(component =>
      component.type === 17 &&
      JSON.stringify(component.toJSON ? component.toJSON() : component).includes("Staff Attendance")
    );
  };

  // Prefer the saved message ID, but verify that it is actually our attendance panel.
  if (savedMessageId) {
    try {
      const savedMessage = await channel.messages.fetch(String(savedMessageId));
      if (isAttendancePanel(savedMessage)) canonical = savedMessage;
    } catch (error) {
      if (Number(error.code) !== 10008) throw error;
    }
  }

  // Search recent history as a recovery path if the database key is missing or stale.
  const recentMessages = await channel.messages.fetch({ limit: 100 });
  const botPanels = [...recentMessages.values()]
    .filter(isAttendancePanel)
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp);

  canonical = canonical || botPanels[0] || null;

  // Recreate legacy messages: an existing Embed panel must be replaced by a
  // newly sent Components V2 message for its buttons to live inside the Container.
  const hasV2Container = canonical?.components?.some(component => component.type === 17);
  if (canonical && !hasV2Container) {
    await canonical.delete().catch(error => {
      console.warn("Could not replace legacy attendance panel:", canonical.id, error.message);
    });
    canonical = null;
  }

  for (const duplicate of botPanels) {
    if (canonical && duplicate.id === canonical.id) continue;
    await duplicate.delete().catch(error => {
      console.warn("Could not remove duplicate attendance panel:", duplicate.id, error.message);
    });
  }

  if (canonical) {
    statusMessage = canonical;
    await db.set("panelMessage", canonical.id);
    await updateBoard();
    console.log("Single canonical attendance panel restored:", canonical.id);
    return;
  }

  const lists = await getAttendanceLists();
  statusMessage = await channel.send({
    flags: MessageFlags.IsComponentsV2,
    components: [await buildAttendanceContainer(lists)],
    allowedMentions: { parse: [] }
  });
  await db.set("panelMessage", statusMessage.id);
  console.log("Attendance panel created:", statusMessage.id);
}

function parseWorkDuration(input) {
  const value = String(input || "").trim().toLowerCase().replace(/\s+/g, "");
  const matches = [...value.matchAll(/(\d+)([smhd])/g)];
  if (!matches.length || matches.map(m => m[0]).join("") !== value) return null;
  const units = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return matches.reduce((sum, m) => sum + Number(m[1]) * units[m[2]], 0);
}
async function getMemberWorkMs(userId) {
  const total = Number(await db.get("totalWorkMs_" + userId)) || 0;
  const status = await db.get("status_" + userId);
  const start = Number(await db.get("shiftStart_" + userId)) || 0;
  const breakStart = Number(await db.get("breakStart_" + userId)) || 0;
  if (status === "working" && start) return total + Math.max(0, Date.now() - start);
  if (status === "break" && start) return total + Math.max(0, (breakStart || Date.now()) - start);
  return total;
}
function formatWorkDuration(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const days = Math.floor(seconds / 86400), hours = Math.floor((seconds % 86400) / 3600), minutes = Math.floor((seconds % 3600) / 60);
  return [days ? days + " يوم" : "", hours ? hours + " ساعة" : "", minutes ? minutes + " دقيقة" : ""].filter(Boolean).join(" ") || "أقل من دقيقة";
}
async function handleAdminRemovalCommand(interaction) {
  const name = interaction.commandName;
  const member = interaction.options.getUser("member", true);
  const userId = member.id;

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ content: "❌ الأمر ده محتاج صلاحية Manage Server.", ephemeral: true });
    return true;
  }

  await interaction.deferReply({ ephemeral: true });

  if (name === "removeleaderboard" || name === "restoreleaderboard") {
    const key = "leaderboardHidden_" + userId;
    if (name === "removeleaderboard") {
      if (await db.get(key)) {
        await interaction.editReply("ℹ️ العضو " + await formatDiscordMemberLabel(userId) + " مستبعد بالفعل من الـ Leaderboard.");
        return true;
      }
      await db.set(key, true);
    } else {
      if (!(await db.get(key))) {
        await interaction.editReply("ℹ️ العضو مش مستبعد من الـ Leaderboard.");
        return true;
      }
      await db.delete(key);
    }
    await refreshLeaderboardMessages(true).catch(error => console.error("Leaderboard refresh after visibility change failed:", error));
    await interaction.editReply(
      (name === "removeleaderboard" ? "✅ تم إخفاء " : "✅ تم إرجاع ") +
      await formatDiscordMemberLabel(userId) + (name === "removeleaderboard" ? " من الـ Leaderboard. ساعات الحضور محفوظة." : " للـ Leaderboard.")
    );
    return true;
  }

  if (name === "removeattendance" || name === "restoreattendance") {
    const key = "attendanceHidden_" + userId;
    if (name === "removeattendance") {
      if (await db.get(key)) {
        await interaction.editReply("ℹ️ العضو مخفي بالفعل من لوحة IN/OUT.");
        return true;
      }
      await db.set(key, true);
    } else {
      if (!(await db.get(key))) {
        await interaction.editReply("ℹ️ العضو مش مخفي من لوحة IN/OUT.");
        return true;
      }
      await db.delete(key);
    }
    await updateBoard();
    await interaction.editReply(
      (name === "removeattendance" ? "✅ تم إخفاء " : "✅ تم إظهار ") +
      await formatDiscordMemberLabel(userId) +
      (name === "removeattendance" ? " من لوحة الحضور. حالة الشيفت وساعات الحضور محفوظة." : " في لوحة الحضور.")
    );
    return true;
  }

  if (name === "unlinkkick") {
    const username = await db.get("kickModeratorUsernameByDiscord_" + userId);
    if (!username) {
      await interaction.editReply("ℹ️ العضو ده مش مربوط بحساب Kick حاليًا.");
      return true;
    }

    const normalized = normalizeKickUsername(username);
    const kickId = await db.get("kickModeratorDiscord_" + userId);
    const statsRecords = (await db.all()).filter(item =>
      item.id.startsWith("moderationStats_") &&
      normalizeKickUsername(item.value?.moderatorUsername) === normalized
    );
    const historicalKickId = kickId || (statsRecords[0]
      ? statsRecords[0].id.slice("moderationStats_".length)
      : null);
    if (historicalKickId) {
      await db.set("historicalModerationKickId_" + userId, String(historicalKickId));
    }

    await db.delete("kickModeratorByUsername_" + normalized);
    await db.delete("kickModeratorUsernameByDiscord_" + userId);
    await db.delete("kickModeratorDisplayUsername_" + userId);
    await db.delete("kickModeratorRegistered_" + userId);
    await db.delete("kickModeratorDiscord_" + userId);

    // Keep every historical moderation counter and last action; only remove
    // the Discord association from the preserved Kick statistics records.
    for (const record of statsRecords) {
      const stats = { ...(record.value || {}) };
      delete stats.discordUserId;
      await db.set(record.id, stats);
    }
    if (kickId) {
      const statsKey = "moderationStats_" + String(kickId);
      const stats = await db.get(statsKey);
      if (stats) {
        delete stats.discordUserId;
        await db.set(statsKey, stats);
      }
    }

    await updateBoard().catch(error => console.error("Attendance board refresh after Kick unlink failed:", error));
    await refreshLeaderboardMessages(true).catch(error => console.error("Leaderboard refresh after Kick unlink failed:", error));
    await refreshTotalActionMessages().catch(error => console.error("Total Action refresh after Kick unlink failed:", error));
    await interaction.editReply(
      "✅ تم إلغاء تسجيل **" + safeLogText(username, 40) + "** وفك ربطه بحساب Discord " +
      "<@" + userId + ">.\nساعات الحضور والغيابات وإحصائيات الـ Moderation القديمة محفوظة ولم يتم حذفها."
    );
    console.log("Kick account unlinked without deleting history:", { moderatorId: interaction.user.id, discordId: userId, kickUsername: normalized });
    return true;
  }

  return false;
}

async function handleStaffCommand(interaction) {
  const name = interaction.commandName;
  if (!["modstats", "time", "addtime", "removetime", "absence", "absences", "addabsence", "removeabsence", "removeallabsence"].includes(name)) return false;
  if (name === "absences" || (name === "absence" && !interaction.options.getUser("member"))) {
    await interaction.deferReply({ ephemeral: true });
    const records = (await db.all())
      .filter(item => item.id.startsWith("streamAbsenceCount_"))
      .map(item => ({ userId: item.id.slice("streamAbsenceCount_".length), count: Math.max(0, Number(item.value) || 0) }))
      .filter(item => item.count > 0)
      .sort((a, b) => b.count - a.count || a.userId.localeCompare(b.userId));
    if (!records.length) {
      await interaction.editReply("✅ مفيش أي أعضاء مسجل عليهم غيابات حاليًا.");
      return true;
    }
    const lines = await Promise.all(records.map(async (item, index) =>
      "**" + (index + 1) + ".** " + await formatDiscordMemberLabel(item.userId) + " — **" + item.count + "** غياب"
    ));
    const embeds = [];
    for (let offset = 0; offset < lines.length; offset += 25) {
      embeds.push(new EmbedBuilder()
        .setColor(0x8b0000)
        .setTitle("📋 جميع الأعضاء المسجل عليهم غيابات")
        .setDescription(lines.slice(offset, offset + 25).join("\n"))
        .setFooter({ text: "إجمالي الأعضاء: " + records.length + " • الصفحة " + (Math.floor(offset / 25) + 1) + "/" + Math.ceil(lines.length / 25) }));
    }
    await interaction.editReply({ embeds: embeds.slice(0, 10), allowedMentions: { parse: [] } });
    for (let offset = 10; offset < embeds.length; offset += 10) {
      await interaction.followUp({ embeds: embeds.slice(offset, offset + 10), ephemeral: true, allowedMentions: { parse: [] } });
    }
    return true;
  }
  if (name === "removeallabsence") {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: "❌ الأمر ده محتاج صلاحية Manage Server.", ephemeral: true });
      return true;
    }
    await interaction.deferReply({ ephemeral: true });
    const absenceKeys = (await db.all()).filter(item => item.id.startsWith("streamAbsenceCount_"));
    await Promise.all(absenceKeys.map(item => db.set(item.id, 0)));
    await interaction.editReply({
      content: "✅ تم تصفير جميع الغيابات بنجاح.\n**عدد سجلات الأعضاء اللي اتصفّرت:** " + absenceKeys.length,
      allowedMentions: { parse: [] }
    });
    console.log("All absence counters reset:", { moderatorId: interaction.user.id, affected: absenceKeys.length });
    return true;
  }
  const member = interaction.options.getUser("member", true);
  const userId = member.id;
  if (name === "modstats") {
    await interaction.deferReply({ ephemeral: true });
    const kickModeratorId = await db.get("kickModeratorDiscord_" + userId) ||
      await db.get("historicalModerationKickId_" + userId);
    const stats = kickModeratorId
      ? await db.get("moderationStats_" + String(kickModeratorId)) || { ban: 0, timeout: 0, kick: 0 }
      : await db.get("moderationStats_" + userId) || { ban: 0, timeout: 0, kick: 0 };
    const linkedKickUsername = await getKickDisplayUsername(userId);
    const embed = new EmbedBuilder().setColor(0x8b0000).setTitle("📊 Moderation Stats • " + member.username + (linkedKickUsername ? " (" + linkedKickUsername + ")" : ""))
      .addFields(
        { name: "Bans", value: String(Number(stats.ban) || 0), inline: true },
        { name: "Timeouts", value: String(Number(stats.timeout) || 0), inline: true },
        { name: "Kicks", value: String(Number(stats.kick) || 0) + " (غير متاح رصدها تلقائيًا من أحداث Kick الحالية)", inline: false }
      );
    if (stats.lastAction) embed.addFields({ name: "آخر إجراء", value: stats.lastAction.type.toUpperCase() + " • " + new Date(stats.lastAction.at).toLocaleString("en-GB", { timeZone: "Africa/Cairo" }) });
    await interaction.editReply({ embeds: [embed] });
    return true;
  }
  if (name === "time") {
    await interaction.deferReply({ ephemeral: true });
    const ms = await getMemberWorkMs(userId);
    const embed = new EmbedBuilder().setColor(0x8b0000).setTitle("⏱️ Staff Work Time")
      .setDescription("**العضو:** " + await formatDiscordMemberLabel(userId) + "\n**إجمالي الوقت:** " + formatWorkDuration(ms));
    await interaction.editReply({ embeds: [embed] });
    return true;
  }
  if (name === "absence") {
    await interaction.deferReply({ ephemeral: true });
    const count = Math.max(0, Number(await db.get("streamAbsenceCount_" + userId)) || 0);
    const embed = new EmbedBuilder().setColor(0x8b0000).setTitle("📋 سجل غيابات العضو")
      .setDescription("**العضو:** " + await formatDiscordMemberLabel(userId) + "\n**إجمالي مرات الغياب:** **" + count + "**");
    await interaction.editReply({ embeds: [embed] });
    return true;
  }
  if (name === "addabsence" || name === "removeabsence") {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: "❌ الأمر ده محتاج صلاحية Manage Server.", ephemeral: true });
      return true;
    }
    const amount = interaction.options.getInteger("amount", true);
    if (!Number.isInteger(amount) || amount < 1 || amount > 10000) {
      await interaction.reply({ content: "❌ العدد لازم يكون من 1 إلى 10000.", ephemeral: true });
      return true;
    }
    await interaction.deferReply({ ephemeral: true });
    const key = "streamAbsenceCount_" + userId;
    const current = Math.max(0, Number(await db.get(key)) || 0);

    // Do not silently accept a deduction when the member has no absences,
    // or when the requested amount is greater than their current balance.
    if (name === "removeabsence" && current === 0) {
      await interaction.editReply({
        content: "⚠️ العضو " + await formatDiscordMemberLabel(userId) + " معندوش غيابات حاليًا، مفيش حاجة تتخصم.",
        allowedMentions: { parse: [] }
      });
      return true;
    }
    if (name === "removeabsence" && amount > current) {
      await interaction.editReply({
        content: "⚠️ العضو " + await formatDiscordMemberLabel(userId) + " عنده **" + current + "** غياب بس، ومينفعش تخصم **" + amount + "**. مفيش أي تعديل اتعمل.",
        allowedMentions: { parse: [] }
      });
      return true;
    }

    const next = name === "addabsence" ? current + amount : current - amount;
    await db.set(key, next);
    await interaction.editReply({
      content: (name === "addabsence" ? "✅ تمت إضافة " + amount + " غياب للعضو " : "✅ تم خصم " + amount + " غياب من العضو ") +
        await formatDiscordMemberLabel(userId) + ".\n**الغياب قبل التعديل:** " + current + "\n**الغياب بعد التعديل:** " + next,
      allowedMentions: { parse: [] }
    });
    console.log("Manual absence adjustment:", { moderatorId: interaction.user.id, memberId: userId, action: name, amount, previous: current, next });
    return true;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ content: "❌ الأمر ده محتاج صلاحية Manage Server.", ephemeral: true });
    return true;
  }
  const rawDuration = interaction.options.getString("duration", true);
  const amount = parseWorkDuration(rawDuration);
  if (!amount || amount > 3650 * 86400000) {
    await interaction.reply({ content: "❌ صيغة الوقت غير صحيحة. استخدم مثلًا: 30m أو 2h أو 1d12h.", ephemeral: true });
    return true;
  }
  const currentTotal = await getMemberWorkMs(userId);
  const nextTotal = name === "addtime" ? currentTotal + amount : Math.max(0, currentTotal - amount);
  const storedTotal = Number(await db.get("totalWorkMs_" + userId)) || 0;
  const status = await db.get("status_" + userId);
  const shiftStart = Number(await db.get("shiftStart_" + userId)) || 0;
  const breakStart = Number(await db.get("breakStart_" + userId)) || 0;
  const activeContribution = Math.max(0, currentTotal - storedTotal);
  if (nextTotal >= activeContribution) {
    await db.set("totalWorkMs_" + userId, nextTotal - activeContribution);
  } else {
    await db.set("totalWorkMs_" + userId, 0);
    if (status === "working" && shiftStart) await db.set("shiftStart_" + userId, Date.now() - nextTotal);
    else if (status === "break" && breakStart) await db.set("shiftStart_" + userId, breakStart - nextTotal);
  }
  await updateBoard().catch(error => console.error("Attendance board update after manual time adjustment failed:", error));
  await interaction.reply({
    content: (name === "addtime" ? "✅ تمت إضافة " : "✅ تم خصم ") + formatWorkDuration(amount) + " " + (name === "addtime" ? "للعضو " : "من العضو ") + await formatDiscordMemberLabel(userId) + "." + "\n**الإجمالي الجديد:** " + formatWorkDuration(await getMemberWorkMs(userId)),
    ephemeral: true
  });
  return true;
}


async function getKickDisplayUsername(discordId) {
  if (!discordId) return null;
  const display = await db.get("kickModeratorDisplayUsername_" + String(discordId)).catch(() => null);
  const stored = await db.get("kickModeratorUsernameByDiscord_" + String(discordId)).catch(() => null);
  const username = String(display || stored || "").trim();
  return username ? safeLogText(username, 40) : null;
}

async function formatDiscordMemberLabel(discordId) {
  const mention = "<@" + String(discordId) + ">";
  const kickUsername = await getKickDisplayUsername(discordId);
  return kickUsername ? mention + " (**" + kickUsername + "**)" : mention;
}

async function getRegisteredDiscordIdByKickUsername(username) {
  const normalized = normalizeKickUsername(username);
  if (!normalized) return null;
  const discordId = await db.get("kickModeratorByUsername_" + normalized).catch(() => null);
  return discordId ? String(discordId) : null;
}

function cleanKickUsername(value) {
  let username = String(value || "").trim().replace(/^@/, "");
  username = username.replace(/^https?:\/\//i, "");
  username = username.replace(/^(www\.)?kick\.com\//i, "");
  return username.replace(/\/$/, "");
}
function normalizeKickUsername(value) {
  return cleanKickUsername(value).toLowerCase();
}

async function buildTotalActionEmbed() {
  const all = await db.all();
  const moderators = all
    .filter(item => item.id.startsWith("moderationStats_"))
    .map(item => ({ kickId: item.id.slice("moderationStats_".length), stats: item.value || {} }))
    .sort((a, b) => (Number(b.stats.ban) + Number(b.stats.timeout)) - (Number(a.stats.ban) + Number(a.stats.timeout)));

  const totalBans = moderators.reduce((sum, item) => sum + (Number(item.stats.ban) || 0), 0);
  const totalTimeouts = moderators.reduce((sum, item) => sum + (Number(item.stats.timeout) || 0), 0);
  const rows = await Promise.all(moderators.map(async (item, index) => {
    const label = item.stats.discordUserId
      ? await formatDiscordMemberLabel(item.stats.discordUserId)
      : safeLogText(item.stats.moderatorUsername || ("Kick ID " + item.kickId), 80);
    return (index + 1) + ". " + label + " — 🔨 **" + (Number(item.stats.ban) || 0) + "** Bans | ⏱️ **" + (Number(item.stats.timeout) || 0) + "** Timeouts";
  }));
  const description = rows.length ? rows.slice(0, 35).join("\n") : "لسه مفيش عقوبات مسجلة.";
  return new EmbedBuilder()
    .setColor(0x8b0000)
    .setTitle("📊 Total Moderation Actions")
    .setDescription(description.slice(0, 4000))
    .addFields(
      { name: "إجمالي الـ Bans", value: String(totalBans), inline: true },
      { name: "إجمالي الـ Timeouts", value: String(totalTimeouts), inline: true },
      { name: "إجمالي العقوبات", value: String(totalBans + totalTimeouts), inline: true }
    )
    .setFooter({ text: "Auto update every 60 seconds" })
    .setTimestamp();
}

async function getRegisteredKickUsers() {
  const all = await db.all();
  const records = all.filter(item => item.id.startsWith("kickModeratorUsernameByDiscord_"));
  const users = await Promise.all(records.map(async item => {
    const discordId = item.id.slice("kickModeratorUsernameByDiscord_".length);
    const username = String(item.value || "");
    const displayUsername = await db.get("kickModeratorDisplayUsername_" + discordId).catch(() => null);
    return { discordId, username: displayUsername || username };
  }));
  return users.sort((a, b) => String(a.username).localeCompare(String(b.username), "en", { sensitivity: "base" }));
}

function buildRegisteredUsersEmbeds(users) {
  const lines = users.map((user, index) =>
    (index + 1) + ". <@" + user.discordId + "> — **" + safeLogText(user.username, 40) + "**"
  );
  if (!lines.length) {
    return [new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle("👥 Registered Kick Users")
      .setDescription("مفيش أي حسابات Kick متسجلة ومربوطة بحسابات Discord لسه.")
      .setFooter({ text: "Total linked accounts: 0" })
      .setTimestamp()];
  }

  // Discord allows up to 10 embeds per message. Split the full list across
  // embeds instead of silently hiding users after the first 4,000 characters.
  const chunks = [];
  let current = [];
  let currentLength = 0;
  for (const line of lines) {
    const addedLength = line.length + (current.length ? 1 : 0);
    if (currentLength + addedLength > 3900 && current.length) {
      chunks.push(current);
      current = [];
      currentLength = 0;
    }
    current.push(line);
    currentLength += line.length + (current.length > 1 ? 1 : 0);
  }
  if (current.length) chunks.push(current);

  return chunks.map((chunk, index) => {
    const embed = new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle(index === 0 ? "👥 Registered Kick Users" : "👥 Registered Kick Users (continued)")
      .setDescription(chunk.join("\n"))
      .setFooter({ text: "Total linked accounts: " + users.length + " • Part " + (index + 1) + "/" + Math.min(chunks.length, 10) })
      .setTimestamp();
    return embed;
  });
}


async function refreshTotalActionMessages() {
  const records = (await db.all()).filter(item => item.id.startsWith("totalActionMessage_"));
  if (!records.length) return;
  const embed = await buildTotalActionEmbed();
  for (const record of records) {
    const messageId = record.id.slice("totalActionMessage_".length);
    try {
      const channel = await client.channels.fetch(record.value?.channelId);
      if (!channel?.messages) throw new Error("Total Action channel is unavailable.");
      const message = await channel.messages.fetch(messageId);
      await message.edit({ embeds: [embed], allowedMentions: { parse: [] } });
    } catch (error) {
      if ([10003, 10008].includes(Number(error.code))) {
        await db.delete(record.id).catch(() => {});
      } else {
        console.error("Total Action refresh failed:", messageId, error.message);
      }
    }
  }
}

async function createRegistrationPanel(interaction) {
  const embed = new EmbedBuilder()
    .setColor(0x8b0000)
    .setTitle("📝 تسجيل مود Kick")
    .setDescription("اكتب يوزر Kick بتاعك زي ما هو بالظبط عشان نربطه بحساب Discord بتاعك.\nلو غيرت يوزرك بعد كده استخدم زر تغيير اليوزر.\nالتسجيل مرة واحدة فقط لكل حساب Discord.")
    .setFooter({ text: "Kick Moderator Registration" });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("kick_register_open")
      .setLabel("تسجيل كيك")
      .setEmoji({ id: "1529200674783629433", name: "Kick" })
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId("kick_change_username_open")
      .setLabel("تغيير اليوزر")
      .setEmoji("✏️")
      .setStyle(ButtonStyle.Secondary)
  );
  await interaction.reply({ embeds: [embed], components: [row] });
}

async function submitKickModeratorRegistration(interaction) {
  const usernameRaw = interaction.fields.getTextInputValue("kick_username");
  const displayUsername = cleanKickUsername(usernameRaw);
  const username = normalizeKickUsername(usernameRaw);
  if (!/^[a-zA-Z0-9_-]{1,25}$/.test(displayUsername)) {
    await interaction.reply({ content: "❌ اكتب يوزر Kick صحيح من غير رابط أو مسافات.", ephemeral: true });
    return;
  }

  const discordId = interaction.user.id;
  const existingKick = await db.get("kickModeratorUsernameByDiscord_" + discordId);
  const alreadyRegistered = await db.get("kickModeratorRegistered_" + discordId);
  if (existingKick || alreadyRegistered) {
    await interaction.reply({
      content: "⚠️ أنت سجلت حساب Kick قبل كده. لو غيرت اليوزر استخدم زر **تغيير اليوزر** بدل التسجيل من جديد.",
      ephemeral: true
    });
    return;
  }

  const existingOwner = await db.get("kickModeratorByUsername_" + username);
  if (existingOwner && String(existingOwner) !== discordId) {
    await interaction.reply({ content: "❌ يوزر Kick ده مربوط بالفعل بحساب Discord تاني. كلم الإدارة.", ephemeral: true });
    return;
  }

  await db.set("kickModeratorByUsername_" + username, discordId);
  await db.set("kickModeratorUsernameByDiscord_" + discordId, username);
  await db.set("kickModeratorDisplayUsername_" + discordId, displayUsername);
  await db.set("kickModeratorRegistered_" + discordId, true);

  const allStats = await db.all();
  for (const item of allStats) {
    if (!item.id.startsWith("moderationStats_")) continue;
    const stats = item.value || {};
    if (normalizeKickUsername(stats.moderatorUsername) !== username) continue;
    stats.discordUserId = discordId;
    stats.moderatorUsername = username;
    const kickId = item.id.slice("moderationStats_".length);
    await db.set(item.id, stats);
    await db.set("kickModeratorDiscord_" + discordId, kickId);
    await db.delete("historicalModerationKickId_" + discordId).catch(() => {});
  }

  await interaction.reply({
    content: "✅ تم تسجيل Kick بنجاح وربط **" + safeLogText(displayUsername, 40) + "** بحسابك في Discord: <@" + discordId + ">.",
    ephemeral: true,
    allowedMentions: { users: [discordId] }
  });
}

async function submitKickModeratorUsernameChange(interaction) {
  const usernameRaw = interaction.fields.getTextInputValue("kick_username");
  const displayUsername = cleanKickUsername(usernameRaw);
  const username = normalizeKickUsername(usernameRaw);
  if (!/^[a-zA-Z0-9_-]{1,25}$/.test(displayUsername)) {
    await interaction.reply({ content: "❌ اكتب يوزر Kick صحيح من غير رابط أو مسافات.", ephemeral: true });
    return;
  }

  const discordId = interaction.user.id;
  const oldUsername = await db.get("kickModeratorUsernameByDiscord_" + discordId);
  if (!oldUsername) {
    await interaction.reply({ content: "❌ أنت لسه مسجلتش حساب Kick. استخدم زر **تسجيل كيك** الأول.", ephemeral: true });
    return;
  }

  if (normalizeKickUsername(oldUsername) === username) {
    await interaction.reply({ content: "ℹ️ ده نفس اليوزر المسجل عندك بالفعل.", ephemeral: true });
    return;
  }

  const existingOwner = await db.get("kickModeratorByUsername_" + username);
  if (existingOwner && String(existingOwner) !== discordId) {
    await interaction.reply({ content: "❌ يوزر Kick ده مربوط بحساب Discord تاني بالفعل.", ephemeral: true });
    return;
  }

  await db.delete("kickModeratorByUsername_" + normalizeKickUsername(oldUsername));
  await db.set("kickModeratorByUsername_" + username, discordId);
  await db.set("kickModeratorUsernameByDiscord_" + discordId, username);
  await db.set("kickModeratorDisplayUsername_" + discordId, displayUsername);
  await db.set("kickModeratorRegistered_" + discordId, true);

  const kickId = await db.get("kickModeratorDiscord_" + discordId);
  if (kickId) {
    const statsKey = "moderationStats_" + String(kickId);
    const stats = await db.get(statsKey);
    if (stats) {
      stats.moderatorUsername = username;
      stats.discordUserId = discordId;
      await db.set(statsKey, stats);
    }
  }

  await interaction.reply({
    content: "✅ تم تغيير يوزر Kick من **" + safeLogText(oldUsername, 40) + "** إلى **" + safeLogText(displayUsername, 40) + "** مع الاحتفاظ بإحصائياتك وربط حسابك: <@" + discordId + ">.",
    ephemeral: true,
    allowedMentions: { users: [discordId] }
  });
}

// ================= BUTTON INTERACTIONS =================

function responseEmbed(title, description, color) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setTimestamp();
}

// Track vacation-role grants during a live stream. A later role removal must not
// erase the fact that the moderator was on vacation during this stream.
client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
  try {
    const hadVacationRole = oldMember.roles.cache.has(VACATION_ROLE_ID);
    const hasVacationRole = newMember.roles.cache.has(VACATION_ROLE_ID);
    if (hadVacationRole || !hasVacationRole) return;

    const session = await db.get("activeStreamSession").catch(() => null);
    if (!session) return;
    const discordId = String(newMember.id);
    const expected = (session.expected || []).some(person => String(person.discordId) === discordId);
    if (!expected) return;

    session.vacations = session.vacations || {};
    if (!session.vacations[discordId]) {
      session.vacations[discordId] = {
        grantedAt: Date.now(),
        roleId: VACATION_ROLE_ID
      };
      await db.set("activeStreamSession", session);
      console.log("Vacation role granted during active stream:", discordId, session.streamId);
    }
  } catch (error) {
    console.error("Could not track mid-stream vacation role:", error);
  }
});

client.on(Events.InteractionCreate, async interaction => {
  // All slash commands are restricted to the configured staff role.
  if (interaction.isChatInputCommand()) {
    const roles = interaction.member?.roles;
    const hasCommandRole = interaction.inGuild() && (
      Boolean(roles?.cache?.has?.(REQUIRED_COMMAND_ROLE_ID)) ||
      (Array.isArray(roles) && roles.includes(REQUIRED_COMMAND_ROLE_ID))
    );
    if (!hasCommandRole) {
      await interaction.reply({
        content: "❌ مش معاك الرتبة المطلوبة لاستخدام أوامر البوت.",
        ephemeral: true
      }).catch(() => {});
      return;
    }
  }

  if (interaction.isChatInputCommand() && ["removeleaderboard", "restoreleaderboard", "removeattendance", "restoreattendance", "unlinkkick"].includes(interaction.commandName)) {
    try { await handleAdminRemovalCommand(interaction); }
    catch (error) {
      console.error("Admin removal command failed:", error);
      const reply = { content: "❌ حصل خطأ أثناء تنفيذ أمر الإدارة.", ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
      else await interaction.reply(reply).catch(() => {});
    }
    return;
  }
  if (interaction.isChatInputCommand() && interaction.commandName === "users") {
    try {
      await interaction.deferReply({ ephemeral: true });
      const users = await getRegisteredKickUsers();
      const embeds = buildRegisteredUsersEmbeds(users);
      // Discord accepts at most 10 embeds per message. Send additional
      // embed batches as follow-ups, always without any buttons.
      await interaction.editReply({
        embeds: embeds.slice(0, 10),
        components: [],
        allowedMentions: { parse: [] }
      });
      for (let offset = 10; offset < embeds.length; offset += 10) {
        await interaction.followUp({
          embeds: embeds.slice(offset, offset + 10),
          components: [],
          ephemeral: true,
          allowedMentions: { parse: [] }
        });
      }
      console.log("Users command sent full list without pagination buttons:", {
        count: users.length,
        embeds: embeds.length,
        components: 0
      });
    } catch (error) {
      console.error("Registered users command failed:", error);
      const reply = { content: "❌ مقدرتش أجيب قائمة الحسابات المسجلة.", ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
      else await interaction.reply(reply).catch(() => {});
    }
    return;
  }
  if (interaction.isChatInputCommand() && interaction.commandName === "leaderboard") {
    try {
      await interaction.deferReply({ephemeral:true});
      const channel=await client.channels.fetch(LEADERBOARD_CHANNEL_ID);
      if(!channel || typeof channel.send!=="function" || !channel.isTextBased()) throw new Error("Leaderboard destination is not a sendable text channel: "+LEADERBOARD_CHANNEL_ID);
      const entries=await getLeaderboardEntries();
      const payload={embeds:[await buildLeaderboardEmbed(entries)],components:[],allowedMentions:{parse:[]}};
      let message=await findRecentLeaderboardMessage(channel);
      if(message) await message.edit(payload); else message=await channel.send(payload);
      await saveLeaderboardTracking(message,0);
      await pruneOldLeaderboardTracking(message.id);
      await interaction.editReply("✅ تم إرسال الـ Leaderboard بنجاح.");
      console.log("Leaderboard command completed:",{messageId:message.id,channelId:message.channelId,entries:entries.length});
    } catch(error) {
      console.error("Leaderboard command failed:",error);
      const response="❌ مقدرتش أرسل الـ Leaderboard. راجع صلاحيات الروم والـ Deploy Logs.";
      if(interaction.deferred||interaction.replied) await interaction.editReply(response).catch(()=>{});
      else await interaction.reply({content:response,ephemeral:true}).catch(()=>{});
    }
    return;
  }
  if (interaction.isChatInputCommand() && interaction.commandName === "register") {
    try { await createRegistrationPanel(interaction); }
    catch (error) { console.error("Registration panel failed:", error); await interaction.reply({ content: "❌ مقدرتش أنشئ رسالة التسجيل.", ephemeral: true }).catch(() => {}); }
    return;
  }
  if (interaction.isChatInputCommand() && (interaction.commandName === "totalaction" || (interaction.commandName === "total" && interaction.options.getSubcommand() === "action"))) {
    try {
      await interaction.deferReply();
      const embed = await buildTotalActionEmbed();
      const message = await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
      await db.set("totalActionMessage_" + message.id, { channelId: message.channelId });
    } catch (error) {
      console.error("Total Action command failed:", error);
      const reply = { content: "❌ مقدرتش أجهز Total Action.", ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
      else await interaction.reply(reply).catch(() => {});
    }
    return;
  }
  if (interaction.isModalSubmit() && interaction.customId === "kick_register_modal") {
    try { await submitKickModeratorRegistration(interaction); }
    catch (error) { console.error("Kick registration failed:", error); await interaction.reply({ content: "❌ حصل خطأ أثناء تسجيل حساب Kick.", ephemeral: true }).catch(() => {}); }
    return;
  }
  if (interaction.isModalSubmit() && interaction.customId === "kick_change_username_modal") {
    try { await submitKickModeratorUsernameChange(interaction); }
    catch (error) { console.error("Kick username change failed:", error); await interaction.reply({ content: "❌ حصل خطأ أثناء تغيير يوزر Kick.", ephemeral: true }).catch(() => {}); }
    return;
  }
  if (interaction.isButton() && (interaction.customId === "kick_register_open" || interaction.customId === "kick_change_username_open")) {
    const isChange = interaction.customId === "kick_change_username_open";
    const modal = new ModalBuilder()
      .setCustomId(isChange ? "kick_change_username_modal" : "kick_register_modal")
      .setTitle(isChange ? "تغيير يوزر Kick" : "تسجيل حساب Kick");
    const input = new TextInputBuilder()
      .setCustomId("kick_username")
      .setLabel("Kick Username")
      .setPlaceholder("اكتب اليوزر زي ما هو على Kick")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(25);
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }
  if (interaction.isChatInputCommand() && ["modstats", "time", "addtime", "removetime", "absence", "absences", "addabsence", "removeabsence", "removeallabsence"].includes(interaction.commandName)) {
    try { await handleStaffCommand(interaction); }
    catch (error) {
      console.error("Staff command failed:", error);
      const reply = { content: "❌ حصل خطأ أثناء تنفيذ الأمر.", ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
      else await interaction.reply(reply).catch(() => {});
    }
    return;
  }
  if (!interaction.isButton()) return;
  const validButtons = [
    "attendance_clock_in",
    "attendance_clock_out",
    "attendance_break"
  ];

  if (!validButtons.includes(interaction.customId)) return;

  await interaction.deferReply({ ephemeral: true });

  try {
    const live = await refreshKickStatus();

    if (!live) {
      return interaction.editReply({
        embeds: [
          responseEmbed(
            "🔴 اللايف مقفول",
            "أزرار الحضور بتشتغل وقت ما قناة Kick تكون Live فقط.",
            0xe74c3c
          )
        ]
      });
    }

    const userId = interaction.user.id;
    if (attendanceActionLocks.has(userId)) {
      return interaction.editReply({
        embeds: [responseEmbed("⏳ جاري تحديث حالتك", "استنى لحظة وجرب تاني.", 0xf1c40f)]
      });
    }
    attendanceActionLocks.add(userId);
    try {
    const status = await db.get("status_" + userId) || "off";
    const now = Date.now();

    // CLOCK IN
    if (interaction.customId === "attendance_clock_in") {
      if(status==="working")return interaction.editReply({embeds:[responseEmbed("⚠️ أنت مسجل بالفعل","أنت داخل الشيفت بالفعل.",0xf1c40f)]});
      if(status==="break"){
        const bs=Number(await db.get("breakStart_"+userId))||now,ss=Number(await db.get("shiftStart_"+userId))||now;
        await finishStreamBreakEvent(userId,now,"manual_resume");
        await db.set("shiftStart_"+userId,ss+Math.max(0,now-bs));await db.set("status_"+userId,"working");await db.delete("breakStart_"+userId);await db.delete("breakDeadline_"+userId);await recordStreamAttendanceEvent(userId,"in",now);await updateBoard();
        return interaction.editReply({embeds:[responseEmbed("▶️ رجعت للشيفت","تم إنهاء الـ Break واستكمال وقت الشغل.",0x2ecc71)]});
      }
      await db.set("status_" + userId, "working");
      await db.set("shiftStart_" + userId, now);
      await db.delete("breakStart_" + userId);
      await recordStreamAttendanceEvent(userId, "in", now);

      await updateBoard();

      const liveUrl = "https://kick.com/" + KICK_USERNAME;

      return interaction.editReply({
        embeds: [
          responseEmbed(
            "✅ تم تسجيل دخولك بنجاح!",
            "يلا على اللايف!\n[اضغط هنا للدخول إلى البث](" + liveUrl + ")",
            0x2ecc71
          )
        ]
      });
    }

    // CLOCK OUT
    if (interaction.customId === "attendance_clock_out") {
      if (status !== "working" && status !== "break") {
        return interaction.editReply({
          embeds: [
            responseEmbed(
              "⚠️ أنت مش داخل شيفت",
              "لازم تعمل Clock In الأول.",
              0xf1c40f
            )
          ]
        });
      }

      await closeAttendanceSession(userId, "manual_clock_out");
      await updateBoard();

      return interaction.editReply({
        embeds: [
          responseEmbed(
            "📤 تم تسجيل خروجك",
            "تم تحويل حالتك إلى OUT بنجاح.",
            0xe74c3c
          )
        ]
      });
    }

    // BREAK TOGGLE
    if (interaction.customId === "attendance_break") {
      if (status === "off") {
        return interaction.editReply({
          embeds: [
            responseEmbed(
              "⚠️ مش داخل شيفت",
              "اعمل Clock In الأول عشان تقدر تبدأ Break.",
              0xf1c40f
            )
          ]
        });
      }

      if (status === "working") {
        await ensureStreamSession(currentLiveStreamData);
        const breakState = await startStreamBreakEvent(userId, now);
        if (!breakState.allowed) {
          return interaction.editReply({
            embeds: [responseEmbed(
              "⛔ وصلت للحد الأقصى",
              "استخدمت **3 فترات Break** خلال الستريم الحالي. مش متاح تبدأ Break تاني في نفس الستريم.",
              0xe74c3c
            )]
          });
        }
        const deadline = now + BREAK_DURATION_MS;
        await db.set("status_" + userId, "break");
        await db.set("breakStart_" + userId, now);
        await db.set("breakDeadline_" + userId, deadline);

        await updateBoard();

        return interaction.editReply({
          embeds: [
            responseEmbed(
              "☕ بدأت فترة الـ Break",
              "معاك **10 دقايق**. بعد انتهاء الوقت هتتحول تلقائيًا إلى Clock Out.\n**المتبقي من فترات البريك:** " + (MAX_BREAKS_PER_STREAM - breakState.count) + " من " + MAX_BREAKS_PER_STREAM,
              0xf1c40f
            )
          ]
        });
      }

      if (status === "break") {
        const bs=Number(await db.get("breakStart_"+userId))||now,ss=Number(await db.get("shiftStart_"+userId))||now;
        await finishStreamBreakEvent(userId, now, "manual_resume");
        await db.set("shiftStart_"+userId,ss+Math.max(0,now-bs));
        await db.set("status_" + userId, "working");
        await db.delete("breakStart_" + userId);
        await db.delete("breakDeadline_" + userId);

        await updateBoard();

        return interaction.editReply({
          embeds: [
            responseEmbed(
              "▶️ انتهت فترة الـ Break",
              "رجعت للشيفت تاني. وقت البريك مش بيتحسب من ساعات العمل.",
              0x2ecc71
            )
          ]
        });
      }
    }
    } finally {
      attendanceActionLocks.delete(userId);
    }
  } catch (error) {
    console.error("Button interaction error:", error);

    return interaction.editReply({
      embeds: [
        responseEmbed(
          "❌ حصل خطأ",
          "مقدرتش أتأكد من حالة اللايف أو أسجل العملية. حاول تاني بعد شوية.",
          0xe74c3c
        )
      ]
    }).catch(() => {});
  }
});

async function registerLeaderboardCommand(){
  const commands = [
    new SlashCommandBuilder().setName("leaderboard").setDescription("Show the full staff attendance leaderboard"),
    new SlashCommandBuilder().setName("users").setDescription("List all Discord users linked to Kick accounts"),
    new SlashCommandBuilder().setName("removeleaderboard").setDescription("Hide a member from the attendance leaderboard").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)),
    new SlashCommandBuilder().setName("restoreleaderboard").setDescription("Restore a member to the attendance leaderboard").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)),
    new SlashCommandBuilder().setName("removeattendance").setDescription("Hide a member from the IN/OUT attendance panel").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)),
    new SlashCommandBuilder().setName("restoreattendance").setDescription("Restore a member to the IN/OUT attendance panel").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)),
    new SlashCommandBuilder().setName("unlinkkick").setDescription("Unlink a member's Kick account from Discord without deleting history").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)),
    new SlashCommandBuilder().setName("total").setDescription("Total moderation statistics").addSubcommand(sub => sub.setName("action").setDescription("Show total bans and timeouts for all Kick moderators")),
    new SlashCommandBuilder().setName("register").setDescription("Post the Kick moderator registration panel"),
    new SlashCommandBuilder().setName("modstats").setDescription("View a member's moderation statistics").addUserOption(o => o.setName("member").setDescription("Member to inspect").setRequired(true)),
    new SlashCommandBuilder().setName("time").setDescription("View a member's total work time").addUserOption(o => o.setName("member").setDescription("Member to inspect").setRequired(true)),
    new SlashCommandBuilder().setName("addtime").setDescription("Add work time to a member (Manage Server)").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)).addStringOption(o => o.setName("duration").setDescription("Examples: 30m, 2h, 1d12h").setRequired(true)),
    new SlashCommandBuilder().setName("removetime").setDescription("Remove work time from a member (Manage Server)").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)).addStringOption(o => o.setName("duration").setDescription("Examples: 30m, 2h, 1d12h").setRequired(true)),
    new SlashCommandBuilder().setName("absence").setDescription("View all absences, or inspect one member").addUserOption(o => o.setName("member").setDescription("Optional member to inspect").setRequired(false)),
    new SlashCommandBuilder().setName("absences").setDescription("List all members with recorded absences"),
    new SlashCommandBuilder().setName("addabsence").setDescription("Add absences to a member (Manage Server)").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)).addIntegerOption(o => o.setName("amount").setDescription("Number of absences to add").setMinValue(1).setMaxValue(10000).setRequired(true)),
    new SlashCommandBuilder().setName("removeabsence").setDescription("Remove absences from a member (Manage Server)").addUserOption(o => o.setName("member").setDescription("Member").setRequired(true)).addIntegerOption(o => o.setName("amount").setDescription("Number of absences to remove").setMinValue(1).setMaxValue(10000).setRequired(true)),
    new SlashCommandBuilder().setName("removeallabsence").setDescription("Reset all members' absence counts (Manage Server)")
  ].map(command => command.toJSON());
  for(const guild of client.guilds.cache.values()){
    try {
      const existing = await guild.commands.fetch();
      for (const command of commands) {
        const old = existing.find(item => item.name === command.name);
        if (old) await old.edit(command);
        else await guild.commands.create(command);
      }
    } catch(error) {
      console.warn("Could not register slash commands in guild "+guild.id+":",error.message);
    }
  }
}

// ================= READY =================

client.once(Events.ClientReady, async readyClient => {
  console.log("Logged in as " + readyClient.user.tag);

  try {
    await db.init();
  } catch (error) {
    console.error("Supabase database initialization failed:", error);
    process.exit(1);
    return;
  }

  startKickWebhookServer();

  // Create or restore the IN/OUT attendance panel immediately after database startup.
  // Do this before leaderboard restoration and slash-command registration so those
  // operations cannot prevent the attendance panel from appearing.
  console.log("Starting attendance panel restore...");
  try {
    await createOrUpdatePanel();
  } catch (error) {
    console.error("Attendance panel could not be created yet:", error);
    console.error("The bot will retry creating the panel automatically.");
  }

  // Restore the single canonical leaderboard before starting timers.
  try {
    await restoreLeaderboardMessages();
  } catch (error) {
    console.error("Could not restore saved leaderboard messages:", error);
  }

  await registerLeaderboardCommand();

  try {
    await refreshKickStatus();
  } catch (error) {
    console.error("Initial Kick status check failed:", error.message);
  }

  setInterval(async()=>{
    try{await refreshKickStatus();}catch(error){console.error("Kick status check failed:",error.message);}
    if(!statusMessage){try{await createOrUpdatePanel();}catch(error){console.error("Attendance panel retry failed:",error.message);}}
  },KICK_API_POLL_MS);

  // Refresh the leaderboard every 5 seconds so active work durations stay LIVE.
  setInterval(async()=>{
    try{
      await refreshLeaderboardMessages();
    }catch(error){
      console.error("Leaderboard auto-refresh cycle failed; will retry in 5 seconds:",error);
    }
  },5000);

  setInterval(async () => {
    try { await refreshTotalActionMessages(); }
    catch (error) { console.error("Total Action auto-refresh cycle failed:", error); }
  }, 60000);

  // Enforce the 10-minute break limit even after a bot restart.
  await checkExpiredBreaks();
  setInterval(checkExpiredBreaks, BREAK_EXPIRY_CHECK_MS);

  console.log("Leaderboard LIVE auto-refresh enabled: every 10 seconds.");
  console.log("Total Action auto-refresh enabled: every 60 seconds.");
  console.log("Attendance system startup completed.");
});

// ================= LOGIN =================

client.login(DISCORD_TOKEN);