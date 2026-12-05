require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Events,
  EmbedBuilder
} = require("discord.js");

const db = require("./database");
const moment = require("moment-timezone");
let leaderboardPeriod = null;
// ================= TIME =================

// السبت بداية الأسبوع
moment.updateLocale("en", {
  week: {
    dow: 6
  }
});

function getWeekKey() {

  return moment()
    .tz("Africa/Cairo")
    .format("GGGG-[w]WW");
}

function getMonthKey() {

  return moment()
    .tz("Africa/Cairo")
    .format("YYYY-MM");
}

// ================= CONFIG =================

const LOG_CHANNEL = "1503153340949991484";
const SHIFT_CHANNEL = "1503153290928717990";
const LEADERBOARD_CHANNEL = "1504844722328440862";

const ADMIN_ROLES = [
  "1503153040805466142",
  "1503153946867404800",
  "1503154031047082074",
  "1503154102102790224",
  "1503154140476604476",
  "1503154181287186452",
  "1503154251667345510",
  "1503154330704937010",
  "1503154427044040725",
 
];

// ================= VARIABLES =================

let statusMessage;
let leaderboardMessage;
let leaderboardType = "alltime";

// ================= CLIENT =================

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

// ================= STATUS PANEL =================

async function generateEmbed() {

  const all = await db.all();

  const working = [];
  const off = [];

  for (const d of all) {

    if (!d.id.startsWith("status_")) continue;

    const id = d.id.replace("status_", "");

    if (d.value === "working") {

      working.push(`<@${id}>`);
    }

    else {

      off.push(`<@${id}>`);
    }
  }

  return new EmbedBuilder()

    .setTitle("📊 Staff Status - Kayan CFW")

    .setColor(0x2f3136)

    .addFields(

      {
        name: `🟢 On Duty (${working.length})`,
        value:
          working.length
            ? working.join("\n")
            : "لا يوجد"
      },

      {
        name: `🔴 Off Duty (${off.length})`,
        value:
          off.length
            ? off.join("\n")
            : "لا يوجد"
      }
    )

    .setTimestamp();
}

// ================= LEADERBOARD =================

async function generateLeaderboard(
  type = "alltime",
  period = null
) {

  let title = "🏆 All Time Leaderboard";

  let prefix = "alltime_";

  // ===== WEEK =====

  if (type === "week") {

    const week =
      period || getWeekKey();

    title =
      `📅 Weekly Leaderboard\n${week}`;

    prefix =
      `weekly_${week}_`;
  }

  // ===== MONTH =====

  else if (type === "month") {

    const month =
      period || getMonthKey();

    title =
      `🗓️ Monthly Leaderboard\n${month}`;

    prefix =
      `monthly_${month}_`;
  }

  const all =
    await db.all();

  const users = all

    .filter(x =>
      x.id.startsWith(prefix)
    )

    .map(x => ({

      id:
        x.id.replace(prefix, ""),

      value:
        x.value
    }))

    .sort((a, b) =>
      b.value - a.value
    )

  let desc = "";

  if (!users.length) {

    desc =
      "❌ لا يوجد بيانات";
  }

  else {

    users.forEach((u, i) => {

      const hours =
        Math.floor(u.value / 60);

      const minutes =
        u.value % 60;

      let medal = "▫️";

      if (i === 0) medal = "🥇";
      if (i === 1) medal = "🥈";
      if (i === 2) medal = "🥉";

      desc +=
`${medal} **#${i + 1}** <@${u.id}>
⏱️ ${hours}h ${minutes}m

`;
    });
  }

  return new EmbedBuilder()

    .setColor("#ffe600")

    .setTitle(title)

    .setDescription(desc)

    .setFooter({

      text:
        `Updated • ${moment()
          .tz("Africa/Cairo")
          .format("hh:mm A")}`
    })

    .setTimestamp();
}

// ================= HELPERS =================

