require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  Events,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder
} = require("discord.js");

const db = require("./database");

// ================= CONFIG =================

const DISCORD_TOKEN = process.env.TOKEN || process.env.DISCORD_TOKEN;
const SHIFT_CHANNEL_ID =
  process.env.SHIFT_CHANNEL_ID || "1503153290928717990";
const LIVE_ANNOUNCE_ROLE_ID = "1529144154045808843";
const LIVE_ANNOUNCE_ROLE_ID_2 = "1552071475643687073";

const KICK_USERNAME = (
  process.env.KICK_USERNAME ||
  process.env.KICK_CHANNEL ||
  ""
).trim().replace(/^@/, "").replace(/^https?:\/\/(www\.)?kick\.com\//i, "").replace(/\/$/, "");

const KICK_CLIENT_ID = process.env.KICK_CLIENT_ID;
const KICK_CLIENT_SECRET = process.env.KICK_CLIENT_SECRET;
// Check Kick live status every 5 seconds by default.
// Keep a 5-second floor to avoid excessive API polling.
const KICK_API_POLL_MS = Math.max(
  5000,
  Number(process.env.KICK_API_POLL_MS) || 5000
);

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
  intents: [GatewayIntentBits.Guilds]
});

let statusMessage = null;
let kickAccessToken = null;
let kickTokenExpiresAt = 0;
let kickLive = false;
let kickStatusKnown = false;
let kickCheckPromise = null;
let kickBroadcasterUserId = null;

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
  const token = await getKickAccessToken();

  const response = await fetch(url, {
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/json"
    }
  });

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
  return Array.isArray(liveResult.data) && liveResult.data.length > 0;
}

// ================= ATTENDANCE STATE =================

