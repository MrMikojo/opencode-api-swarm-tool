#!/usr/bin/env node
// The task board. Every agent works in its OWN folder (a Git worktree) on its OWN
// branch, so several can run at once without touching each other's files.
//
//   node board.js status                      who is on what, and what clashes
//   node board.js show <task>                 the text of a task
//   node board.js next <Agent>                take the next free task (or get your unfinished one back)
//   node board.js step <Agent> "<note>"       save your work so far
//   node board.js done <Agent> "<summary>"    hand the task in (your check command must pass)
//   node board.js done <Agent> --failing "<what fails and what you tried>"
//   node board.js drop <Agent>                give the task back (work is kept)
// For the person in charge (the app has buttons for these):
//   node board.js merge <task>                merge, check the result, and only then move your main branch
//   node board.js sendback <task> "<note>"    back to the queue with your remarks
//   node board.js reopen <task> "<note>"      a merged task needs more work
//   node board.js setup <Agent> | break <Agent> | unbreak <Agent> | tidy [--yes]
"use strict";
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { git, gitRaw, works, why, commitArgs, openProject, readTasks, keyOf } = require("./project");

const STALE_MS = 2 * 60 * 60 * 1000;
const CHECK_MS = +(process.env.SWARM_CHECK_MS || 15 * 60 * 1000);
let holding = "";
const release = () => { if (holding) { try { fs.rmdirSync(holding); } catch (_) {} holding = ""; } };
process.on("exit", release);
function die(msg) { console.error("ERROR: " + msg); process.exit(1); }

let P;
try { P = openProject(process.cwd()); } catch (e) { die(e.message); }
const BASE = P.settings.base;
const BOARD = path.join(P.data, "board.json");
const breakFile = (agent) => path.join(P.data, "break", keyOf(agent));
const onBreak = (agent) => fs.existsSync(breakFile(agent));
const BREAK_MSG = "BREAK: you were asked to stop at this safe point. Save your work with step if something is unsaved, start nothing new, and end your turn now with one short closing message.";
const folderOf = (agent) => path.join(P.agents, keyOf(agent));
const now = () => new Date().toISOString();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// One writer at a time: making a folder either works or fails, so it can be the lock.
function lock(name, waitMs, staleMs) {
  const dir = path.join(P.data, name), until = Date.now() + waitMs;
  for (;;) {
    try { fs.mkdirSync(dir); holding = dir; return true; }
    catch (_) {
      try { if (Date.now() - fs.statSync(dir).mtimeMs > staleMs) { fs.rmdirSync(dir); continue; } } catch (_) {}
      if (Date.now() > until) return false;
      sleep(100);
    }
  }
}
const EMPTY = () => ({ claims: [], done: [], wip: {}, notes: {} });
function readBoard() { try { return Object.assign(EMPTY(), JSON.parse(fs.readFileSync(BOARD, "utf8"))); } catch (_) { return EMPTY(); } }
function withBoard(fn) {
  const outer = holding; // a merge already holds its own lock
  if (!lock("board.lock", 10000, 30000)) die("the board is busy, try again.");
  try {
    const board = readBoard(), out = fn(board);
    fs.writeFileSync(BOARD + ".tmp", JSON.stringify(board, null, 2) + "\n");
    fs.renameSync(BOARD + ".tmp", BOARD);
    return out;
  } finally { release(); holding = outer; }
}
const mineOn = (board, agent) => board.claims.find((c) => keyOf(c.agent) === keyOf(agent) && c.status === "working");
function findMine(board, agent) {
  const c = mineOn(board, agent);
  if (!c) die(onBreak(agent) ? BREAK_MSG : `${agent} has no task. Take one with: next ${agent}`);
  return c;
}

// ---------- git ----------
const isIn = (a, b, cwd) => works(["merge-base", "--is-ancestor", a, b], cwd);
const MERGE = ["merge", "--no-edit", "-X", "ignore-cr-at-eol"]; // changed line endings are never a clash
const unsolved = (dir) => git(["diff", "--name-only", "--diff-filter=U"], dir).split("\n").filter(Boolean);
const dirty = (dir) => gitRaw(["status", "--porcelain"], dir).trim();