function isInKayan(member) {

  const activities =
    member.presence?.activities || [];

  return activities.some(a => {

    const name =
      (a.name || "").toLowerCase();

    const state =
      (a.state || "").toLowerCase();

    const details =
      (a.details || "").toLowerCase();

    const all =
      `${name} ${state} ${details}`;

    return all.includes("kayan cfw");
  });
}

async function updateBoard() {

  if (!statusMessage) return;

  statusMessage =
    await statusMessage.fetch();

  await statusMessage.edit({

    embeds: [
      await generateEmbed()
    ]
  });
}

async function updateLeaderboard() {

  if (!leaderboardMessage)
    return;

  leaderboardMessage =
    await leaderboardMessage.fetch();

  const leaderboardRow =
    new ActionRowBuilder()

      .addComponents(

        new ButtonBuilder()

          .setCustomId("lb_alltime")

          .setLabel("All Time")

          .setStyle(
            ButtonStyle.Secondary
          ),

        new ButtonBuilder()

          .setCustomId("lb_week")

          .setLabel("Weekly")

          .setStyle(
            ButtonStyle.Secondary
          ),

        new ButtonBuilder()

          .setCustomId("lb_month")

          .setLabel("Monthly")

          .setStyle(
            ButtonStyle.Secondary
          )
      );

  const navRow =
  new ActionRowBuilder()

    .addComponents(

      new ButtonBuilder()

        .setCustomId("prev")

        .setLabel("⬅️")

        .setStyle(
          ButtonStyle.Secondary
        ),

      new ButtonBuilder()

        .setCustomId("current")

        .setLabel("Current")

        .setStyle(
          ButtonStyle.Secondary
        ),

      new ButtonBuilder()

        .setCustomId("next")

        .setLabel("➡️")

        .setStyle(
          ButtonStyle.Secondary
        )
    );
await db.set(
  "leaderboardType",
  leaderboardType
);

await db.set(
  "leaderboardPeriod",
  leaderboardPeriod
);
  await leaderboardMessage.edit({

    embeds: [

      await generateLeaderboard(
        leaderboardType,
        leaderboardPeriod
      )
    ],

    components: [
      leaderboardRow,
      navRow
    ]
  });
}

// ================= READY =================

client.once("clientReady", async () => {

  console.log(`${client.user.tag} جاهز`);
  leaderboardType =
  await db.get(
    "leaderboardType"
  ) || "alltime";

leaderboardPeriod =
  await db.get(
    "leaderboardPeriod"
  ) || null;


  const shiftChannel =
  await client.channels.fetch(
    SHIFT_CHANNEL
  );

const leaderboardChannel =
  await client.channels.fetch(
    LEADERBOARD_CHANNEL
  );

  // ===== PANEL =====

  const panelRow =
    new ActionRowBuilder()

      .addComponents(

        new ButtonBuilder()

          .setCustomId("in")

          .setLabel("Clock In")

          .setStyle(ButtonStyle.Success),

        new ButtonBuilder()

          .setCustomId("out")

          .setLabel("Clock Out")

          .setStyle(ButtonStyle.Danger)
      );

  const savedPanel =
    await db.get("panelMessage");

  if (savedPanel) {

    try {

      statusMessage =
        await shiftChannel.messages.fetch(
          savedPanel
        );

      await statusMessage.edit({

        embeds: [
          await generateEmbed()
        ],

        components: [panelRow]
      });

      console.log("✅ Panel Updated");
    }

    catch {

      statusMessage =
        await shiftChannel.send({

          embeds: [
            await generateEmbed()
          ],

          components: [panelRow]
        });

      await db.set(
        "panelMessage",
        statusMessage.id
      );

      console.log("✅ New Panel Created");
    }
  }

  else {

    statusMessage =
      await shiftChannel.send({

        embeds: [
          await generateEmbed()
        ],

        components: [panelRow]
      });

    await db.set(
      "panelMessage",
      statusMessage.id
    );

    console.log("✅ Panel Created");
  }

  // ===== LEADERBOARD =====

  const leaderboardRow =
    new ActionRowBuilder()

      .addComponents(

        new ButtonBuilder()

          .setCustomId("lb_alltime")

          .setLabel("All Time")

          .setStyle(ButtonStyle.Secondary),

        new ButtonBuilder()

          .setCustomId("lb_week")

          .setLabel("Weekly")

          .setStyle(ButtonStyle.Secondary),

        new ButtonBuilder()

          .setCustomId("lb_month")

          .setLabel("Monthly")

          .setStyle(ButtonStyle.Secondary)
      );

  const savedLeaderboard =
    await db.get(
      "leaderboardMessage"
    );

  if (savedLeaderboard) {

    try {

      leaderboardMessage =
        await leaderboardChannel.messages.fetch(
          savedLeaderboard
        );

      await leaderboardMessage.edit({

        embeds: [
          await generateLeaderboard(
            leaderboardType
          )
        ],

        components: [leaderboardRow]
      });

      console.log(
        "✅ Leaderboard Updated"
      );
    }

    catch {

      leaderboardMessage =
        await leaderboardChannel.send({

          embeds: [
            await generateLeaderboard(
              leaderboardType
            )
          ],

          components: [leaderboardRow]
        });

      await db.set(
        "leaderboardMessage",
        leaderboardMessage.id
      );

      console.log(
        "✅ New Leaderboard Created"
      );
    }
  }

  else {

    leaderboardMessage =
      await leaderboardChannel.send({

        embeds: [
          await generateLeaderboard(
            leaderboardType
          )
        ],

        components: [leaderboardRow]
      });

    await db.set(
      "leaderboardMessage",
      leaderboardMessage.id
    );

    console.log(
      "✅ Leaderboard Created"
    );
   
  } await updateLeaderboard();
});

