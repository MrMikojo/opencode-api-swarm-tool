// OpenCode API Swarm Tool: start, stop, watch and manage several AI coding agents.
//   npm start      (or start-windows.cmd on Windows, start.sh elsewhere)
// It only listens on this computer. It never reads or stores API keys: OpenCode keeps those.
//
// Each agent is one `opencode run` in its own folder and on its own branch. Its output goes
// to a log file, so agents keep running when this app is closed. Stop asks an agent to stop
// at its next safe point; if it reaches none in STOP_MAX the app ends the run and saves the
// work. A run that ends too early is continued in the same session.
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFile, execFileSync } = require("child_process");
const { git, gitRaw, works, why, commitArgs, openProject, readSettings, writeSettings, readTasks, keyOf } = require("./project");

const ROOT = path.resolve(__dirname, "..");
const PORT = +(process.env.SWARM_PORT || 4850);
const CONFIG = process.env.SWARM_CONFIG || path.join(ROOT, "data", "config.json"); // only remembers which project is open
const BOARD = path.join(__dirname, "board.js");
const NODE = process.execPath;
const FAKE = process.env.SWARM_FAKE_AGENT || ""; // the self-test runs this script instead of OpenCode
const num = (k, d) => +(process.env[k] || d);
const SLOTS = 5; // places that are always shown; there can be more agents
const MAX_RESTARTS = 8;
const BREAK_GRACE = num("SWARM_BREAK_GRACE", 180); // seconds an agent gets to wrap up after it was told to stop
const STOP_MAX = num("SWARM_STOP_MAX", 600); // seconds after Stop before the app ends the run itself
const HANG = num("SWARM_HANG", 60); // seconds OpenCode may sit on a leftover background command
const SILENT = num("SWARM_SILENT", 1500); // seconds without output before a run counts as stuck
const MIN_RUN = num("SWARM_MIN_RUN", 45); // a run shorter than this is not continued by itself

// ---------- OpenCode ----------
// Returns [program, first arguments...]. On Windows `opencode` is a small .cmd file; the
// program behind it is started directly, because long prompts do not survive cmd.exe.
const { findOpenCode: realOpenCode } = require("./opencode");
const findOpenCode = () => (FAKE ? [NODE, FAKE] : realOpenCode());
let OPENCODE = findOpenCode();
// OpenCode does not tell anyone when a provider is connected or disconnected, so the
// list is read again every MODELS_MS while the page is open. Favorites are read each time.
const MODELS_MS = +(process.env.SWARM_MODELS_MS || 15000);
let MODELS = [], modelsAt = 0, loading = null;
function loadModels() {
  if (loading) return loading;
  if (!OPENCODE || !fs.existsSync(OPENCODE[0])) OPENCODE = findOpenCode();
  if (!OPENCODE) { MODELS = []; modelsAt = Date.now(); return Promise.resolve(); }
  return loading = new Promise((ok) => execFile(OPENCODE[0], [...OPENCODE.slice(1), "models"], { encoding: "utf8", timeout: 90000, windowsHide: true, maxBuffer: 1 << 26 }, (err, out) => {
    loading = null; modelsAt = Date.now();
    if (!err) MODELS = String(out || "").split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[\w.-]+\/\S+$/.test(s)); // after an error the last good list stays
    ok();
  }));
}
const providerOf = (m) => String(m || "").split("/")[0];
function catalog() {
  const models = {};
  for (const m of MODELS) (models[providerOf(m)] = models[providerOf(m)] || []).push(m.slice(providerOf(m).length + 1));
  const list = { models, favorites: favorites(), opencode: !!OPENCODE };
  return Object.assign(list, { version: require("crypto").createHash("sha1").update(JSON.stringify(list)).digest("hex") });
}
// Changes when a provider, model or favorite comes or goes: the page then loads the new list.
function catalogVersion() {
  if (Date.now() - modelsAt > MODELS_MS) loadModels();
  return catalog().version;
}
// The models you starred in OpenCode: {provider: [model, ...]}.
function favorites() {
  const out = {};
  try {
    const f = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "opencode", "model.json");
    for (const m of JSON.parse(fs.readFileSync(f, "utf8")).favorite || []) (out[m.providerID] = out[m.providerID] || []).push(m.modelID);
  } catch (_) {}
  return out;
}

