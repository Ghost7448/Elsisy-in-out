require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  Events,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder
} = require("discord.js");

const db = require("./database");

// ================= CONFIG =================

const DISCORD_TOKEN = process.env.TOKEN || process.env.DISCORD_TOKEN;
const SHIFT_CHANNEL_ID =
  process.env.SHIFT_CHANNEL_ID || "1503153290928717990";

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
  const url =
    "https://api.kick.com/public/v1/channels?slug=" +
    encodeURIComponent(KICK_USERNAME.toLowerCase());

  const result = await kickApiRequest(url);
  const channel = Array.isArray(result.data) ? result.data[0] : null;

  if (!channel) {
    throw new Error(
      "Kick channel not found for username: " + KICK_USERNAME
    );
  }

  return Boolean(channel.stream && channel.stream.is_live === true);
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
      "القناة: https://kick.com/" + KICK_USERNAME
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

async function updateBoard() {
  if (!statusMessage) return;

  const lists = await getAttendanceLists();

  try {
    await statusMessage.edit({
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
  await db.set("status_" + userId, "off");
  await db.delete("shiftStart_" + userId);
  await db.delete("breakStart_" + userId);
}

async function clockOutEveryone() {
  const all = await db.all();
  let changed = false;

  for (const item of all) {
    if (!item.id.startsWith("status_")) continue;

    if (item.value !== "working" && item.value !== "break") {
      continue;
    }

    const userId = item.id.slice("status_".length);
    await closeAttendanceSession(userId);
    changed = true;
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

      let boardChanged =
        !previousKnown || previousLive !== currentLive;

      if (!currentLive) {
        const closedSessions = await clockOutEveryone();
        if (closedSessions) boardChanged = true;
      }

      if (boardChanged) {
        await updateBoard();
      }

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
    components: [buildButtons()]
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
    const status = await db.get("status_" + userId) || "off";
    const now = Date.now();

    // CLOCK IN
    if (interaction.customId === "attendance_clock_in") {
      if (status === "working" || status === "break") {
        return interaction.editReply({
          embeds: [
            responseEmbed(
              "⚠️ أنت مسجل بالفعل",
              status === "break"
                ? "أنت في فترة Break حاليًا."
                : "أنت داخل الشيفت بالفعل.",
              0xf1c40f
            )
          ]
        });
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

async function removeOldCommandsAndLeaderboard() {
  // Remove legacy global and server-specific slash commands.
  await client.application.commands.set([]).catch(error => {
    console.warn("Could not clear global slash commands:", error.message);
  });

  for (const guild of client.guilds.cache.values()) {
    await guild.commands.set([]).catch(error => {
      console.warn(
        "Could not clear slash commands in guild " + guild.id + ":",
        error.message
      );
    });
  }

  // The old leaderboard panel is no longer part of this buttons-only bot.
  const oldLeaderboardId = await db.get("leaderboardMessage");
  if (oldLeaderboardId) {
    const oldLeaderboardChannelId =
      process.env.LEADERBOARD_CHANNEL_ID || "1504844722328440862";

    const oldChannel = await client.channels
      .fetch(oldLeaderboardChannelId)
      .catch(() => null);

    if (oldChannel && oldChannel.messages) {
      const oldMessage = await oldChannel.messages
        .fetch(oldLeaderboardId)
        .catch(() => null);

      if (oldMessage) {
        await oldMessage.delete().catch(error => {
          console.warn("Could not delete old leaderboard panel:", error.message);
        });
      }
    }

    await db.delete("leaderboardMessage");
  }

  await db.delete("leaderboardType");
  await db.delete("leaderboardPeriod");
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

  await removeOldCommandsAndLeaderboard();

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

  setInterval(async () => {
    try {
      await refreshKickStatus();
    } catch (error) {
      console.error("Kick status check failed:", error.message);
    }

    if (!statusMessage) {
      try {
        await createOrUpdatePanel();
      } catch (error) {
        console.error("Attendance panel retry failed:", error.message);
      }
    }
  }, KICK_API_POLL_MS);

  console.log("Attendance system startup completed.");
});

// ================= LOGIN =================

client.login(DISCORD_TOKEN);