// ================= AUTO CLOCK OUT =================

client.on(
  "presenceUpdate",
  async (oldPresence, newPresence) => {

    const userId =
      newPresence.userId;

    const status =
      await db.get(
        `status_${userId}`
      );

    if (status !== "working")
      return;

    const member =
      newPresence.member;

    if (!isInKayan(member)) {

      const start =
        await db.get(
          `shiftStart_${userId}`
        );

      if (!start) return;

      const total =
        Date.now() - start;

      const totalMinutes =
        Math.floor(total / 60000);

      const hours =
        Math.floor(totalMinutes / 60);

      const minutes =
        totalMinutes % 60;

      await db.set(
        `status_${userId}`,
        "off"
      );

      await db.delete(
        `shiftStart_${userId}`
      );

      const embed =
        new EmbedBuilder()

          .setColor("Red")

          .setTitle(
            "⛔ Auto Clock Out"
          )

          .addFields(

            {
              name: "👤 المستخدم",
              value: `<@${userId}>`
            },

            {
              name: "⏱️ Work Time",
              value:
                `${hours}h ${minutes}m`
            },

            {
              name: "📡 السبب",
              value:
                "خرج من KayanCFW"
            }
          )

          .setTimestamp();

      client.channels.cache
        .get(LOG_CHANNEL)
        ?.send({
          embeds: [embed]
        });

      await updateBoard();

      await updateLeaderboard();
    }
  }
);

// ================= BUTTONS =================