// ---------- the open project and its agents ----------
const BLANK = { pid: 0, want: false, stopping: false, breakSeen: 0, stopAt: 0, problem: "", problemHard: false, restarts: 0, session: "", started: 0, exitInfo: "", runModel: "", counted: 0 };
let P = null, projectError = "", state = { agents: [], usage: {}, limits: {} };
let tails = {}; // key -> {pos, rest, lines, ...}
const stateFile = () => path.join(P.data, "agents.json");
const logFile = (a) => path.join(P.data, "logs", a.key + ".jsonl");
const folderOf = (a) => path.join(P.agents, a.key);
function save() { if (P) fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2)); }
function useProject(dir) {
  const next = openProject(dir); // throws a readable reason
  if (P && next.main !== P.main && state.agents.some((a) => alive(a.pid))) throw new Error("Stop all agents before you switch to another project.");
  P = next; projectError = ""; tails = {};
  state = { agents: [], usage: {}, limits: {} };
  try { Object.assign(state, JSON.parse(fs.readFileSync(stateFile(), "utf8"))); } catch (_) {}
  for (const a of state.agents) for (const k of Object.keys(BLANK)) if (a[k] === undefined) a[k] = BLANK[k];
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify({ project: P.main }, null, 2) + "\n");
  catchUp();
}
const find = (k) => state.agents.find((a) => a.key === k);
function alive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// ---------- the board (src/board.js) ----------
function boardSync(...args) {
  try { return execFileSync(NODE, [BOARD, ...args], { cwd: P.main, encoding: "utf8", timeout: 60000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) { return (e.stdout || "") + (e.stderr || e.message); }
}
// Setting up a folder or checking a merge can take minutes: never block the app on it.
function board(...args) {
  return new Promise((ok) => execFile(NODE, [BOARD, ...args], { cwd: P.main, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 26 }, (e, out, err) => ok({ ok: !e, msg: (String(out || "") + String(err || "")).trim() })));
}
function readBoard() { try { return Object.assign({ claims: [], done: [], wip: {}, notes: {} }, JSON.parse(fs.readFileSync(path.join(P.data, "board.json"), "utf8"))); } catch (_) { return { claims: [], done: [], wip: {}, notes: {} }; } }

// ---------- usage and reset times ----------
// Counted from the agents' own logs, by hour. Providers count per account, so agents
// on the same model share one count. Your own OpenCode chats are not in it.
const HOUR = 3600000;
const isFree = (m) => /[:-]free$/i.test(m);
const poolOf = (m) => (["openrouter", "requesty"].includes(providerOf(m)) && isFree(m) ? providerOf(m) + "/*free" : m);
// The last and next midnight in a time zone.
function midnights(tz) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" });
  const at0 = (t) => +f.format(t) === 0;
  let from = Math.floor(Date.now() / HOUR) * HOUR, next = from + HOUR;
  while (!at0(from)) from -= HOUR;
  while (!at0(next)) next += HOUR;
  return { from, next };
}
// Published rules, checked 2026-12-22. No `tz`: the provider gives no reset time.
function rulesOf(m) {
  const p = providerOf(m);
  if (p === "ollama") return { local: true };
  if (p === "openrouter") return isFree(m) ? { tz: "UTC", limit: 50 } : { paid: true };
  if (p === "google") return { tz: "America/Los_Angeles" };
  if (p === "groq") return { limit: 100 };
  if (p === "requesty") return isFree(m) ? { limit: 200 } : {};
  return {};
}
let dirty = false;
function tally(a, e) {
  const p = e.part || {};
  if (p.note) { const m = /^--- (?:start|continue) .* on (\S+) at /.exec(p.text || ""); if (m) a.runModel = m[1]; return; }
  const pool = poolOf(a.runModel || a.model);
  if (e.type === "error" || e.type === "retry") return learnLimit(pool, e.error || p.error || {}, e.timestamp || Date.now());
  if (e.type !== "step_finish" || !(e.timestamp > a.counted)) return;
  a.counted = e.timestamp; dirty = true;
  if (e.timestamp < Date.now() - 48 * HOUR) return;
  const tk = p.tokens || {}, hours = (state.usage[pool] = state.usage[pool] || {}), h = Math.floor(e.timestamp / HOUR) * HOUR;
  const u = (hours[h] = hours[h] || { req: 0, tok: 0, cached: 0, cost: 0 });
  u.req++; u.tok += (tk.input || 0) + (tk.output || 0) + (tk.reasoning || 0); u.cached += (tk.cache && tk.cache.read) || 0; u.cost += p.cost || 0;
  for (const k of Object.keys(hours)) if (+k < Date.now() - 48 * HOUR) delete hours[k];
}
// A refusal often says when the limit resets: "X-RateLimit-Reset":"<ms>" or "try again in 1h2m3s".
function learnLimit(pool, err, when) {
  const s = (String(err.message || "") + " " + String((err.response && err.response.body) || "")).replace(/\\"/g, '"');
  let until = +((/X-RateLimit-Reset"\s*:\s*"?(\d{13})/i.exec(s) || [])[1] || 0);
  const d = /(?:try again|retry) in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i.exec(s);
  if (!until && d) until = when + ((+d[1] || 0) * 3600 + (+d[2] || 0) * 60 + (+d[3] || 0)) * 1000;
  if (until - when < 120000) return; // a per-minute limit: gone before anyone reads it
  const n = +((/X-RateLimit-Limit"\s*:\s*"?(\d+)/i.exec(s) || [])[1] || 0), old = state.limits[pool] || {};
  if (old.until === until) return;
  state.limits[pool] = { until, limit: n || old.limit || 0 }; dirty = true;
}
function usageOf(a) {
  const m = alive(a.pid) && a.runModel ? a.runModel : a.model, pool = poolOf(m), r = rulesOf(m), l = state.limits[pool] || {};
  const day = r.tz ? midnights(r.tz) : null, from = day ? day.from : Date.now() - 24 * HOUR;
  const out = { req: 0, tok: 0, cached: 0, cost: 0, sinceReset: !!day, local: !!r.local, paid: !!r.paid };
  for (const [h, u] of Object.entries(state.usage[pool] || {})) if (+h >= from) for (const k of ["req", "tok", "cached", "cost"]) out[k] += u[k];
  out.blocked = l.until > Date.now();
  out.reset = out.blocked ? l.until : day ? day.next : 0;
  const limit = l.limit || r.limit || 0;
  out.limit = out.req > limit ? 0 : limit; // more went through than that: this account has a higher limit
  return out;
}
// Count what ran while the app was closed (the terminal only reads the end of a log).
function catchUp() {
  for (const a of state.agents) {
    let text = "";
    try { text = fs.readFileSync(logFile(a), "utf8"); } catch (_) { continue; }
    for (const l of text.split("\n")) { let e; try { e = JSON.parse(l); } catch (_) { continue; } if (e && typeof e === "object") tally(a, e); }
  }
  save();
}

// ---------- logs ----------
function pushLine(key, kind, text) {
  const t = tails[key];
  for (const piece of String(text).replace(/\r/g, "").split("\n")) t.lines.push({ kind, text: piece.length > 400 ? piece.slice(0, 400) + " ..." : piece });
  if (t.lines.length > 500) t.lines.splice(0, t.lines.length - 500);
}
// Provider errors in plain words (OpenRouter free models rate-limit, Requesty balance ...).
function problemText(a, err) {
  const prov = providerOf(a.runModel || a.model); // the model it ran on, not one picked since
  const NAMES = { openrouter: "OpenRouter", requesty: "Requesty", nvidia: "NVIDIA", opencode: "OpenCode", google: "Google", groq: "Groq", deepseek: "DeepSeek", ollama: "Ollama" };
  const P = NAMES[prov] || prov.charAt(0).toUpperCase() + prov.slice(1);
  const code = (err && (err.status || (err.data && err.data.statusCode))) || 0;
  const msg = String((err && (err.message || (err.data && err.data.message))) || "");
  const big = /request too large.*?limit (\d+), requested (\d+)/i.exec(msg);
  if (big) return { hard: true, text: `${P}: an agent's messages are too big for this model on your plan (${(+big[2]).toLocaleString("en-US")} tokens, the limit is ${(+big[1]).toLocaleString("en-US")} a minute). Waiting won't help. Pick another provider or model.` };
  if (/free.?(usage )?limit/i.test(msg + ((err && err.type) || ""))) return { hard: true, text: `${P}: the free use of this model is used up for now. Wait for it to reset, or pick another provider or model.` };
  if (/per.?day/i.test(msg)) return { hard: true, text: `${P}: the free daily limit is used up${prov === "openrouter" ? " (adding 10 credits on OpenRouter unlocks 1000 free requests a day)" : ""}. Pick another provider or model, or wait until tomorrow.` };
  if (code === 429 || /rate.?limit/i.test(msg)) return { hard: false, text: `${P} is rate-limiting this model (too many requests${/free/i.test((a.runModel || a.model) + msg) ? "; free models only allow a few a minute" : ""}). It keeps retrying. Pick a paid model or another provider for steady work.` };
  if (code === 402 || /balance|quota|credit/i.test(msg)) return { hard: true, text: `${P}: your account balance is too low. Top up on ${P}'s website, or pick another provider.` };
  if (code === 401 || code === 403 || /api key|unauthori[sz]ed|forbidden/i.test(msg)) return { hard: true, text: `${P} refused the API key. Log in again in OpenCode (opencode auth login), or pick another provider.` };
  if (code === 404 || /not found/i.test(msg)) return { hard: true, text: `${P} can't find this model for your account. Pick another model.` };
  return { hard: false, text: `${P} error: ${msg.slice(0, 200) || "see the terminal"}` };
}
function setProblem(a, err, when) {
  if (when && a.started && when < a.started) return; // an old run's error, read back after an app restart
  const p = problemText(a, err); a.problem = p.text; a.problemHard = p.hard;
  if (p.hard && alive(a.pid)) a.autoStop = true; // retrying can't help: the watchdog stops it
  save();
}
function brief(v, n) { const s = typeof v === "string" ? v : JSON.stringify(v); return !s ? "" : s.length > n ? s.slice(0, n) + " ..." : s; }
function parseEvent(a, line) {
  let e;
  try { e = JSON.parse(line); } catch (_) { if (line.trim()) pushLine(a.key, "raw", line); return; }
  if (!e || typeof e !== "object") return;
  tally(a, e);
  const p = e.part || {};
  const t = tails[a.key];
  if (!p.note) { t.last = e.type; t.reason = p.reason || ""; if (e.timestamp) t.at = e.timestamp; if (e.type === "step_finish") t.finished = e.timestamp || Date.now(); }
  if (e.sessionID && !a.session) { a.session = e.sessionID; save(); }
  switch (e.type) {
    case "text": if (p.text) pushLine(a.key, p.note ? "note" : "say", p.text); break;
    case "reasoning": if (p.text) pushLine(a.key, "think", p.text); break;
    case "tool_use": {
      const s = p.state || {}; const inp = s.input || {};
      const what = inp.command || inp.filePath || inp.path || inp.pattern || inp.url || inp.description || brief(inp, 160);
      pushLine(a.key, "tool", `$ ${p.tool}: ${what}`);
      const seen = String(s.output || "") + String(s.error || "");
      if (/^BREAK:/m.test(seen) && a.stopping && !a.breakSeen) { a.breakSeen = Date.now(); save(); }
      if (s.status === "error") pushLine(a.key, "err", brief(s.error || s.output, 600));
      else if (s.output && (p.tool === "bash" || p.tool === "shell")) {
        const isBreak = /BREAK:/.test(s.output);
        pushLine(a.key, isBreak ? "note" : "out", brief(s.output, 900));
      }
      break;
    }
    case "retry": setProblem(a, e.error || p.error || {}, e.timestamp); break;
    case "step_finish": if (a.problem && !a.problemHard) { a.problem = ""; save(); } break;
    case "error": setProblem(a, e.error || p.error || {}, e.timestamp); pushLine(a.key, "err", problemText(a, e.error || p.error || {}).text); break;
  }
}
function readLog(a) {
  if (!tails[a.key]) tails[a.key] = { pos: 0, rest: "", lines: [], last: "", reason: "", at: 0 };
  const t = tails[a.key];
  const file = logFile(a);
  let size = 0;
  try { size = fs.statSync(file).size; } catch (_) { return; }
  if (size < t.pos) { t.pos = 0; t.rest = ""; t.lines = []; }
  if (size === t.pos) return;
  const start = Math.max(t.pos, size - 2000000);
  const fd = fs.openSync(file, "r"); const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd);
  t.pos = size;
  const parts = (t.rest + buf.toString("utf8")).split("\n");
  t.rest = parts.pop();
  for (const l of parts) parseEvent(a, l);
  if (dirty) { dirty = false; save(); }
}
function note(a, text) { fs.appendFileSync(logFile(a), JSON.stringify({ type: "text", part: { text, note: true } }) + "\n"); }

// ---------- start / stop ----------
// An MSYS folder on Windows can hold a script named just "cmd". Ahead of System32 it makes
// `cmd /c ...` open a "Pick an app" window, so agents get such folders last.
function agentPath(p) {
  const dirs = p.split(path.delimiter), msys = (d) => /[\\/]msys2?(64)?[\\/]usr[\\/]bin[\\/]?$/i.test(d);
  return [...dirs.filter((d) => !msys(d)), ...dirs.filter(msys)].join(path.delimiter);
}
function fill(template, values) { return fs.readFileSync(path.join(ROOT, "templates", template), "utf8").replace(/\r\n/g, "\n").replace(/\{(\w+)\}/g, (m, k) => (k in values ? values[k] : m)).trim(); }
const quote = (s) => `"${s}"`;
function promptFor(a) {
  const s = P.settings;
  return fill("agent.md", {
    agent: a.name.replace(/\s+/g, "-"), folder: folderOf(a), project: P.main, base: s.base, board: `node ${quote(BOARD)}`,
    check: s.check ? `The project's check is \`${s.check}\`. \`done\` runs it and refuses while it fails, so run it yourself first.` : "The project has no automatic check, so prove your work yourself: run it, test it, and say in your summary what you ran and what came out.",
    extra: s.extra ? "\nRULES OF THIS PROJECT\n" + s.extra : "",
  });
}
function agentEnv() {
  const env = Object.assign({}, process.env), pk = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
  env[pk] = path.dirname(NODE) + path.delimiter + agentPath(env[pk] || "");
  return env;
}
const starting = new Set();
async function startAgent(a) {
  if (alive(a.pid) || starting.has(a.key)) return "already running";
  OPENCODE = OPENCODE || findOpenCode();
  if (!OPENCODE) return "OpenCode was not found. Install it (see the README), then press Start again.";
  starting.add(a.key);
  try {
    if (!fs.existsSync(path.join(folderOf(a), ".git"))) {
      const r = await board("setup", a.key);
      if (!fs.existsSync(path.join(folderOf(a), ".git"))) return "Could not make the agent's folder: " + r.msg;
    }
    boardSync("unbreak", a.key);
    Object.assign(a, { stopping: false, breakSeen: 0, stopAt: 0, problem: "", problemHard: false, restarts: 0, session: "" });
    return launch(a, false);
  } finally { starting.delete(a.key); }
}
function launch(a, resume) {
  if (tails[a.key]) tails[a.key].at = Date.now();
  const args = [...OPENCODE.slice(1), "run", "-m", a.model, "--format", "json", "--auto", "--thinking", "--title", "Swarm " + a.name];
  if (resume && a.session) args.push("--session", a.session, "continue");
  else { a.session = ""; args.push(promptFor(a)); }
  note(a, `--- ${resume ? "continue" : "start"} ${a.name} on ${a.model} at ${new Date().toLocaleString()} ---`);
  const fd = fs.openSync(logFile(a), "a");
  const child = spawn(OPENCODE[0], args, { cwd: folderOf(a), env: agentEnv(), detached: true, windowsHide: true, stdio: ["ignore", fd, fd] });
  fs.closeSync(fd);
  child.on("error", (e) => { a.pid = 0; a.want = false; a.exitInfo = "stopped: could not start OpenCode (" + e.message + ")"; save(); });
  child.unref();
  Object.assign(a, { pid: child.pid || 0, runModel: a.model, want: true, started: Date.now(), exitInfo: "" });
  save();
  return `${a.name} started`;
}
function requestStop(a) {
  if (!alive(a.pid)) { a.want = false; a.stopping = false; save(); return `${a.name} is not running`; }
  boardSync("break", a.key);
  if (a.stopping) return `${a.name} is already stopping`;
  a.stopping = true; a.want = false; a.stopAt = Date.now(); save();
  note(a, `--- Stop pressed: it stops at its next safe point, at the latest in about ${Math.ceil(STOP_MAX / 60)} min ---`);
  return `${a.name} will stop at its next safe point`;
}
function kill(a) {
  if (alive(a.pid)) {
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(a.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else process.kill(-a.pid, "SIGKILL"); // the run and everything it started
    } catch (_) {}
  }
  a.pid = 0;
}
// Commit what the agent left unsaved on its branch; with `free`, also give its task back.
function saveWork(a, free) {
  const dir = folderOf(a);
  if (!fs.existsSync(path.join(dir, ".git"))) return "";
  let saved = "";
  try {
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], dir);
    if (works(["rev-parse", "--verify", "MERGE_HEAD"], dir)) git(["merge", "--abort"], dir); // half a merge is not worth keeping
    if (branch !== "HEAD" && branch !== P.settings.base && git(["status", "--porcelain"], dir)) {
      git(["add", "-A"], dir);
      git(commitArgs(["commit", "-q", "-m", "Work in progress: the run was ended, carry on from here"], dir), dir);
      saved = ` Its unsaved work was saved on ${branch}.`;
    }
  } catch (e) { saved = " (could not save its unsaved work: " + why(e).slice(0, 160) + ")"; }
  if (free) { const out = boardSync("drop", a.key); if (/free again/.test(out)) saved += " " + out.trim(); }
  return saved;
}
// End a run for good: `reason` goes on the card and in its terminal.
function endRun(a, reason, free) {
  kill(a);
  Object.assign(a, { want: false, stopping: false, breakSeen: 0, stopAt: 0, exitInfo: reason }); save();
  const saved = saveWork(a, free);
  note(a, `--- ${reason.charAt(0).toUpperCase() + reason.slice(1).replace(/\.$/, "")}.${saved} ---`);
  return reason.replace(/\.$/, "") + "." + saved;
}