// All or nothing: a clash is undone and the files are returned.
function tryMerge(dir, ref) {
  if (isIn(ref, "HEAD", dir)) return { clash: [] };
  try { git(commitArgs([...MERGE, ref], dir), dir); return { moved: true, clash: [] }; }
  catch (e) {
    const clash = unsolved(dir);
    if (works(["rev-parse", "--verify", "MERGE_HEAD"], dir)) git(["merge", "--abort"], dir);
    return { clash, error: clash.length ? "" : why(e) };
  }
}
function clashes(a, b) { // files that would clash; nothing on disk changes
  try { git(["merge-tree", "--write-tree", "--name-only", "--no-messages", a, b], P.main); return []; }
  catch (e) { return e.status === 1 ? String(e.stdout).trim().split("\n").slice(1).filter(Boolean) : []; }
}
const changed = (branch) => git(["diff", "--name-only", `${BASE}...${branch}`], P.main).split("\n").filter(Boolean);

function run(command, dir, what) {
  if (!command) return { ok: true, out: "" };
  console.log(`${what}: ${command}`);
  const env = Object.assign({}, process.env), pk = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
  env[pk] = path.dirname(process.execPath) + path.delimiter + (env[pk] || ""); // this Node.js is always there for the command
  const r = spawnSync(command, { cwd: dir, env, shell: true, encoding: "utf8", timeout: CHECK_MS, windowsHide: true, maxBuffer: 1 << 26 });
  const out = ((r.stdout || "") + (r.stderr || "")).trim();
  const late = r.error && r.error.code === "ETIMEDOUT";
  return { ok: r.status === 0, out: (late ? `(stopped after ${Math.round(CHECK_MS / 60000)} minutes)\n` : "") + out.slice(-3000) };
}
function makeFolder(dir, args) {
  fs.mkdirSync(P.agents, { recursive: true });
  git(["worktree", "prune"], P.main);
  git(["worktree", "add", ...args], P.main);
  const r = run(P.settings.setup, dir, "Setting up the new folder");
  if (!r.ok) console.log("NOTE: the setup command failed:\n" + r.out);
}
function openFolder(agent, branch, from) {
  const dir = folderOf(agent), exists = works(["rev-parse", "--verify", "refs/heads/" + branch], P.main);
  if (!fs.existsSync(path.join(dir, ".git"))) makeFolder(dir, exists ? [dir, branch] : ["-b", branch, dir, from || BASE]);
  else if (git(["rev-parse", "--abbrev-ref", "HEAD"], dir) !== branch) {
    if (dirty(dir)) throw new Error(`${dir} has unsaved work:\n${dirty(dir)}`);
    git(exists ? ["switch", branch] : ["switch", "-c", branch, from || BASE], dir);
  }
  return dir;
}

// Some editors rewrite a whole file with other line endings. Put them back, so a
// diff shows only real changes.
function keepLineEndings(dir) {
  const up = dir;
  for (const f of git(["diff", "--cached", "--name-only", "--diff-filter=M"], dir).split("\n").filter(Boolean)) {
    const file = path.join(up, f);
    if (!fs.existsSync(file)) continue;
    const old = Buffer.from(gitRaw(["cat-file", "blob", "HEAD:" + f], dir), "utf8").toString("utf8"), buf = fs.readFileSync(file);
    if (buf.includes(0) || old.includes("\0") || !Buffer.from(buf.toString("utf8"), "utf8").equals(buf)) continue; // not plain text
    const cur = buf.toString("utf8"), n = (s, re) => (s.match(re) || []).length;
    const oldCr = n(old, /\r\n/g), oldLf = n(old, /\n/g);
    if (works(["config", "core.autocrlf"], dir) && git(["config", "core.autocrlf"], dir) !== "false") continue; // Git handles it
    const fixed = oldLf && oldCr === oldLf ? cur.replace(/\r?\n/g, "\r\n") : oldLf && !oldCr ? cur.replace(/\r\n/g, "\n") : cur;
    if (fixed !== cur) { fs.writeFileSync(file, fixed); git(["add", "--", f], dir); }
  }
}
function saveWork(c, note) {
  const on = git(["rev-parse", "--abbrev-ref", "HEAD"], c.folder);
  if (on !== c.branch) die(`your folder is on branch ${on}, but task ${c.num} belongs on ${c.branch}. Nothing was saved. Run: git switch ${c.branch}`);
  git(["add", "-A"], c.folder);
  if (unsolved(c.folder).length || /^\+(<<<<<<< |>>>>>>> )/m.test(gitRaw(["diff", "--cached"], c.folder))) die("a file still has merge marks (<<<<<<< or >>>>>>>). Solve them, then run this again. Nothing was saved.");
  keepLineEndings(c.folder);
  const files = git(["diff", "--cached", "--name-only"], c.folder);
  if (!files && !works(["rev-parse", "--verify", "MERGE_HEAD"], c.folder)) { console.log("Nothing new to save."); return; }
  git(commitArgs(["commit", "-q", "-m", `Task ${c.num}: ${note}`], c.folder), c.folder);
  console.log(`SAVED on ${c.branch}: ${files.split("\n").length} file(s).`);
}

