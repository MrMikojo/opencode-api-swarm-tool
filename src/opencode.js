// Finds the OpenCode program, so it can be started without a shell in between.
"use strict";
const fs = require("fs"), os = require("os"), path = require("path");
const { execFileSync } = require("child_process");

function findOpenCode() {
  if (process.env.OPENCODE_BIN) return fs.existsSync(process.env.OPENCODE_BIN) ? [process.env.OPENCODE_BIN] : null;
  const win = process.platform === "win32";
  let hits = [];
  try { hits = execFileSync(win ? "where.exe" : "which", ["opencode"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/).filter(Boolean); } catch (_) {}
  if (!win) return [...hits, path.join(os.homedir(), ".opencode", "bin", "opencode")].filter((f) => fs.existsSync(f)).map((f) => [f])[0] || null;
  for (const f of hits) if (/\.exe$/i.test(f)) return [f];
  for (const f of [...hits, path.join(process.env.APPDATA || "", "npm", "opencode.cmd")]) {
    if (!/\.cmd$/i.test(f) || !fs.existsSync(f)) continue;
    for (const m of fs.readFileSync(f, "utf8").matchAll(/"%(?:~dp0|dp0%)\\?([^"]+)"/g)) {
      const target = path.join(path.dirname(f), m[1]);
      if (/node\.exe$/i.test(target) || !fs.existsSync(target)) continue;
      return /\.exe$/i.test(target) ? [target] : [process.execPath, target];
    }
  }
  return null;
}

module.exports = { findOpenCode };
