require("dotenv").config();
const crypto = require("node:crypto");
const WebSocket = require("ws");
const { Client, GatewayIntentBits, EmbedBuilder } = require("discord.js");
const db = require("./database");

const TOKEN = process.env.TOKEN || process.env.DISCORD_TOKEN;
const KICK_USERNAME = String(process.env.KICK_USERNAME || process.env.KICK_CHANNEL || "")
  .trim().replace(/^@/, "").replace(/^https?:\/\/(www\.)?kick\.com\//i, "").replace(/\/$/, "");
const LOG_CHANNEL_ID = String(process.env.DELETED_LOG_CHANNEL_ID || "").trim().replace(/^["']|["']$/g, "");
const OVERRIDE_CHATROOM_ID = String(process.env.KICK_CHATROOM_ID || "").trim();

if (!TOKEN) throw new Error("Missing TOKEN/DISCORD_TOKEN for Kick deletion logger.");
if (!KICK_USERNAME) throw new Error("Missing KICK_USERNAME for Kick deletion logger.");
if (!LOG_CHANNEL_ID) throw new Error("Missing DELETED_LOG_CHANNEL_ID (Discord text channel ID).");

const discord = new Client({ intents: [GatewayIntentBits.Guilds] });
let socket = null;
let stopped = false;
let reconnectDelay = 3000;
let reconnectTimer = null;
let chatroomId = OVERRIDE_CHATROOM_ID;

function parseJson(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}
function clean(value, max = 900) {
  return String(value ?? "غير متاح")
    .replace(/@/g, "@\u200b")
    .replace(new RegExp(String.fromCharCode(96), "g"), "ˋ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .slice(0, max) || "غير متاح";
}
async function resolveChatroomId() {
  if (chatroomId) return chatroomId;
  const response = await fetch("https://kick.com/api/v2/channels/" + encodeURIComponent(KICK_USERNAME), {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0", Origin: "https://kick.com", Referer: "https://kick.com/" },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Kick chatroom lookup failed (HTTP " + response.status + "). Set KICK_CHATROOM_ID in Railway if Kick blocks the lookup.");
  const body = await response.json();
  const id = body?.chatroom?.id || body?.data?.chatroom?.id || body?.chatroom_id;
  if (!id) throw new Error("Kick channel response did not include chatroom.id. Set KICK_CHATROOM_ID in Railway.");
  chatroomId = String(id);
  console.log("Kick deletion logger resolved chatroom:", chatroomId);
  return chatroomId;
}
async function getRealtimeConnection(roomId, clientId) {
  const response = await fetch("https://web.kick.com/api/v1/realtime/channels/" + encodeURIComponent(roomId) + "/chat/connection", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: "https://kick.com", Referer: "https://kick.com/" },
    body: JSON.stringify({ client: { id: clientId, type: "web" }, capabilities: { accepted_providers: [{ provider: "centrifugo" }] } }),
    signal: AbortSignal.timeout(15000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Kick realtime connection negotiation failed (" + response.status + "): " + (result.message || "unknown error"));
  const connection = (result?.data?.connections || []).find(item => item.provider === "centrifugo");
  const url = connection?.credentials?.url;
  if (!url) throw new Error("Kick did not return a Centrifugo websocket URL.");
  return url;
}
async function getConnectionToken(clientId) {
  const response = await fetch("https://web.kick.com/api/v1/realtime/auth/connection", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: "https://kick.com", Referer: "https://kick.com/" },
    body: JSON.stringify({ client_id: clientId }),
    signal: AbortSignal.timeout(15000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Kick realtime token request failed (" + response.status + ").");
  const token = result?.data?.token || result?.token;
  if (!token) throw new Error("Kick realtime token response did not contain a token.");
  return token;
}
async function sendDeletedLog(messageId, deletion) {
  const saved = await db.get("kickChatMessage_" + messageId).catch(() => null) || {};
  const deletedAt = new Date();
  const embed = new EmbedBuilder().setColor(0xe74c3c).setTitle("🗑️ DELETED MESSAGE").addFields(
    { name: "صاحب الرسالة", value: "**" + clean(saved.username || "غير معروف", 150) + "**", inline: true },
    { name: "حذف بواسطة", value: clean(deletion.deletedByUsername || deletion.deleted_by_username || deletion.deleted_by || "غير متاح من حدث Kick", 150), inline: true },
    { name: "الرسالة المحذوفة", value: clean(saved.content || "نص الرسالة غير متاح (لم تكن محفوظة وقت الحذف).", 1000), inline: false },
    { name: "وقت إرسال الرسالة", value: saved.created_at ? "<t:" + Math.floor(new Date(saved.created_at).getTime() / 1000) + ":F>" : "غير متاح", inline: true },
    { name: "وقت الحذف", value: "<t:" + Math.floor(deletedAt.getTime() / 1000) + ":F>", inline: true },
    { name: "Message ID", value: clean(messageId, 100), inline: false }
  ).setFooter({ text: "Kick Moderation Logs" }).setTimestamp(deletedAt);
  const channel = await discord.channels.fetch(LOG_CHANNEL_ID);
  if (!channel?.isTextBased?.() || typeof channel.send !== "function") throw new Error("DELETED_LOG_CHANNEL_ID is not an accessible text channel.");
  await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
  await db.set("kickDeletedMessage_" + messageId, { deletedAt: deletedAt.toISOString(), messageId });
  console.log("Kick deleted-message log sent:", messageId);
}
async function handleKickEvent(raw) {
  const envelope = parseJson(raw);
  const publication = envelope?.push?.pub?.data ?? envelope?.pub?.data ?? envelope?.data ?? envelope;
  const decoded = parseJson(publication);
  const eventName = String(decoded?.event || decoded?.type || decoded?.name || "");
  // Kick realtime publications can wrap the actual payload in a JSON string.
  // Decode nested data before looking for message.id.
  let data = decoded?.data ?? decoded;
  for (let depth = 0; depth < 4; depth++) {
    const parsed = parseJson(data);
    if (parsed === data) break;
    data = parsed;
  }
  const message = data?.message || data?.deletedMessage || data?.deleted_message || data;
  if (/ChatMessageEvent|ChatMessageSentEvent/i.test(eventName)) {
    const id = message?.id || data?.id;
    if (!id) return;
    const sender = message?.sender || data?.sender || data?.user || {};
    await db.set("kickChatMessage_" + String(id), {
      id: String(id), username: String(sender.username || sender.slug || "غير معروف"),
      content: String(message?.content || message?.message || data?.content || ""),
      created_at: message?.created_at || data?.created_at || new Date().toISOString()
    });
    return;
  }
  if (/MessageDeletedEvent|ChatMessageDeletedEvent/i.test(eventName)) {
    const messageId =
      data?.message?.id ||
      data?.messageId ||
      data?.message_id ||
      data?.deletedMessage?.id ||
      data?.deleted_message?.id ||
      // Some Kick payload variants put the deleted message itself at the root.
      (data?.message ? null : data?.id);
    if (!messageId) {
      console.warn("Kick deletion event received without a message id:", JSON.stringify(data).slice(0, 500));
      return;
    }
    if (await db.get("kickDeletedMessage_" + String(messageId)).catch(() => false)) return;
    await sendDeletedLog(String(messageId), data);
  }
}
async function connect() {
  const roomId = await resolveChatroomId();
  const clientId = crypto.randomUUID();
  const [url, token] = await Promise.all([getRealtimeConnection(roomId, clientId), getConnectionToken(clientId)]);
  const wsUrl = new URL(url);
  wsUrl.searchParams.set("format", "json");
  socket = new WebSocket(wsUrl.toString(), { headers: { Origin: "https://kick.com", Referer: "https://kick.com/" }, handshakeTimeout: 15000 });
  let subscribed = false;
  socket.on("open", () => {
    socket.send(JSON.stringify({ connect: { token }, id: 1 }));
    console.log("Connected to Kick realtime websocket; authenticating.");
  });
  socket.on("message", async buffer => {
    let frame;
    try { frame = JSON.parse(buffer.toString()); } catch { return; }
    if (frame?.connect && !subscribed) {
      subscribed = true;
      socket.send(JSON.stringify({ subscribe: { channel: "chatrooms." + roomId + ".v2" }, id: 2 }));
      return;
    }
    if (frame?.subscribe) {
      if (frame.subscribe?.error) console.error("Kick chatroom subscription error:", frame.subscribe.error);
      else { reconnectDelay = 3000; console.log("Kick deletion logger subscribed to chatrooms." + roomId + ".v2"); }
      return;
    }
    if (frame?.push?.pub?.data) {
      try { await handleKickEvent(frame); }
      catch (error) { console.error("Kick chat event processing failed:", error.message); }
      return;
    }
    if (frame && Object.keys(frame).length === 0 && socket?.readyState === WebSocket.OPEN) socket.send("{}");
    if (frame?.ping && socket?.readyState === WebSocket.OPEN) socket.send("{}");
  });
  socket.on("error", error => console.error("Kick realtime websocket error:", error.message));
  socket.on("close", (code, reason) => {
    console.warn("Kick realtime websocket closed:", code, reason?.toString() || "");
    socket = null;
    scheduleReconnect();
  });
}
function scheduleReconnect() {
  if (stopped || reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(60000, reconnectDelay * 2);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try { await connect(); }
    catch (error) { console.error("Kick deletion logger reconnect failed:", error.message); scheduleReconnect(); }
  }, delay);
}
async function shutdown() {
  stopped = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (socket) { const current = socket; socket = null; current.removeAllListeners(); current.close(); }
  await discord.destroy();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
(async () => {
  await db.init();
  await discord.login(TOKEN);
  console.log("Kick deletion logger Discord client ready:", discord.user.tag);
  try { await connect(); }
  catch (error) { console.error("Kick deletion logger initial connection failed:", error.message); scheduleReconnect(); }
})();
