// What the start files run: checks that everything is there, offers to add what is missing, then starts the tool.
"use strict";
const fs = require("fs"), path = require("path"), readline = require("readline");
const { spawnSync } = require("child_process");
const { findOpenCode } = require("./opencode");
const FIRST = !fs.existsSync(path.join(__dirname, "..", "data", "config.json"));
const ASKS = process.stdin.isTTY || process.env.SWARM_ASK;

const lines = [], waiting = [];
let rl;
function ask(q) { // yes is the default; the answers can also be piped in
  if (!rl) { rl = readline.createInterface({ input: process.stdin }); rl.on("line", (l) => (waiting.length ? waiting.shift()(l) : lines.push(l))); rl.on("close", () => { rl.closed2 = true; while (waiting.length) waiting.shift()("n"); }); }
  process.stdout.write(q + " [Y/n] ");
  return new Promise((r) => (lines.length ? r(lines.shift()) : rl.closed2 ? r("n") : waiting.push(r))).then((a) => { if (!process.stdin.isTTY) console.log(a); return !/^\s*n/i.test(a); });
}
const quiet = () => { if (rl && process.stdin.isTTY) { rl.close(); rl = null; } }; // hand the keyboard to the next program
function stop(msg) { console.log("\n" + msg); process.exit(1); }

(async () => {
  if (+process.versions.node.split(".")[0] < 20) stop(`Your Node.js is version ${process.versions.node}. Please install version 20 or newer from https://nodejs.org`);
  const g = /(\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true }).stdout || "");
  if (!g) stop("Git was not found. Install it from https://git-scm.com (the standard choices are fine), then start this again.");
  if (+g[1] < 2 || (+g[1] === 2 && +g[2] < 38)) stop(`Your Git is version ${g[1]}.${g[2]}. Please install version 2.38 or newer from https://git-scm.com`);

  if (ASKS) {
    if (!findOpenCode() && await ask("\nOpenCode is not installed yet. It connects the agents to your AI providers.\nInstall it now with: npm install -g @opencode/cli ?")) {
      quiet(); spawnSync("npm install -g @opencode/cli", { shell: true, stdio: "inherit" });
      if (!findOpenCode()) console.log("\nOpenCode still was not found. Read the messages above, or see \"If something goes wrong\" in the README.");
    }
    const oc = findOpenCode();
    if (oc && FIRST && await ask("\nThis is your first start. OpenCode needs an API key from at least one AI provider.\nConnect one now? (answer n if you already use OpenCode)")) {
      quiet(); spawnSync(oc[0], [...oc.slice(1), "auth", "login"], { stdio: "inherit" });
    }
    quiet();
  }
  console.log("");
  if (process.env.SWARM_CHECK_ONLY) { console.log("Ready to start."); process.exit(0); }
  process.argv.push("--open");
  require("./server");
})();