async function getAttendanceLists() {
  const all = await db.all();

  const lists = {
    working: [],
    off: [],
    break: []
  };

  for (const item of all) {
    if (!item.id.startsWith("status_")) continue;

    const userId = item.id.slice("status_".length);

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
  for(const x of all){
    if(x.id.startsWith("totalWorkMs_")) totals.set(x.id.slice(12),Number(x.value)||0);
    else if(x.id.startsWith("status_")) statuses.set(x.id.slice(7),x.value);
    else if(x.id.startsWith("shiftStart_")) starts.set(x.id.slice(11),Number(x.value)||0);
    else if(x.id.startsWith("breakStart_")) breaks.set(x.id.slice(11),Number(x.value)||0);
  }
  const ids=new Set([...totals.keys(),...statuses.keys()]), now=Date.now(), entries=[];
  for(const userId of ids){let ms=totals.get(userId)||0, st=starts.get(userId)||0, status=statuses.get(userId);
    if(status==="working"&&st) ms+=Math.max(0,now-st);
    else if(status==="break"&&st) ms+=Math.max(0,(breaks.get(userId)||now)-st);
    if(ms>0)entries.push({userId,milliseconds:ms});
  }
  return entries.sort((a,b)=>b.milliseconds-a.milliseconds);
}
function buildLeaderboardEmbed(entries,page){
  const size=10,pages=Math.max(1,Math.ceil(entries.length/size)),p=Math.min(Math.max(0,page),pages-1),slice=entries.slice(p*size,(p+1)*size);
  const desc=slice.length?slice.map((e,i)=>{const rank=p*size+i+1,medal=rank===1?"🥇":rank===2?"🥈":rank===3?"🥉":"**"+rank+".**";return medal+" <@"+e.userId+"> — **"+formatDuration(e.milliseconds)+"**";}).join("\n"):"لسه مفيش ساعات حضور مسجلة.";
  return new EmbedBuilder().setColor(0x8b0000).setTitle("🏆 Staff Attendance Leaderboard").setDescription(desc).setFooter({text:"Page "+(p+1)+" / "+pages+" • LIVE • Updates every 10 seconds"}).setTimestamp();
}
function buildLeaderboardButtons(page,count){const pages=Math.max(1,Math.ceil(count/10));return new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId("leaderboard_prev:"+page).setLabel("Previous").setEmoji("◀️").setStyle(ButtonStyle.Secondary).setDisabled(page<=0),
  new ButtonBuilder().setCustomId("leaderboard_next:"+page).setLabel("Next").setEmoji("▶️").setStyle(ButtonStyle.Secondary).setDisabled(page>=pages-1));}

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
const leaderboardMessages=new Map();
const leaderboardRefreshLocks=new Set();
async function refreshLeaderboardMessages(){
  if(!leaderboardMessages.size)return;

  // Read the latest data first. A failed/empty read must never clear a posted leaderboard.
  const entries=await getLeaderboardEntries();
  if(entries.length===0){
    console.warn("Leaderboard auto-refresh skipped: database returned zero entries; existing messages were preserved.");
    return;
  }

  for(const [id,item] of leaderboardMessages){
    if(leaderboardRefreshLocks.has(id)) continue;
    leaderboardRefreshLocks.add(id);

    try{
      const pages=Math.max(1,Math.ceil(entries.length/10));
      const page=Math.min(item.page,pages-1);
      const channel=await client.channels.fetch(item.channelId || item.message.channelId);
      if(!channel || !channel.messages) throw new Error("Leaderboard channel is unavailable.");
      const freshMessage=await channel.messages.fetch(id);
      const nextEmbed=buildLeaderboardEmbed(entries,page);

      // Keep the existing message and timestamp untouched when visible data is identical.
      if(isLeaderboardContentUnchanged(freshMessage.embeds?.[0],nextEmbed)){
        leaderboardMessages.set(id,{message:freshMessage,channelId:channel.id,page});
        continue;
      }

      await freshMessage.edit({
        embeds:[nextEmbed],
        components:[buildLeaderboardButtons(page,entries.length)]
      });

      leaderboardMessages.set(id,{message:freshMessage,channelId:channel.id,page});
      await db.set("leaderboardMessage_"+id,{channelId:channel.id,page});
      console.log("Leaderboard auto-updated:",id);
    }catch(error){
      if(Number(error.code)===10008){
        leaderboardMessages.delete(id);
        await db.delete("leaderboardMessage_"+id).catch(()=>{});
        console.warn("Leaderboard message was deleted outside the bot; stopped tracking it:",id);
      }else{
        console.error("Leaderboard auto-refresh failed; will retry next minute:",{
          messageId:id,message:error.message,code:error.code,status:error.status
        });
      }
    }finally{
      leaderboardRefreshLocks.delete(id);
    }
  }
}

async function restoreLeaderboardMessages(){
  const saved=await db.all();
  const records=saved.filter(item=>item.id.startsWith("leaderboardMessage_"));

  for(const item of records){
    const messageId=item.id.slice("leaderboardMessage_".length);
    const channelId=item.value?.channelId;
    const page=Number(item.value?.page)||0;
    if(!channelId) continue;

    try{
      const channel=await client.channels.fetch(channelId);
      if(!channel || !channel.messages) throw new Error("Saved leaderboard channel is unavailable.");
      const message=await channel.messages.fetch(messageId);
      leaderboardMessages.set(messageId,{message,channelId,page});
      console.log("Restored leaderboard auto-refresh tracking:",messageId);
    }catch(error){
      if(Number(error.code)===10008 || Number(error.code)===10003){
        await db.delete(item.id).catch(()=>{});
        console.warn("Removed stale leaderboard tracking record:",messageId);
      }else{
        console.error("Could not restore leaderboard tracking:",messageId,error.message);
      }
    }
  }
}

function formatMemberList(userIds) {
  if (!userIds.length) return "لا يوجد";

  const lines = userIds.map(id => "<@" + id + ">");
  let value = lines.join("\n");

  if (value.length > 1000) {
    value = value.slice(0, 990) + "\n…";
  }

  return value;
}