// ---------- commands ----------
function printTask(t, board) {
  console.log(`\n===== TASK ${t.num}: ${t.title} =====\n${t.body || "(no more text)"}\n=====`);
  if (board.notes[t.num]) console.log(`REMARKS from the last review, do these first:\n${board.notes[t.num]}\n=====`);
}
function sync(c) {
  const r = tryMerge(c.folder, BASE);
  if (r.moved) console.log(`Your branch now has the newest ${BASE}.`);
  else if (r.error) console.log(`NOTE: not brought up to date with ${BASE}: ${r.error.split("\n")[0]}`);
  return r;
}
const clashHelp = (files) => `${BASE} changed the same lines as your branch in: ${files.join(", ")}. Solve it: run  git merge ${BASE}  in your folder, edit those files so both changes are kept, remove the <<<<<<< ======= >>>>>>> marks, then run step.`;

function next(agent) {
  if (onBreak(agent)) die(BREAK_MSG);
  const tasks = readTasks(P);
  let c = mineOn(readBoard(), agent);
  const resumed = !!c;
  if (!c) c = withBoard((b) => {
    const known = (n) => tasks.some((t) => t.num === n);
    const free = tasks.filter((t) => !b.done.includes(t.num) && !b.claims.some((x) => x.num === t.num) && (!t.only.length || t.only.includes(keyOf(agent))));
    const t = free.find((x) => x.needs.every((n) => b.done.includes(n) || !known(n)));
    if (!t) die(free.length ? `no free task: ${free.map((x) => x.num).join(", ")} wait for other tasks to be merged. Stop here.` : "no free task left. Stop here.");
    const slug = t.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "task";
    // Work somebody left on this task is carried on from, on a branch of your own.
    const from = b.wip[t.num] && works(["rev-parse", "--verify", "refs/heads/" + b.wip[t.num]], P.main) ? b.wip[t.num] : "", first = `${keyOf(agent)}/${t.num}-${slug}`;
    let branch = first;
    for (let i = 2; branch !== from && works(["rev-parse", "--verify", "refs/heads/" + branch], P.main); i++) branch = `${first}-${i}`;
    const claim = { agent, num: t.num, title: t.title, branch, from, folder: folderOf(agent), status: "working", step: "just started", since: now(), updated: now() };
    b.claims.push(claim);
    return claim;
  });
  try { openFolder(agent, c.branch, c.from); }
  catch (e) {
    if (!resumed) withBoard((b) => { b.claims = b.claims.filter((x) => x.num !== c.num); });
    die("could not open the folder:\n" + why(e));
  }
  const r = dirty(c.folder) ? { clash: [] } : sync(c);
  console.log(resumed ? `RESUME: you were already on this task. Your last step: "${c.step}". See  git log --oneline ${BASE}..HEAD  and carry on from there.` : `SUCCESS: ${agent} has task ${c.num}.`);
  console.log(`Branch: ${c.branch}\nWork ONLY in this folder: ${c.folder}`);
  if (!resumed && !isIn(c.branch, BASE, P.main)) console.log(`There is earlier work on this branch: see  git log --oneline ${BASE}..HEAD  and carry on.`);
  if (r.clash.length) console.log("CLASH: " + clashHelp(r.clash));
  const t = tasks.find((x) => x.num === c.num);
  if (t) printTask(t, readBoard());
}

