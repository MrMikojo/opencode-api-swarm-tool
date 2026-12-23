// Tests the whole tool in a temporary folder, with a pretend agent and no API use: npm test
"use strict";
const fs = require("fs"), os = require("os"), path = require("path"), http = require("http");
const { spawn, spawnSync, execFileSync } = require("child_process");
const ROOT = path.resolve(__dirname, ".."), BOARD = path.join(ROOT, "src", "board.js"), PORT = 4900 + (process.pid % 90);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "swarm test ")); // a space in the path, on purpose
let failed = 0, passed = 0, server;
const check = (name, ok, more) => { ok ? passed++ : failed++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "\n     " + String(more === undefined ? "" : typeof more === "string" ? more : JSON.stringify(more)).slice(0, 700)}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 30000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await wait(200); } }
function repo(name) {
  const dir = path.join(TMP, name); fs.mkdirSync(dir);
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main"); g("config", "user.name", "Test"); g("config", "user.email", "test@localhost"); g("config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\r\ntwo\r\nthree\r\n"); fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  g("add", "-A"); g("commit", "-q", "-m", "first");
  const data = path.join(dir, ".git", "opencode-swarm"); fs.mkdirSync(data);
  return { dir, g, data, agent: (a, f) => path.join(TMP, name + "-agents", a, f || ""),
    b: (...a) => { const r = spawnSync(process.execPath, [BOARD, ...a], { cwd: dir, encoding: "utf8" }); return { ok: r.status === 0, out: r.stdout + r.stderr }; } };
}

function boardTests() {
  const r = repo("board"); let x;
  fs.writeFileSync(path.join(r.data, "tasks.md"), "## 1. Change a\nDo it.\n\n## 2. Change b\nNeeds: 1\n\n## 3. Only for Bo\nOnly: bo\n\n## 4. Change a too\nx\n");
  fs.writeFileSync(path.join(r.data, "settings.json"), JSON.stringify({ base: "main", check: `node -e "process.exit(require('fs').existsSync('broken')?1:0)"` }));
  x = r.b("next", "Al"); check("next gives the first task with its text", x.ok && /has task 1/.test(x.out) && /Do it\./.test(x.out), x.out);
  x = r.b("next", "Bo"); check("a task that needs another waits; Only is respected", /has task 3/.test(x.out), x.out);
  x = r.b("next", "Cy"); check("the third agent gets the next free one", /has task 4/.test(x.out), x.out);
  x = r.b("next", "Di"); check("no free task is said clearly", !x.ok && /no free task/.test(x.out), x.out);
  x = r.b("done", "Al", "nothing"); check("done refuses when nothing changed", !x.ok && /changes nothing/.test(x.out), x.out);
  fs.writeFileSync(r.agent("al", "a.txt"), "ONE\ntwo\nthree\n"); // an editor that also flips the line endings
  x = r.b("step", "Al", "first line"); check("line endings are put back", x.ok && r.g("diff", "--shortstat", "main...al/1-change-a").includes("1 insertion"), x.out + r.g("diff", "--stat", "main...al/1-change-a"));
  x = spawnSync(process.execPath, [BOARD, "next", "Al"], { cwd: r.agent("al"), encoding: "utf8" }); x.out = x.stdout + x.stderr; check("next resumes an unfinished task, from the agent's own folder", /RESUME/.test(x.out), x.out);
  fs.writeFileSync(r.agent("al", "broken"), ""); x = r.b("done", "Al", "x"); check("done refuses when the check fails", !x.ok && /check failed/.test(x.out), x.out);
  fs.rmSync(r.agent("al", "broken")); x = r.b("done", "Al", "changed line one"); check("done hands it in", x.ok, x.out);
  fs.writeFileSync(r.agent("cy", "a.txt"), "uno\r\ntwo\r\nthree\r\n"); x = r.b("done", "Cy", "mine"); check("the second change of the same line is handed in", x.ok, x.out);
  x = r.b("merge", "1"); check("merge moves the main branch", x.ok && fs.readFileSync(path.join(r.dir, "a.txt"), "utf8").startsWith("ONE\r\n"), x.out);
  const before = r.g("rev-parse", "main"); x = r.b("merge", "4"); check("a clash changes nothing", !x.ok && /clashes/.test(x.out) && r.g("rev-parse", "main") === before, x.out);
  x = r.b("sendback", "4", "keep both"); check("send back", x.ok, x.out);
  x = r.b("next", "Al"); check("task 2 is free after task 1 is merged", /has task 2/.test(x.out), x.out); r.b("drop", "Al");
  fs.writeFileSync(path.join(r.data, "tasks.md"), "## 4. Change a too\nx\n");
  x = r.b("next", "Di"); check("another agent carries on, with remarks and the clash", /has task 4/.test(x.out) && /keep both/.test(x.out) && /CLASH/.test(x.out), x.out);
  spawnSync("git", ["merge", "main"], { cwd: r.agent("di") }); x = r.b("step", "Di", "x"); check("merge marks are never saved", !x.ok && /merge marks/.test(x.out), x.out);
  fs.writeFileSync(r.agent("di", "a.txt"), "ONE uno\r\ntwo\r\nthree\r\n"); x = r.b("done", "Di", "both kept"); check("a solved clash is handed in", x.ok, x.out);
  x = r.b("merge", "4"); check("and merged", x.ok && fs.readFileSync(path.join(r.dir, "a.txt"), "utf8").startsWith("ONE uno"), x.out);
  x = r.b("reopen", "4", "more"); check("a merged task can be reopened", x.ok && /has task 4/.test(r.b("next", "Al").out), x.out);
  r.b("break", "Al"); x = r.b("step", "Al", "x"); check("a stop request reaches the agent", /BREAK/.test(x.out), x.out);
  x = r.b("tidy", "--yes"); check("tidy keeps branches it does not own", x.ok && r.g("branch", "--list", "main").includes("main"), x.out);
}