// Watchdog: an agent whose run ends while it should still work is continued in
// the same session (up to MAX_RESTARTS); after a Stop it stays off.
setInterval(() => {
  if (!P) return;
  for (const a of state.agents) {
    readLog(a);
    const now = Date.now(), tail = tails[a.key] || {};
    if (a.autoStop) {
      a.autoStop = false;
      if (alive(a.pid)) endRun(a, "stopped: " + a.problem, true);
      continue;
    }
    if (alive(a.pid)) {
      const quiet = now - Math.max(tail.at || 0, a.started);
      const turnOver = tail.last === "background_wait" || (tail.last === "step_finish" && tail.reason === "stop");
      const hung = (turnOver && quiet > HANG * 1000) || quiet > SILENT * 1000;
      if (a.stopping) {
        // Finished its turn, or told to stop long enough ago: the break starts now. It keeps its task.
        const limit = (a.stopAt || now) + STOP_MAX * 1000;
        const overdue = now > limit, between = turnOver || (tail.finished || 0) > limit; // a step just ended
        if ((a.breakSeen && turnOver && quiet > 5000) || (a.breakSeen && now - a.breakSeen > BREAK_GRACE * 1000) || hung || (overdue && (between || now > limit + 120000)))
          endRun(a, "on a break", false);
        continue;
      }
      if (!hung) continue;
      note(a, turnOver ? "--- It was done but OpenCode kept waiting on a leftover background command: closed that run ---" : `--- No output for ${Math.round(quiet / 60000)} min: closed the stuck run ---`);
      kill(a); a.pid = -1; // handled as an ended run just below
    }
    if (a.pid) {
      const ranFor = (now - a.started) / 1000;
      a.pid = 0;
      if (ranFor > 1800) a.restarts = 0; // it did real work: the restart limit is only for runs that keep dying
      const recent = (tail.lines || []).slice(-40).map((l) => l.text).join(" ");
      const noWork = /no free task/i.test(recent);
      if (a.stopping) endRun(a, "on a break", false);
      else if (a.problemHard) endRun(a, "stopped: " + a.problem, true);
      else if (a.want && !noWork && a.restarts < MAX_RESTARTS && ranFor > MIN_RUN) {
        a.restarts++; a.exitInfo = `run ended after ${Math.round(ranFor)} s, continuing (${a.restarts}/${MAX_RESTARTS})`; save(); launch(a, true);
      } else endRun(a, noWork ? "finished: no work left for it" : ranFor <= MIN_RUN ? `ended after ${Math.round(ranFor)} s (see its terminal)` : "ended", true);
      save();
    }
  }
}, 2000);