function done(agent, rest) {
  const c = findMine(readBoard(), agent), fi = rest.indexOf("--failing");
  const failing = fi >= 0, text = (failing ? rest.slice(fi + 1) : rest).join(" ").trim();
  if (!text) die(failing ? 'say what fails: done <Agent> --failing "what fails and what you tried"' : 'say what you did: done <Agent> "what changed and how you checked it"');
  saveWork(c, failing ? "handed in unfinished" : "finished");
  if (!changed(c.branch).length) die(`${c.branch} changes nothing yet, so task ${c.num} is not done. Do the task, or give it back with: drop ${agent}`);
  const r = sync(c); // check what the main branch will really get
  if (r.clash.length && !failing) die("the task is still yours. " + clashHelp(r.clash));
  if (!failing) {
    const k = run(P.settings.check, c.folder, "Checking your branch");
    if (!k.ok) die(`the check failed, so task ${c.num} is still yours. Fix it and run done again:\n${k.out}\nStuck after real tries? Use: done ${agent} --failing "what fails and what you tried"`);
    if (dirty(c.folder)) saveWork(c, "files made by the check");
  }
  withBoard((b) => { const m = findMine(b, agent); Object.assign(m, { status: "review", failing, summary: text, step: "waiting for review", updated: now() }); delete b.notes[m.num]; });
  console.log(`SUCCESS: task ${c.num} is handed in.\n${onBreak(agent) ? BREAK_MSG : "Take the next one now: next " + agent}`);
}

// Merge in a separate folder, check the result there, and only then move the main branch.
function merge(num) {
  const c = readBoard().claims.find((x) => x.num === num && x.status === "review");
  if (!c) die(`task ${num} is not waiting for review.`);
  if (git(["rev-parse", "--abbrev-ref", "HEAD"], P.main) !== BASE) die(`your project folder is not on ${BASE}. Switch to it first.`);
  if (!lock("merge.lock", 0, CHECK_MS + 300000)) die("another merge is running. Wait a moment.");
  const dir = path.join(P.agents, "_merge");
  if (!fs.existsSync(path.join(dir, ".git"))) makeFolder(dir, ["--detach", dir, BASE]);
  else { if (dirty(dir)) git(["reset", "-q", "--hard"], dir); git(["checkout", "-q", "--detach", BASE], dir); }
  try { git(commitArgs([...MERGE, "--no-ff", "-m", `Merge task ${num}: ${c.title} (${c.agent})`, c.branch], dir), dir); }
  catch (e) {
    const files = unsolved(dir);
    if (files.length) git(["merge", "--abort"], dir);
    die(files.length ? `task ${num} clashes with ${BASE} in: ${files.join(", ")}. Nothing was changed. Send it back: the next agent that takes it is told how to solve the clash.` : why(e));
  }
  const k = run(P.settings.check, dir, "Checking the merged result");
  if (!k.ok) die(`the merged result fails your check, so ${BASE} was not changed. Send it back with this message:\n${k.out}`);
  try { git(["merge", "--ff-only", git(["rev-parse", "HEAD"], dir)], P.main); }
  catch (e) { die(`${BASE} did not move. Your project folder probably has unsaved changes in the same files, or ${BASE} changed meanwhile. Try again:\n${why(e)}`); }
  withBoard((b) => { b.claims = b.claims.filter((x) => x.num !== num); b.done.push(num); delete b.wip[num]; delete b.notes[num]; });
  console.log(`SUCCESS: task ${num} is now in ${BASE}.`);
}