const call = (method, p, body, headers) => new Promise((ok, no) => {
  const q = http.request({ host: "127.0.0.1", port: PORT, method, path: p, headers: Object.assign({ "X-Swarm-Tool": "1", "Content-Type": "application/json" }, headers) }, (res) => { let s = ""; res.on("data", (d) => (s += d)); res.on("end", () => { let j; try { j = JSON.parse(s); } catch (_) { j = s; } ok({ code: res.statusCode, j }); }); });
  q.on("error", no); q.end(body ? JSON.stringify(body) : undefined);
});
const post = (a, body, h) => call("POST", "/api/" + a, body || {}, h);
const manage = async () => (await call("GET", "/api/manage")).j;
const agent = async () => (await call("GET", "/api/state")).j.agents[0];

async function start(env) {
  server = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], { env: Object.assign({}, process.env, { SWARM_PORT: PORT, SWARM_CONFIG: path.join(TMP, "config", "config.json"), SWARM_FAKE_AGENT: path.join(__dirname, "fake-agent.js"), SWARM_HANG: 2, SWARM_MODELS_MS: 300, FAKE_MODELS: path.join(TMP, "models.txt"), XDG_STATE_HOME: path.join(TMP, "xdg") }, env), stdio: "ignore" });
  return until(() => call("GET", "/api/state").catch(() => null), 10000);
}
const stop = () => new Promise((r) => { server.on("exit", r); server.kill(); });

