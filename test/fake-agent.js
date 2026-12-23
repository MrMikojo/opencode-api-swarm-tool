// Stands in for OpenCode in the self-test: takes the next task, does it, hands it in.
"use strict";
const fs = require("fs");
const { execFileSync } = require("child_process");
const args = process.argv.slice(2);
const say = (type, part) => console.log(JSON.stringify({ type, timestamp: Date.now(), sessionID: "fake", part }));
if (args[0] === "models") { console.log(process.env.FAKE_MODELS ? fs.readFileSync(process.env.FAKE_MODELS, "utf8") : "fake/model-one\nfake/model-two"); process.exit(0); }
const prompt = args[args.length - 1];
if (args.includes("Swarm helper")) {
  say("text", { text: /^Plan work/.test(prompt) ? "## First idea\n1. Do it.\n\n## Second idea\n1. Do that." : "MERGE\nLooks right." });
  process.exit(0);
}
const [, board, name] = /node "([^"]+)" next (\S+?)`/.exec(prompt) || [];
const run = (...a) => { let out; try { out = execFileSync(process.execPath, [board, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { out = e.stdout + e.stderr; } say("tool_use", { tool: "bash", state: { status: "completed", input: { command: a.join(" ") }, output: out } }); return out; };
say("text", { text: "Hello from " + name });
for (;;) {
  const got = run("next", name);
  const m = /has task (\d+)|===== TASK (\d+)/.exec(got);
  if (!m) break;
  fs.writeFileSync(`from-task-${m[1] || m[2]}.txt`, "made by " + name + "\n");
  run("step", name, "file written");
  if (process.env.FAKE_SLOW) { const t = Date.now() + 60000; while (Date.now() < t) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); if (/^BREAK/m.test(run("step", name, "still busy"))) { say("step_finish", { reason: "stop", tokens: { input: 5, output: 5 } }); process.exit(0); } } }
  run("done", name, "wrote the file and looked at it");
  say("step_finish", { reason: "tool", tokens: { input: 100, output: 20 } });
}
say("step_finish", { reason: "stop", tokens: { input: 1, output: 1 } });