const [cmd, a1, ...rest] = process.argv.slice(2);
const need = (what) => { if (!a1 || !keyOf(a1)) die(`Usage: ${cmd} ${what}`); };
switch (cmd) {
  case "status": {
    const b = readBoard(), touched = {};
    if (!b.claims.length) console.log("Nobody has a task right now.");
    for (const c of b.claims) {
      const stale = c.status === "working" && Date.now() - Date.parse(c.updated) > STALE_MS ? "  (no step for 2 hours or more)" : "";
      console.log(`${c.status === "working" ? "WORKING" : "REVIEW "} ${c.agent}: task ${c.num} ${c.title}${stale}\n        last step: ${c.step}`);
      try {
        for (const f of changed(c.branch)) (touched[f] = touched[f] || []).push(c.agent);
        const f = clashes(BASE, c.branch); if (f.length) console.log(`        clashes with ${BASE} in: ${f.join(", ")}`);
      } catch (_) {}
    }
    for (const [f, who] of Object.entries(touched)) if (who.length > 1) console.log(`Changed by more than one agent: ${f} (${who.join(", ")}). Keep your change in it small.`);
    break;
  }
  case "show": { need("<task>"); const t = readTasks(P).find((x) => x.num === a1); if (!t) die("no task " + a1); printTask(t, readBoard()); break; }
  case "next": need("<Agent>"); next(a1); break;
  case "step": {
    need('<Agent> "<note>"');
    const note = rest.join(" ").trim(); if (!note) die('say what works now and what is next: step <Agent> "<note>"');
    saveWork(findMine(readBoard(), a1), note);
    withBoard((b) => { const m = findMine(b, a1); m.step = note; m.updated = now(); });
    if (onBreak(a1)) console.log(BREAK_MSG);
    break;
  }
  case "done": need('<Agent> "<summary>"'); done(a1, rest); break;
  case "drop":
    need("<Agent>");
    withBoard((b) => {
      const m = findMine(b, a1); b.claims = b.claims.filter((x) => x !== m);
      const work = works(["rev-parse", "--verify", m.branch], P.main) && changed(m.branch).length > 0;
      if (work) b.wip[m.num] = m.branch;
      console.log(`Task ${m.num} is free again.${work ? " The work on it is kept for whoever takes it next." : ""}`);
      const dir = m.folder; // let go of the branch, so another agent's folder can open it
      if (fs.existsSync(path.join(dir, ".git")) && !dirty(dir)) git(["checkout", "-q", "--detach"], dir);
    });
    break;
  case "merge": need("<task>"); merge(a1); break;
  case "sendback": {
    need('<task> "<note>"');
    withBoard((b) => {
      const c = b.claims.find((x) => x.num === a1 && x.status === "review"); if (!c) die(`task ${a1} is not waiting for review.`);
      b.claims = b.claims.filter((x) => x !== c); b.wip[a1] = c.branch; b.notes[a1] = rest.join(" ").trim() || "Not good enough yet. Check every point of the task again.";
      if (fs.existsSync(path.join(c.folder, ".git")) && git(["rev-parse", "--abbrev-ref", "HEAD"], c.folder) === c.branch && !dirty(c.folder)) git(["checkout", "-q", "--detach"], c.folder);
    });
    console.log(`Task ${a1} is back in the queue with your remarks.`);
    break;
  }
  case "reopen":
    need('<task> "<note>"');
    withBoard((b) => { if (!b.done.includes(a1)) die(`task ${a1} is not merged.`); b.done = b.done.filter((n) => n !== a1); if (rest.length) b.notes[a1] = rest.join(" ").trim(); });
    console.log(`Task ${a1} is in the queue again.`);
    break;
  case "setup": need("<Agent>"); if (!fs.existsSync(path.join(folderOf(a1), ".git"))) makeFolder(folderOf(a1), ["--detach", folderOf(a1), BASE]); console.log("READY " + folderOf(a1)); break;
  case "break": need("<Agent>"); fs.mkdirSync(path.join(P.data, "break"), { recursive: true }); fs.writeFileSync(breakFile(a1), now()); console.log(`${a1} will stop at its next safe point.`); break;
  case "unbreak": need("<Agent>"); fs.rmSync(breakFile(a1), { force: true }); console.log(`${a1} may work again.`); break;
  case "tidy": {
    const b = readBoard(), used = new Set([...b.claims.map((c) => c.branch), ...Object.values(b.wip)]);
    const mine = new RegExp(`/(${b.done.join("|") || "-"})-`); // only branches this tool made, for tasks that are merged
    for (const l of git(["worktree", "list", "--porcelain"], P.main).split("\n")) if (l.startsWith("branch ")) used.add(l.slice(18));
    const old = git(["branch", "--merged", BASE, "--format=%(refname:short)"], P.main).split("\n").filter((x) => x && x !== BASE && mine.test(x) && !used.has(x));
    if (a1 === "--yes") for (const x of old) git(["branch", "-d", x], P.main);
    console.log(a1 === "--yes" ? `${old.length} finished branches deleted.` : `${old.length} finished branches can go: tidy --yes`);
    break;
  }
  default: console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(1, 19).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
}
