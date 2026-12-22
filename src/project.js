// What both the app and the board tool need to know about the project the agents work on.
// Everything the tool keeps about a project lives inside that project's .git folder
// (opencode-swarm/), so nothing is added to your files and nothing gets committed.
"use strict";
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const IDENTITY = ["-c", "user.name=Swarm Tool", "-c", "user.email=swarm@localhost"];
const DEFAULTS = { base: "", check: "", setup: "", extra: "" };

function gitRaw(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, maxBuffer: 1 << 28 });
}
const git = (args, cwd) => gitRaw(args, cwd).trim();
const works = (args, cwd) => { try { git(args, cwd); return true; } catch (_) { return false; } };
const why = (e) => String(e.stderr || e.message).trim();

// Commit with the user's own Git name, or a neutral one when none is set up.
function commitArgs(args, cwd) { return works(["config", "user.email"], cwd) ? args : [...IDENTITY, ...args]; }

// An MSYS or Cygwin Git on Windows prints /c/... or /home/... paths; Node needs C:\...
function toNative(p) {
  if (process.platform !== "win32" || !p.startsWith("/")) return p;
  try { return execFileSync("cygpath", ["-w", p], { encoding: "utf8", windowsHide: true }).trim(); }
  catch (_) { return p.replace(/^\/([a-zA-Z])\//, "$1:/"); }
}

// Open the project that `dir` belongs to (its main folder or an agent's folder).
function openProject(dir) {
  if (!dir || !fs.existsSync(dir)) throw new Error(`There is no folder ${dir || "(empty)"}.`);
  let common;
  try { common = path.resolve(dir, toNative(git(["rev-parse", "--git-common-dir"], dir))); }
  catch (e) {
    if (e.code === "ENOENT") throw new Error("Git was not found. Install it from https://git-scm.com and start the tool again.");
    throw new Error(`${dir} is not a Git project yet. In that folder run:  git init   then  git add -A   then  git commit -m "first"`);
  }
  if (path.basename(common) !== ".git") throw new Error("Bare repositories and submodules are not supported. Pick a normal project folder.");
  const main = path.dirname(common);
  if (!works(["rev-parse", "--verify", "HEAD"], main)) throw new Error('This project has no commit yet. Run:  git add -A   then  git commit -m "first"');
  const data = path.join(common, "opencode-swarm");
  fs.mkdirSync(path.join(data, "logs"), { recursive: true });
  const p = { main, common, data, agents: path.join(path.dirname(main), path.basename(main) + "-agents"), tasksFile: path.join(data, "tasks.md"), settingsFile: path.join(data, "settings.json") };
  p.settings = readSettings(p);
  if (!p.settings.base) {
    const head = git(["rev-parse", "--abbrev-ref", "HEAD"], main);
    if (head === "HEAD") throw new Error("The project is not on a branch. Switch to your main branch first (git switch main).");
    p.settings.base = head;
    writeSettings(p, p.settings);
  }
  return p;
}
function readSettings(p) {
  try { return Object.assign({}, DEFAULTS, JSON.parse(fs.readFileSync(p.settingsFile, "utf8"))); } catch (_) { return Object.assign({}, DEFAULTS); }
}
function writeSettings(p, s) { fs.writeFileSync(p.settingsFile, JSON.stringify(s, null, 2) + "\n"); }

const keyOf = (name) => String(name || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "");

// Tasks: every "## 3. Title" heading in the tasks file, in the order they are written.
function readTasks(p) {
  let text = "";
  try { text = fs.readFileSync(p.tasksFile, "utf8").replace(/\r\n/g, "\n"); } catch (_) {}
  const out = [];
  for (const part of text.split(/^(?=## )/m)) {
    const h = /^## (\d+)\.\s+(.+)\n?([\s\S]*)$/.exec(part);
    if (!h) continue;
    const list = (word) => ((new RegExp(`^${word}:[ \\t]*(.+)$`, "mi").exec(h[3]) || [])[1] || "").split(",").map((x) => x.trim()).filter(Boolean);
    out.push({ num: h[1], title: h[2].trim(), body: h[3].trim(), needs: list("Needs").map((x) => x.replace(/\D/g, "")).filter(Boolean), only: list("Only").map(keyOf) });
  }
  return out;
}

module.exports = { git, gitRaw, works, why, commitArgs, openProject, readSettings, writeSettings, readTasks, keyOf };