client.on(
  Events.InteractionCreate,
  async (interaction) => {

    if (!interaction.isButton())
      return;


    // leaderboard buttons

if (
  interaction.customId.startsWith("lb_") ||
  interaction.customId === "prev" ||
  interaction.customId === "next" ||
  interaction.customId === "current"
) {

  await interaction.deferUpdate();
}

// clock buttons

else {

  await interaction.deferReply({
    ephemeral: true
  });
}


    const userId =
      interaction.user.id;

    const status =
      await db.get(
        `status_${userId}`
      );
      const currentWeek =
  getWeekKey();

const currentMonth =
  getMonthKey();

    // ===== LEADERBOARD =====

    // ===== ALLTIME =====

if (
  interaction.customId ===
  "lb_alltime"
) {

  leaderboardType =
    "alltime";

  leaderboardPeriod =
    null;

  await updateLeaderboard();

 return;
}

// ===== WEEK =====

if (
  interaction.customId ===
  "lb_week"
) {

  leaderboardType =
    "week";

  leaderboardPeriod =
    currentWeek;

  await updateLeaderboard();

  return;
}

// ===== MONTH =====

if (
  interaction.customId ===
  "lb_month"
) {

  leaderboardType =
    "month";

  leaderboardPeriod =
    currentMonth;

  await updateLeaderboard();

  return;
}

// ===== PREV =====

if (
  interaction.customId ===
  "prev"
) {

  if (
    leaderboardType ===
    "week"
  ) {

    const current =
      moment(
        leaderboardPeriod,
        "GGGG-[w]WW"
      );

    current.subtract(
      1,
      "week"
    );

    leaderboardPeriod =
      current.format(
        "GGGG-[w]WW"
      );
  }

  else if (
    leaderboardType ===
    "month"
  ) {

    const current =
      moment(
        leaderboardPeriod,
        "YYYY-MM"
      );

    current.subtract(
      1,
      "month"
    );

    leaderboardPeriod =
      current.format(
        "YYYY-MM"
      );
  }

  await updateLeaderboard();

return;
}

// ===== CURRENT =====

if (
  interaction.customId ===
  "current"
) {

  if (
    leaderboardType ===
    "week"
  ) {

    leaderboardPeriod =
      currentWeek;
  }

  else if (
    leaderboardType ===
    "month"
  ) {

    leaderboardPeriod =
      currentMonth;
  }

  await updateLeaderboard();

return;
}

// ===== NEXT =====

if (
  interaction.customId ===
  "next"
) {

  // ===== WEEK =====

  if (
    leaderboardType ===
    "week"
  ) {

    const current =
      moment(
        leaderboardPeriod,
        "GGGG-[w]WW"
      );

    current.add(
      1,
      "week"
    );

    const next =
      current.format(
        "GGGG-[w]WW"
      );

    // منع المستقبل

    if (
      next <= currentWeek
    ) {

      leaderboardPeriod =
        next;
    }
  }

  // ===== MONTH =====

  else if (
    leaderboardType ===
    "month"
  ) {

    const current =
      moment(
        leaderboardPeriod,
        "YYYY-MM"
      );

    current.add(
      1,
      "month"
    );

    const next =
      current.format(
        "YYYY-MM"
      );

    // منع المستقبل

    if (
      next <= currentMonth
    ) {

      leaderboardPeriod =
        next;
    }
  }

  await updateLeaderboard();

return;
}

    // ===== CLOCK IN =====

    if (
      interaction.customId ===
      "in"
    ) {

      const member =
        interaction.member;

      if (!isInKayan(member)) {

return interaction.followUp({
  content:
`❌ الديسكورد مش قاري إنك جوه سيرفر KayanCFW!

⚠️ عشان تتحل:
• لازم تكون داخل FiveM فعلاً في السيرفر
• اقفل Medal Rich Presence لو شغال
• خليك Online مش Invisible
• فعل Activity Privacy في Discord`,
  ephemeral: true
});
      }

      if (status === "working") {

        return interaction.followUp({
          content:
            "❌ أنت داخل شيفت بالفعل"
         ,ephemeral: true
          });
      }

      const now = new Date();

      await db.set(
        `status_${userId}`,
        "working"
      );

      await db.set(
        `shiftStart_${userId}`,
        now.getTime()
      );

      const embed =
        new EmbedBuilder()

          .setColor("Green")

          .setTitle("📥 Clocked In")

          .addFields({

            name: "👤 المستخدم",

            value: `<@${userId}>`
          })

          .setTimestamp();

      client.channels.cache
        .get(LOG_CHANNEL)
        ?.send({
          embeds: [embed]
        });

      await updateBoard();

      await updateLeaderboard();

      return interaction.followUp({
        content: "✅ دخلت شيفت"
      ,ephemeral: true});
    }

    // ===== CLOCK OUT =====

    if (
      interaction.customId ===
      "out"
    ) {

      if (
        !status ||
        status === "off"
      ) {

        return interaction.followUp({
          content:
            "❌ مش داخل شيفت"
        ,ephemeral: true});
      }

      const start =
        await db.get(
          `shiftStart_${userId}`
        );

      const now = new Date();

      const total =
        Date.now() - start;

      const totalMinutes =
        Math.floor(total / 60000);

      const hours =
        Math.floor(totalMinutes / 60);

      const minutes =
        totalMinutes % 60;

      await db.set(
        `status_${userId}`,
        "off"
      );

      await db.delete(
        `shiftStart_${userId}`
      );

      const clockInTime =
        new Date(start)
          .toLocaleTimeString(
            "en-US",
            {
              hour12: true
            }
          );

      const clockOutTime =
        now.toLocaleTimeString(
          "en-US",
          {
            hour12: true
          }
        );

      const embed =
        new EmbedBuilder()

          .setColor("Red")

          .setTitle(
            "📤 Clocked Out"
          )

          .addFields(

            {
              name: "👤 المستخدم",
              value: `<@${userId}>`
            },

            {
              name: "🟢 Clock In",
              value: clockInTime
            },

            {
              name: "🔴 Clock Out",
              value: clockOutTime
            },

            {
              name: "⏱️ Work Time",
              value:
                `${hours}h ${minutes}m`
            }
          )

          .setTimestamp();

      client.channels.cache
        .get(LOG_CHANNEL)
        ?.send({
          embeds: [embed]
        });

      await updateBoard();

      await updateLeaderboard();

      return interaction.followUp({
        content:
          `⏱️ ${hours}h ${minutes}m`
      ,ephemeral: true});
    }
  }
);