async function appTests() {
  const list = (s) => fs.writeFileSync(path.join(TMP, "models.txt"), s); list("fake/model-one\nfake/model-two\n");
  let x = await start(); check("the app starts without a project", x && x.j.project === "", x);
  x = await call("GET", "/"); check("the page is served", x.code === 200 && /Swarm Tool/.test(x.j));
  x = await post("demo", {}, { Origin: "http://evil.example" }); check("other websites are refused", x.code === 403, x);
  x = await call("GET", "/api/state", null, { Host: "evil.example" }); check("a foreign host name is refused", x.code === 403, x);
  x = await post("demo", {}, { "X-Swarm-Tool": "" }); check("a plain form post is refused", x.code === 403, x);
  x = await post("project", { dir: path.join(TMP, "nothing") }); check("a wrong folder gets a clear message", x.code === 400 && /no folder/.test(x.j.msg), x);
  x = await post("demo"); let m = await manage(); check("the example project opens with 3 tasks", x.code === 200 && m.tasks.length === 3 && m.tasks[2].status === "waiting", x);
  x = await post("task-save", { title: "Extra", body: "text\n## not a task", needs: "1" }); m = await manage(); check("a task can be added, its text cannot break the list", m.tasks.length === 4 && m.tasks[3].needs[0] === "1", m.tasks);
  x = await post("task-save", { num: "1", title: "One", needs: "4" }); check("tasks cannot wait for each other in a circle", x.code === 400, x);
  await post("task-move", { num: "4", up: true }); m = await manage(); check("tasks can be moved", m.tasks[2].num === "4", m.tasks.map((t) => t.num));
  await post("task-delete", { num: "4" }); m = await manage(); check("tasks can be deleted", m.tasks.length === 3);
  x = await post("add", { name: "Bad'); alert(1)", model: "fake/model-one" }); check("odd names are refused", x.code === 400, x);
  x = await post("add", { name: "Test Agent", model: "fake/model-one" }); check("an agent is added", x.code === 200, x);
  x = (await call("GET", "/api/catalog")).j; check("models are listed", x.models.fake && x.models.fake.length === 2, x);
  const version = async () => (await call("GET", "/api/state")).j.catalog, changed = (v) => until(async () => (await version()) !== v, 10000);
  let v = await version(); await wait(900); check("an unchanged list stays the same", (await version()) === v);
  list("fake/model-one\nfake/model-two\nother/new-model\n"); await changed(v); x = (await call("GET", "/api/catalog")).j; check("a newly connected provider shows up by itself", x.models.other && x.models.other[0] === "new-model", x);
  v = await version(); list("fake/model-one\nfake/model-two\n"); await changed(v); x = (await call("GET", "/api/catalog")).j; check("a disconnected provider goes away by itself", !x.models.other && x.models.fake.length === 2, x);
  v = await version(); fs.mkdirSync(path.join(TMP, "xdg", "opencode"), { recursive: true }); fs.writeFileSync(path.join(TMP, "xdg", "opencode", "model.json"), JSON.stringify({ favorite: [{ providerID: "fake", modelID: "model-two" }] })); await changed(v);
  x = (await call("GET", "/api/catalog")).j; check("a new favorite shows up by itself", x.favorites.fake && x.favorites.fake[0] === "model-two", x);
  v = await version(); fs.renameSync(path.join(TMP, "models.txt"), path.join(TMP, "gone.txt")); await wait(900); check("when OpenCode fails, the last good list stays", (await version()) === v); fs.renameSync(path.join(TMP, "gone.txt"), path.join(TMP, "models.txt"));
  await post("start", { agent: "test-agent" });
  m = await until(async () => { const l = await manage(); return l.tasks.filter((t) => t.status === "review").length === 2 && l; }); check("the agent does both free tasks and hands them in", !!m, await agent());
  let a = await until(async () => { const l = await agent(); return !l.running && l.exitInfo && l; }); check("it stops by itself when nothing is free", a && /no work left/.test(a.exitInfo), a);
  check("its use is counted", a && a.usage.req >= 2 && a.usage.tok >= 240, a && a.usage);
  x = await call("GET", "/api/diff?task=1"); check("the changes can be read", /from-task-1\.txt/.test(x.j.diff), x);
  x = await post("merge", { num: "1" }); check("merge from the page", x.code === 200, x);
  x = await post("sendback", { num: "2", note: "again" }); m = await manage(); check("send back from the page", m.tasks[1].status === "free" && m.tasks[1].note === "again", m.tasks[1]);
  await post("ask-plan", { text: "something", model: "fake/model-one" }); m = await until(async () => { const l = await manage(); return l.job && !l.job.running && l; }); check("AI planning answers", m && /First idea/.test(m.job.text), m && m.job);
  x = await post("plan-add", { tasks: [{ title: "First idea", body: "1. Do it." }] }); m = await manage(); check("only chosen ideas become tasks", m.tasks.length === 4, x);
  await stop();
  await start({ FAKE_SLOW: "1" }); x = (await call("GET", "/api/state")).j; check("project and agents are remembered", x.project && x.agents.length === 1, x);
  await post("start", { agent: "test-agent" }); await until(async () => /file written|still busy/.test(((await agent()).task || {}).step || ""));
  await post("stop", { agent: "test-agent" }); a = await until(async () => { const l = await agent(); return !l.running && l.exitInfo && l; }); check("Stop lands and the task is kept", a && a.exitInfo === "on a break" && a.task, a);
  await post("start", { agent: "test-agent" }); await until(async () => (await agent()).running); await wait(1500);
  await post("force", { agent: "test-agent" }); a = await agent(); check("Force stops at once and frees the task", !a.running && !a.task, a);
  const cfg = fs.readdirSync(path.join(TMP, "config")); check("nothing is written outside its own places", cfg.every((f) => /^(config\.json|demo-project(-agents)?)$/.test(f)), cfg);
  await stop();
}

(async () => {
  const only = process.argv[2]; // "board" or "app"; without it both run, side by side
  try {
    const other = only ? null : spawn(process.execPath, [__filename, "board"], { stdio: "inherit" });
    const ended = other && new Promise((r) => other.on("exit", r));
    if (only === "board") boardTests(); else await appTests();
    if (ended) check("the board tests", (await ended) === 0);
  } catch (e) { check("the test ran to its end", false, e.stack); }
  if (server) server.kill();
  await wait(300);
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { console.log("(could not remove " + TMP + ")"); }
  console.log(`${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
