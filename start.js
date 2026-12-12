const { spawn } = require("node:child_process");

const bot = spawn(process.execPath, ["index.js"], { stdio: "inherit" });
let stopping = false;

function stop(signal) {
  if (stopping) return;
  stopping = true;
  if (bot.exitCode === null && bot.signalCode === null) bot.kill(signal);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

bot.on("exit", (code, signal) => {
  if (stopping) return;
  stopping = true;
  if (signal) {
    console.error("Bot process exited from signal:", signal);
  } else if (code !== 0) {
    console.error("Bot process exited with code:", code);
  }
  process.exitCode = code ?? 1;
});