// ================= HOURS =================

client.on(
  "messageCreate",
  async (message) => {

    if (message.author.bot)
      return;

    if (
      !message.content.startsWith(
        "!hours"
      )
    ) return;

    const user =
      message.mentions.users.first()
      || message.author;

    const alltime =
      await db.get(
        `alltime_${user.id}`
      ) || 0;

    const weekly =
      await db.get(
        `weekly_${getWeekKey()}_${user.id}`
      ) || 0;

    const monthly =
      await db.get(
        `monthly_${getMonthKey()}_${user.id}`
      ) || 0;

    function format(minutes) {

      const h =
        Math.floor(minutes / 60);

      const m =
        minutes % 60;

      return `${h}h ${m}m`;
    }

    const embed =
      new EmbedBuilder()

        .setColor("Blue")

        .setTitle("📊 User Hours")

        .addFields(

          {
            name: "👤 المستخدم",
            value: `<@${user.id}>`
          },

          {
            name: "🏆 All Time",
            value:
              format(alltime)
          },

          {
            name: "📅 Week",
            value:
              format(weekly)
          },

          {
            name: "🗓️ Month",
            value:
              format(monthly)
          }
        )

        .setTimestamp();

    message.reply({
      embeds: [embed]
    });
  }
);

// ================= ADMIN =================