// ---------- Manage: tasks, reviews, settings ----------
function writeTasks(list) {
  const text = list.map((t) => {
    const body = String(t.body || "").replace(/\r\n/g, "\n").replace(/^(?:Needs|Only):.*\n?/gim, "").replace(/^## /gm, "### ").trim();
    return `## ${t.num}. ${t.title}\n${t.needs.length ? `Needs: ${t.needs.join(", ")}\n` : ""}${t.only.length ? `Only: ${t.only.join(", ")}\n` : ""}${body}\n`;
  }).join("\n");
  fs.writeFileSync(P.tasksFile + ".tmp", text); fs.renameSync(P.tasksFile + ".tmp", P.tasksFile);
}
function manageInfo() {
  const b = readBoard(), tasks = readTasks(P);
  const status = (t) => {
    const c = b.claims.find((x) => x.num === t.num);
    if (c) return { status: c.status, agent: c.agent, step: c.step, summary: c.summary || "", failing: !!c.failing, branch: c.branch };
    if (b.done.includes(t.num)) return { status: "merged" };
    return { status: t.needs.some((n) => !b.done.includes(n) && tasks.some((x) => x.num === n)) ? "waiting" : "free", kept: !!b.wip[t.num], note: b.notes[t.num] || "" };
  };
  return {
    project: P.main, agents: P.agents, tasksFile: P.tasksFile, settings: P.settings, names: state.agents.map((a) => ({ key: a.key, name: a.name })),
    tasks: tasks.map((t) => Object.assign({}, t, { body: t.body.replace(/^(?:Needs|Only):.*\n?/gim, "").trim() }, status(t))), job, managerPrompt: fill("manager.md", managerValues()),
  };
}
const managerValues = () => ({ project: P.main, base: P.settings.base, board: `node ${quote(BOARD)}`, tasks: P.tasksFile, check: P.settings.check || "(none set)" });
function diffOf(n) {
  const c = readBoard().claims.find((x) => x.num === n);
  if (!c) return "";
  const range = `${P.settings.base}...${c.branch}`, full = gitRaw(["diff", range], P.main);
  return gitRaw(["diff", "--stat", range], P.main) + "\n" + (full.length > 400000 ? full.slice(0, 400000) + `\n... (cut here; see it all with: git diff ${range})` : full);
}
function saveTask(b) {
  const list = readTasks(P), board = readBoard(), title = String(b.title || "").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!title) return "Give the task a title.";
  const known = (n) => list.some((t) => t.num === n);
  const needs = String(b.needs || "").split(/[^\d]+/).filter(Boolean);
  const bad = needs.filter((n) => !known(n) || n === b.num);
  if (bad.length) return `"Wait for" names a task that is not in the list: ${bad.join(", ")}.`;
  const t = { title, body: String(b.body || ""), needs, only: b.only ? [keyOf(b.only)] : [] };
  const old = list.find((x) => x.num === b.num);
  if (old) Object.assign(old, t);
  else list.push(Object.assign(t, { num: String(Math.max(0, ...list.map((x) => +x.num), ...board.done.map(Number)) + 1) }));
  const loop = (n, seen) => seen.includes(n) || (list.find((x) => x.num === n) || { needs: [] }).needs.some((m) => loop(m, [...seen, n]));
  if (needs.length && loop(old ? old.num : list[list.length - 1].num, [])) return "These tasks would wait for each other forever. Change \"Wait for\".";
  writeTasks(list);
  return "";
}