function buildAttendanceEmbed(lists) {
  const statusText = !kickStatusKnown
    ? "⚪ جاري التحقق من حالة اللايف..."
    : kickLive
      ? "🟢 LIVE"
      : "🔴 OFFLINE";

  return new EmbedBuilder()
    .setColor(kickLive && kickStatusKnown ? 0x2ecc71 : 0xe74c3c)
    .setTitle("📋 Staff Attendance")
    .setDescription(
      statusText + "\n" +
      "القناة: [" + KICK_USERNAME + "](https://kick.com/" + KICK_USERNAME + ")"
    )
    .addFields(
      {
        name: "🟢 IN (" + lists.working.length + ")",
        value: formatMemberList(lists.working),
        inline: true
      },
      {
        name: "🔴 OUT (" + lists.off.length + ")",
        value: formatMemberList(lists.off),
        inline: true
      },
      {
        name: "🟡 BREAK (" + lists.break.length + ")",
        value: formatMemberList(lists.break),
        inline: true
      }
    )
    .setFooter({ text: "Attendance updates automatically" })
    .setTimestamp();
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
      content: announcement || null,
      allowedMentions: announcement ? { parse: [], roles: [LIVE_ANNOUNCE_ROLE_ID, LIVE_ANNOUNCE_ROLE_ID_2] } : { parse: [] },
      embeds: [buildAttendanceEmbed(lists)],
      components: [buildButtons()]
    });
  } catch (error) {
    console.error("Could not update the attendance panel; it will be recreated:", error.message);
    statusMessage = null;
    throw error;
  }
}

async function closeAttendanceSession(userId) {
  const [statusValue,startValue,breakValue,totalValue]=await Promise.all([
    db.get("status_"+userId),db.get("shiftStart_"+userId),
    db.get("breakStart_"+userId),db.get("totalWorkMs_"+userId)
  ]);
  const start=Number(startValue)||0,breakStart=Number(breakValue)||0,total=Number(totalValue)||0;
  let worked=0;
  if(statusValue==="working"&&start)worked=Math.max(0,Date.now()-start);
  else if(statusValue==="break"&&start)worked=Math.max(0,breakStart-start);
  const writes=[db.set("status_"+userId,"off"),db.delete("shiftStart_"+userId),db.delete("breakStart_"+userId)];
  if(worked>0)writes.push(db.set("totalWorkMs_"+userId,total+worked));
  await Promise.all(writes);
}

async function clockOutEveryone() {
  const all = await db.all();
  let changed = false;

  const activeUsers=all
    .filter(item=>item.id.startsWith("status_")&&(item.value==="working"||item.value==="break"))
    .map(item=>item.id.slice("status_".length));
  if(activeUsers.length){
    await Promise.all(activeUsers.map(userId=>closeAttendanceSession(userId)));
    changed=true;
  }

  return changed;
}

// ================= LIVE STATUS =================

