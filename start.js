const { spawn } = require("node:child_process");
const children = [
  spawn(process.execPath, ["index.js"], { stdio: "inherit" }),
  spawn(process.execPath, ["kick-deletion-logger.js"], { stdio: "inherit" })
];
let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill(signal);
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
for (const child of children) child.on("exit", (code, signal) => {
  if (!stopping) {
    console.error("A bot process exited; stopping the service.", { code, signal });
    stop("SIGTERM");
    process.exitCode = code || 1;
  }
});