// Optional AI help: one question to a model of your choice, answered in a scratch copy of the
// project, so it can read the code but cannot change your files. Nothing is applied by itself.
let job = null; // {kind, model, running, text, error}
let jobChild = null;
async function ask(kind, model, prompt) {
  OPENCODE = OPENCODE || findOpenCode();
  if (!OPENCODE) return "OpenCode was not found. Install it first (see the README).";
  if (job && job.running) return "The AI is still answering the last question.";
  const mine = (job = { kind, model, running: true, text: "", error: "" });
  const dir = path.join(P.agents, "_helper");
  if (!fs.existsSync(path.join(dir, ".git"))) { const r = await board("setup", "_helper"); if (!r.ok) { mine.running = false; mine.error = r.msg; return ""; } }
  try { git(["reset", "-q", "--hard"], dir); git(["checkout", "-q", "--detach", P.settings.base], dir); } catch (_) {}
  const child = (jobChild = spawn(OPENCODE[0], [...OPENCODE.slice(1), "run", "-m", model, "--format", "json", "--title", "Swarm helper", prompt], { cwd: dir, env: agentEnv(), windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] }));
  let buf = "";
  const take = (d) => {
    buf += d; const lines = buf.split("\n"); buf = lines.pop();
    for (const l of lines) { let e; try { e = JSON.parse(l); } catch (_) { continue; } const p = (e && e.part) || {}; if (e.type === "text" && p.text) mine.text += p.text + "\n"; if (e.type === "error") mine.error = problemText({ model }, e.error || p.error || {}).text; }
  };
  child.stdout.setEncoding("utf8"); child.stdout.on("data", take); child.stderr.on("data", () => {});
  const timer = setTimeout(() => { mine.error = "The AI took longer than 10 minutes and was stopped."; kill({ pid: child.pid }); }, 600000);
  child.on("error", (e) => { mine.error = e.message; mine.running = false; clearTimeout(timer); });
  child.on("close", () => { clearTimeout(timer); take("\n"); mine.running = false; if (!mine.text && !mine.error) mine.error = "The model gave no answer. Try another one."; });
  return "";
}