async function refreshKickStatus() {
  if (kickCheckPromise) return kickCheckPromise;

  kickCheckPromise = (async () => {
    try {
      const previousKnown = kickStatusKnown;
      const previousLive = kickLive;
      const currentLive = await fetchKickLiveStatus();

      kickStatusKnown = true;
      kickLive = currentLive;

      const wentLive=currentLive&&previousKnown&&!previousLive;
      const changed=!previousKnown||previousLive!==currentLive;
      if(changed){
        // Keep the role mention and attendance embed together in one message.
        await updateBoard(wentLive ? "<@&" + LIVE_ANNOUNCE_ROLE_ID + "> | <@&" + LIVE_ANNOUNCE_ROLE_ID_2 + ">" : null);
      }
      if(!currentLive){const closed=await clockOutEveryone();if(closed)await updateBoard();}

      return currentLive;
    } catch (error) {
      const shouldUpdateBoard = kickStatusKnown || kickLive;

      kickStatusKnown = false;

      if (shouldUpdateBoard) {
        await updateBoard().catch(() => {});
      }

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

  if (savedMessageId) {
    try {
      statusMessage = await channel.messages.fetch(savedMessageId);
      await updateBoard();
      console.log("Attendance panel updated.");
      return;
    } catch {
      console.log("Saved panel was not found. Creating a new one.");
    }
  }

  const lists = await getAttendanceLists();

  statusMessage = await channel.send({
    embeds: [buildAttendanceEmbed(lists)],
    components: [buildButtons()],
    allowedMentions: { parse: [] }
  });

  await db.set("panelMessage", statusMessage.id);
  console.log("Attendance panel created.");
}

// ================= BUTTON INTERACTIONS =================

function responseEmbed(title, description, color) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setTimestamp();
}

client.on(Events.InteractionCreate, async interaction => {
  if(interaction.isChatInputCommand()&&interaction.commandName==="leaderboard"){
    await interaction.deferReply();
    try{
      const entries=await getLeaderboardEntries();
      // Never publish an empty result that could be mistaken for a cleared leaderboard.
      if(entries.length===0){
        await interaction.editReply("⚠️ مفيش بيانات حضور متاحة حاليًا. أي Leaderboard موجود بالفعل هيفضل زي ما هو.");
        return;
      }
      const message=await interaction.editReply({embeds:[buildLeaderboardEmbed(entries,0)],components:[buildLeaderboardButtons(0,entries.length)]});
      leaderboardMessages.set(message.id,{message,channelId:message.channelId,page:0});
      await db.set("leaderboardMessage_"+message.id,{channelId:message.channelId,page:0});
    }catch(error){
      console.error("Leaderboard command failed:",error);
      await interaction.editReply("حصل خطأ أثناء تحميل الـ Leaderboard.");
    }
    return;
  }
  if(!interaction.isButton())return;
  if(interaction.customId.startsWith("leaderboard_prev:")||interaction.customId.startsWith("leaderboard_next:")){
    const [action,pageText]=interaction.customId.split(":");
    const currentPage=Number(pageText)||0;
    const messageId=interaction.message.id;

    // Acknowledge every leaderboard button before doing any work.
    // Discord component interactions must be acknowledged quickly.
    try {
      await interaction.deferUpdate();
    } catch (ackError) {
      console.error("Could not acknowledge leaderboard button interaction:", {
        message: ackError.message,
        code: ackError.code,
        status: ackError.status
      });
      return;
    }

    if(leaderboardRefreshLocks.has(messageId)){
      await interaction.followUp({content:"⏳ التحديث شغال بالفعل، استنى لحظة.",ephemeral:true}).catch(()=>{});
      return;
    }

    leaderboardRefreshLocks.add(messageId);
    try{
      // Do not touch the Discord message unless the database read succeeds.
      const entries=await getLeaderboardEntries();

      // An empty database result must NEVER replace an existing leaderboard message.
      // This also protects against temporary/incomplete reads from Supabase.
      if(entries.length===0){
        console.warn("Leaderboard page action skipped: database returned zero entries; existing message was preserved.", { messageId, action });
        return;
      }

      const pages=Math.max(1,Math.ceil(entries.length/10));
      const page=Math.min(Math.max(0,currentPage+(action==="leaderboard_next"?1:-1)),pages-1);

      // Fetch a fresh message object instead of editing a potentially stale cached one.
      const channel=interaction.channel || await client.channels.fetch(interaction.channelId);
      if(!channel || !channel.messages) throw new Error("Leaderboard channel is unavailable.");
      const freshMessage=await channel.messages.fetch(messageId);

      const updatedEmbed=buildLeaderboardEmbed(entries,page);
      const oldEmbed=freshMessage.embeds?.[0];

      // Refresh only edits the original embed when a displayed member, rank, or
      // formatted work duration has actually changed. The embed timestamp is
      // refreshed only alongside a real content change.
      if(isLeaderboardContentUnchanged(oldEmbed,updatedEmbed)){
        leaderboardMessages.set(messageId,{message:freshMessage,channelId:freshMessage.channelId,page});
        return;
      }

      await freshMessage.edit({
        embeds:[updatedEmbed],
        components:[buildLeaderboardButtons(page,entries.length)]
      });

      leaderboardMessages.set(messageId,{message:freshMessage,channelId:freshMessage.channelId,page});
      await db.set("leaderboardMessage_"+messageId,{channelId:freshMessage.channelId,page});

    }catch(error){
      console.error("Leaderboard page/refresh action failed:",{
        message:error.message,
        code:error.code,
        status:error.status,
        stack:error.stack
      });

    }finally{
      leaderboardRefreshLocks.delete(messageId);
    }
    return;
  }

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
    const status = await db.get("status_" + userId) || "off";
    const now = Date.now();

    // CLOCK IN
    if (interaction.customId === "attendance_clock_in") {
      if(status==="working")return interaction.editReply({embeds:[responseEmbed("⚠️ أنت مسجل بالفعل","أنت داخل الشيفت بالفعل.",0xf1c40f)]});
      if(status==="break"){
        const bs=Number(await db.get("breakStart_"+userId))||now,ss=Number(await db.get("shiftStart_"+userId))||now;
        await db.set("shiftStart_"+userId,ss+Math.max(0,now-bs));await db.set("status_"+userId,"working");await db.delete("breakStart_"+userId);await updateBoard();
        return interaction.editReply({embeds:[responseEmbed("▶️ رجعت للشيفت","تم إنهاء الـ Break واستكمال وقت الشغل.",0x2ecc71)]});
      }
      await db.set("status_" + userId, "working");
      await db.set("shiftStart_" + userId, now);
      await db.delete("breakStart_" + userId);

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

      await closeAttendanceSession(userId);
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
        await db.set("status_" + userId, "break");
        await db.set("breakStart_" + userId, now);

        await updateBoard();

        return interaction.editReply({
          embeds: [
            responseEmbed(
              "☕ بدأت فترة الـ Break",
              "لما تخلص اضغط زر Break / Resume تاني.",
              0xf1c40f
            )
          ]
        });
      }

      if (status === "break") {
        const bs=Number(await db.get("breakStart_"+userId))||now,ss=Number(await db.get("shiftStart_"+userId))||now;
        await db.set("shiftStart_"+userId,ss+Math.max(0,now-bs));
        await db.set("status_" + userId, "working");
        await db.delete("breakStart_" + userId);

        await updateBoard();

        return interaction.editReply({
          embeds: [
            responseEmbed(
              "▶️ انتهت فترة الـ Break",
              "رجعت للشيفت تاني.",
              0x2ecc71
            )
          ]
        });
      }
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
  const command=new SlashCommandBuilder().setName("leaderboard").setDescription("View staff attendance hours and rankings").toJSON();
  for(const guild of client.guilds.cache.values()){
    try{const existing=await guild.commands.fetch(),old=existing.find(c=>c.name==="leaderboard");if(old)await old.edit(command);else await guild.commands.create(command);}
    catch(error){console.warn("Could not register leaderboard in guild "+guild.id+":",error.message);}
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

  await registerLeaderboardCommand();

  try {
    await restoreLeaderboardMessages();
  } catch (error) {
    console.error("Could not restore saved leaderboard messages:", error);
  }

  try {
    await refreshKickStatus();
  } catch (error) {
    console.error("Initial Kick status check failed:", error.message);
  }

  try {
    await createOrUpdatePanel();
  } catch (error) {
    console.error("Attendance panel could not be created yet:", error.message);
    console.error("The bot will retry creating the panel automatically.");
  }

  setInterval(async()=>{
    try{await refreshKickStatus();}catch(error){console.error("Kick status check failed:",error.message);}
    if(!statusMessage){try{await createOrUpdatePanel();}catch(error){console.error("Attendance panel retry failed:",error.message);}}
  },KICK_API_POLL_MS);

  // Refresh tracked leaderboard messages every 10 seconds; durations include seconds for visible live changes.
  setInterval(async()=>{
    try{
      await refreshLeaderboardMessages();
    }catch(error){
      console.error("Leaderboard auto-refresh cycle failed; will retry in 10 seconds:",error);
    }
  },10000);

  console.log("Leaderboard LIVE auto-refresh enabled: every 10 seconds.");
  console.log("Attendance system startup completed.");
});

// ================= LOGIN =================

client.login(DISCORD_TOKEN);