client.on(
  "messageCreate",
  async (message) => {

    if (message.author.bot)
      return;

    if (
      !message.member.roles.cache
        .some(role =>
          ADMIN_ROLES.includes(
            role.id
          )
        )
    ) return;

    const args =
      message.content.split(" ");
      
// ⛔ FORCE CLOCK OUT
if (args[0] === "!clockout") {

  const user =
    message.mentions.users.first() ||
    await client.users.fetch(args[1]).catch(() => null);

  if (!user) {
    return message.reply(
      "❌ الاستخدام الصحيح:\n!clockout @user"
    );
  }

  const status = await db.get(`status_${user.id}`);

  if (!status || status === "off") {
    return message.reply("❌ الشخص مش داخل شيفت");
  }

  const start = await db.get(`shiftStart_${user.id}`);

  const brk = await db.get(`breakStart_${user.id}`);

  const breakTime = brk ? Date.now() - brk : 0;

  const total = Date.now() - start - breakTime;

  const totalMinutes = Math.floor(total / 60000);

  const hours = Math.floor(totalMinutes / 60);

  const minutes = totalMinutes % 60;

  let storedHours = await db.get(`hours_${user.id}`) || 0;

  storedHours += total / 1000 / 60 / 60;

  await db.set(`hours_${user.id}`, storedHours);

  await db.set(`status_${user.id}`, "off");

  await db.delete(`shiftStart_${user.id}`);
  await db.delete(`breakStart_${user.id}`);

  const clockInTime = new Date(start).toLocaleTimeString("en-US", { hour12: true });

  const clockOutTime = new Date().toLocaleTimeString("en-US", { hour12: true });

  const embed = new EmbedBuilder()
    .setColor("Red")
    .setTitle("⛔ Force Clock Out")
    .addFields(
      {
        name: "👤 المستخدم",
        value: `<@${user.id}>`
      },
      {
        name: "🟢 Clock In",
        value: clockInTime
      },
      {
        name: "🔴 Clock Out",
        value: clockOutTime
      },
      {
        name: "⏱️ Work Time",
        value: `${hours}h ${minutes}m`
      },
      {
        name: "🛡️ بواسطة",
        value: `<@${message.author.id}>`
      }
    )
    .setTimestamp();

  client.channels.cache.get(LOG_CHANNEL)?.send({
    embeds: [embed]
  });

  await updateBoard();

  message.reply({
    content: `✅ تم عمل Clock Out لـ <@${user.id}>`
  });
}

// ✅ FORCE CLOCK IN
if (args[0] === "!clockin") {

  const user =
    message.mentions.users.first() ||
    await client.users.fetch(args[1]).catch(() => null);

  if (!user) {
    return message.reply(
      "❌ الاستخدام الصحيح:\n!clockin @user"
    );
  }

  const status = await db.get(`status_${user.id}`);

  if (status === "working") {
    return message.reply("❌ الشخص داخل شيفت بالفعل");
  }

  const now = new Date();

  await db.set(`status_${user.id}`, "working");
  await db.set(`shiftStart_${user.id}`, now.getTime());

  const timeString = now.toLocaleTimeString("en-US", { hour12: true });

  const embed = new EmbedBuilder()
    .setColor("Green")
    .setTitle("✅ Force Clock In")
    .addFields(
      {
        name: "👤 المستخدم",
        value: `<@${user.id}>`
      },
      {
        name: "🕒 Clock In",
        value: timeString
      },
      {
        name: "🛡️ بواسطة",
        value: `<@${message.author.id}>`
      }
    )
    .setTimestamp();

  client.channels.cache.get(LOG_CHANNEL)?.send({
    embeds: [embed]
  });

  await updateBoard();

  message.reply({
    content: `✅ تم عمل Clock In لـ <@${user.id}>`
  });
}

    // ===== ADD HOURS =====

    if (
      args[0] ===
      "!addhours"
    ) {

      const user =
        message.mentions.users.first()
        || await client.users
          .fetch(args[1])
          .catch(() => null);

      const hoursToAdd =
        parseFloat(args[2]);

      const type =
        args[3] || "all";

      if (
        !user ||
        isNaN(hoursToAdd)
      ) {

        return message.reply(
          "❌ الاستخدام:\n!addhours @user 5 [all/week/month]"
        );
      }

      const minutesToAdd =
        Math.floor(
          hoursToAdd * 60
        );

      // ALLTIME

      if (
        type === "all" ||
        type === "alltime"
      ) {

        let current =
          await db.get(
            `alltime_${user.id}`
          ) || 0;

        current +=
          minutesToAdd;

        await db.set(
          `alltime_${user.id}`,
          current
        );
      }

      // WEEK

      if (
        type === "all" ||
        type === "week"
      ) {

        let current =
          await db.get(
            `weekly_${getWeekKey()}_${user.id}`
          ) || 0;

        current +=
          minutesToAdd;

        await db.set(
          `weekly_${getWeekKey()}_${user.id}`,
          current
        );
      }

      // MONTH

      if (
        type === "all" ||
        type === "month"
      ) {

        let current =
          await db.get(
            `monthly_${getMonthKey()}_${user.id}`
          ) || 0;

        current +=
          minutesToAdd;

        await db.set(
          `monthly_${getMonthKey()}_${user.id}`,
          current
        );
      }

      await updateLeaderboard();

      return message.reply(
        `✅ تمت إضافة ${hoursToAdd} ساعة لـ ${user}`
      );
    }

    // ===== REMOVE HOURS =====

    if (
      args[0] ===
      "!removehours"
    ) {

      const user =
        message.mentions.users.first()
        || await client.users
          .fetch(args[1])
          .catch(() => null);

      const hoursToRemove =
        parseFloat(args[2]);

      const type =
        args[3] || "all";

      if (
        !user ||
        isNaN(hoursToRemove)
      ) {

        return message.reply(
          "❌ الاستخدام:\n!removehours @user 5 [all/week/month]"
        );
      }

      const minutesToRemove =
        Math.floor(
          hoursToRemove * 60
        );

      // ALLTIME

      if (
        type === "all" ||
        type === "alltime"
      ) {

        let current =
          await db.get(
            `alltime_${user.id}`
          ) || 0;

        current -=
          minutesToRemove;

        if (current < 0)
          current = 0;

        await db.set(
          `alltime_${user.id}`,
          current
        );
      }

      // WEEK

      if (
        type === "all" ||
        type === "week"
      ) {

        let current =
          await db.get(
            `weekly_${getWeekKey()}_${user.id}`
          ) || 0;

        current -=
          minutesToRemove;

        if (current < 0)
          current = 0;

        await db.set(
          `weekly_${getWeekKey()}_${user.id}`,
          current
        );
      }

      // MONTH

      if (
        type === "all" ||
        type === "month"
      ) {

        let current =
          await db.get(
            `monthly_${getMonthKey()}_${user.id}`
          ) || 0;

        current -=
          minutesToRemove;

        if (current < 0)
          current = 0;

        await db.set(
          `monthly_${getMonthKey()}_${user.id}`,
          current
        );
      }

      await updateLeaderboard();

      return message.reply(
        `✅ تم حذف ${hoursToRemove} ساعة من ${user}`
      );
    }
  }
);