// A small project to try the tool with, without touching your own work.
function makeDemo() {
  const dir = path.join(path.dirname(CONFIG), "demo-project");
  if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.cpSync(path.join(ROOT, "templates", "demo"), dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir); git(["add", "-A"], dir); git(commitArgs(["commit", "-q", "-m", "Demo project"], dir), dir);
    const p = openProject(dir);
    fs.renameSync(path.join(dir, "tasks.md"), p.tasksFile);
    git(["rm", "-q", "--cached", "tasks.md"], dir); git(commitArgs(["commit", "-q", "-m", "Tasks live in the tool"], dir), dir);
    p.settings.check = "node test.js"; writeSettings(p, p.settings);
  }
  return dir;
}

// ---------- http ----------
function info(a) {
  const c = readBoard().claims.find((x) => keyOf(x.agent) === a.key && x.status === "working");
  return {
    name: a.name, key: a.key, slot: a.slot, model: a.model, provider: providerOf(a.model), running: alive(a.pid), starting: starting.has(a.key), stopping: a.stopping,
    started: a.started, breakSeen: a.breakSeen, stopAt: a.stopAt, stopMax: STOP_MAX, grace: BREAK_GRACE, problem: a.problem, exitInfo: a.exitInfo, usage: usageOf(a),
    task: c ? { num: c.num, title: c.title, step: c.step } : null, lines: (tails[a.key] && tails[a.key].lines.slice(-200)) || [],
  };
}
function send(res, code, obj, type) {
  res.writeHead(code, { "Content-Type": type || "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY" });
  res.end(typeof obj === "string" || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
}
function readBody(req) { return new Promise((r) => { let b = ""; req.on("data", (d) => { b += d; if (b.length > 2e6) req.destroy(); }); req.on("end", () => { try { r(JSON.parse(b || "{}") || {}); } catch (_) { r({}); } }); req.on("error", () => r({})); }); }
const MODEL_RE = /^[\w.-]+\/[\w.:/@#-]+$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,23}$/;
// This app can start programs, so other web pages must not be able to talk to it: only
// requests that come from its own page, at its own address, are answered.
const OWN = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
function trusted(req) {
  if (!OWN.includes(req.headers.host)) return false;
  if (req.headers.origin && !OWN.some((h) => req.headers.origin === "http://" + h)) return false;
  return req.method === "GET" || req.headers["x-swarm-tool"] === "1"; // other sites cannot send this header
}

const NEEDS_NO_PROJECT = ["project", "demo"];
const actions = {
  project: (b) => { useProject(String(b.dir || "").trim().replace(/^"|"$/g, "")); return "Project opened."; },
  demo: () => { useProject(makeDemo()); return "The example project is open."; },
  add: (b) => {
    const name = String(b.name || "").trim(), key = keyOf(name);
    if (!NAME_RE.test(name) || !key) throw new Error("Give the agent a name with letters and numbers (24 at most).");
    if (find(key) || key.startsWith("_")) throw new Error(`There is already an agent called ${name}.`);
    if (!MODEL_RE.test(String(b.model || ""))) throw new Error("Pick a provider and a model.");
    state.agents.push(Object.assign({}, BLANK, { name, key, model: b.model, slot: placeFor(b.slot), counted: Date.now() })); save();
    return `${name} added. Press Start when you want it to work.`;
  },
  settings: (b) => {
    const s = readSettings(P), base = String(b.base || s.base).trim();
    if (!works(["rev-parse", "--verify", "refs/heads/" + base], P.main)) throw new Error(`There is no branch called ${base}.`);
    for (const k of ["check", "setup", "extra"]) if (typeof b[k] === "string") s[k] = b[k].trim();
    s.base = base; P.settings = s; writeSettings(P, s);
    return "Settings saved. Agents use them from their next start.";
  },
  "task-save": (b) => { const bad = saveTask(b); if (bad) throw new Error(bad); return "Task saved."; },
  "task-delete": (b) => {
    if (readBoard().claims.some((c) => c.num === b.num)) throw new Error("An agent is on this task or it waits for review. Finish that first.");
    writeTasks(readTasks(P).filter((t) => t.num !== b.num).map((t) => Object.assign(t, { needs: t.needs.filter((n) => n !== b.num) })));
    return "Task deleted.";
  },
  "task-move": (b) => {
    const l = readTasks(P), i = l.findIndex((t) => t.num === b.num), j = i + (b.up ? -1 : 1);
    if (i < 0 || j < 0 || j >= l.length) return "";
    [l[i], l[j]] = [l[j], l[i]]; writeTasks(l); return "";
  },
  merge: async (b) => { const r = await board("merge", String(b.num)); if (!r.ok) throw new Error(r.msg); return `Task ${b.num} is merged into ${P.settings.base}.`; },
  sendback: async (b) => { const r = await board("sendback", String(b.num), String(b.note || "")); if (!r.ok) throw new Error(r.msg); return r.msg; },
  reopen: async (b) => { const r = await board("reopen", String(b.num), String(b.note || "")); if (!r.ok) throw new Error(r.msg); return r.msg; },
  tidy: async () => (await board("tidy", "--yes")).msg,
  "ask-plan": async (b) => {
    if (!MODEL_RE.test(String(b.model || ""))) throw new Error("Pick a model first.");
    if (!String(b.text || "").trim()) throw new Error("Write what you want to have built.");
    const bad = await ask("plan", b.model, fill("plan.md", { goal: String(b.text).trim(), existing: readTasks(P).map((t) => `- ${t.title}`).join("\n") || "(none)", check: P.settings.check || "(none)" }));
    if (bad) throw new Error(bad); return "";
  },
  "ask-review": async (b) => {
    if (!MODEL_RE.test(String(b.model || ""))) throw new Error("Pick a model first.");
    const t = readTasks(P).find((x) => x.num === b.num), c = readBoard().claims.find((x) => x.num === b.num);
    if (!t || !c) throw new Error("This task is not waiting for review.");
    const file = path.join(P.agents, "_helper", ".swarm-review.diff"); // too long for a command line
    if (!fs.existsSync(path.dirname(file))) { const r = await board("setup", "_helper"); if (!r.ok) throw new Error(r.msg); }
    fs.writeFileSync(file, diffOf(b.num));
    const bad = await ask("review-" + b.num, b.model, fill("review.md", { title: t.title, body: t.body, summary: c.summary || "", failing: c.failing ? "The agent says it is unfinished." : "", diff: ".swarm-review.diff" }));
    if (bad) throw new Error(bad); return "";
  },
  "ask-stop": () => { if (job && job.running && jobChild) { job.error = "Stopped."; kill({ pid: jobChild.pid }); } return ""; },
  "ask-clear": () => { if (!job || !job.running) job = null; return ""; },
  "plan-add": (b) => {
    const list = Array.isArray(b.tasks) ? b.tasks : []; let n = 0;
    for (const t of list) if (!saveTask({ title: t.title, body: t.body })) n++;
    job = null; return `${n} task${n === 1 ? "" : "s"} added.`;
  },
  // one agent
  start: (b, a) => startAgent(a),
  stop: (b, a) => requestStop(a),
  force: (b, a) => endRun(a, "force stopped", true),
  model: (b, a) => { if (!MODEL_RE.test(String(b.model || ""))) throw new Error("Pick a model."); a.model = b.model; save(); return alive(a.pid) ? "Model saved: used from its next start." : "Model saved."; },
  clear: (b, a) => { fs.writeFileSync(logFile(a), ""); tails[a.key] = { pos: 0, rest: "", lines: [], last: "", reason: "", at: Date.now() }; return ""; },
  delete: (b, a) => {
    if (alive(a.pid) || starting.has(a.key)) throw new Error(`Stop ${a.name} first.`);
    boardSync("drop", a.key); boardSync("unbreak", a.key);
    state.agents = state.agents.filter((x) => x !== a); save();
    return `${a.name} removed. Its folder and work are kept.`;
  },
};
// The first free place, or the one that was clicked. There is no limit; the page scrolls sideways after five.
function placeFor(wanted) {
  const used = state.agents.map((x) => x.slot);
  if (Number.isInteger(wanted) && wanted >= 0 && wanted <= Math.max(SLOTS, ...used) + 1 && !used.includes(wanted)) return wanted;
  let i = 0; while (used.includes(i)) i++; return i;
}
const FOR_AGENT = ["start", "stop", "force", "model", "clear", "delete"];

const server = http.createServer(async (req, res) => {
  if (!trusted(req)) return send(res, 403, { msg: "Only the tool's own page may do this." });
  const url = new URL(req.url, "http://" + OWN[0]);
  try {
    if (req.method === "GET") {
      if (url.pathname === "/" || url.pathname === "/index.html") return send(res, 200, fs.readFileSync(path.join(ROOT, "public", "index.html")), "text/html; charset=utf-8");
      if (url.pathname === "/api/catalog") { if (!modelsAt || url.searchParams.has("fresh")) await loadModels(); return send(res, 200, catalog()); }
      if (url.pathname === "/api/state") return send(res, 200, P ? { catalog: catalogVersion(), project: P.main, agents: state.agents.map(info), slots: SLOTS, review: readBoard().claims.filter((c) => c.status === "review").length, free: manageInfo().tasks.filter((t) => t.status === "free").length } : { catalog: catalogVersion(), project: "", error: projectError, agents: [], slots: SLOTS });
      if (P && url.pathname === "/api/manage") return send(res, 200, manageInfo());
      if (P && url.pathname === "/api/diff") return send(res, 200, { diff: diffOf(String(url.searchParams.get("task"))) });
      return send(res, 404, { msg: "not found" });
    }
    const name = url.pathname.replace(/^\/api\//, ""), body = await readBody(req);
    if (req.method !== "POST" || !Object.prototype.hasOwnProperty.call(actions, name)) return send(res, 404, { msg: "not found" });
    if (!P && !NEEDS_NO_PROJECT.includes(name)) throw new Error("Open a project first.");
    const a = FOR_AGENT.includes(name) ? find(body.agent) : null;
    if (FOR_AGENT.includes(name) && !a) throw new Error("There is no such agent.");
    send(res, 200, { msg: (await actions[name](body, a)) || "" });
  } catch (e) { send(res, 400, { msg: String(e.message || e).replace(/^ERROR: /, "") }); }
});
function openPage() {
  if (!process.argv.includes("--open")) return;
  const c = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  spawn(c, ["http://127.0.0.1:" + PORT], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}
server.on("error", (e) => {
  if (e.code === "EADDRINUSE") { console.log(`Something already runs at http://127.0.0.1:${PORT}, probably this tool. Opening that page.\nIf it is another program, set SWARM_PORT to another number.`); openPage(); return; }
  throw e;
});
try { const last = JSON.parse(fs.readFileSync(CONFIG, "utf8")).project; if (last) useProject(last); } catch (e) { if (e.code !== "ENOENT") projectError = e.message; }
server.listen(PORT, "127.0.0.1", () => {
  const at = "http://127.0.0.1:" + PORT;
  console.log(`OpenCode API Swarm Tool: ${at}\nClose this window to close the tool. Agents that are running keep running.`);
  if (!OPENCODE) console.log("NOTE: OpenCode was not found yet. Install it before you start an agent.");
  loadModels();
  openPage();
});