// ================= AUTO TRACKING =================

setInterval(async () => {

  const all =
    await db.all();

  for (const data of all) {

    if (
      !data.id.startsWith(
        "status_"
      )
    ) continue;

    const userId =
      data.id.replace(
        "status_",
        ""
      );

    if (
      data.value !==
      "working"
    ) continue;

    const weekKey =
      getWeekKey();

    const monthKey =
      getMonthKey();

    // ===== ALLTIME =====

    let alltime =
      await db.get(
        `alltime_${userId}`
      ) || 0;

    alltime += 1;

    await db.set(
      `alltime_${userId}`,
      alltime
    );

    // ===== WEEK =====

    let weekly =
      await db.get(
        `weekly_${weekKey}_${userId}`
      ) || 0;

    weekly += 1;

    await db.set(
      `weekly_${weekKey}_${userId}`,
      weekly
    );

    // ===== MONTH =====

    let monthly =
      await db.get(
        `monthly_${monthKey}_${userId}`
      ) || 0;

    monthly += 1;

    await db.set(
      `monthly_${monthKey}_${userId}`,
      monthly
    );
  }

  await updateBoard();

  await updateLeaderboard();

  console.log(
    "⏱️ Minute tracking updated"
  );

}, 60000);

client.login(
  process.env.TOKEN
);