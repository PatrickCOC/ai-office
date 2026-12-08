#!/usr/bin/env node
// Claude Code's status line, as the office sets it up (see "Claude 的額度" in the README). Claude runs it on every
// refresh with its session's details on stdin. It saves the rate_limits for the office, then hands the same input to
// the status line the user had before and prints what that prints; with none, a short line of its own.
// It never fails Claude's status line: anything that goes wrong only costs the saved numbers or the user's line.
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { fallbackLine, quotaToSave } from "../core/office/statusline.mjs";

// Claude Code's own folder: CLAUDE_CONFIG_DIR when set, as Claude itself uses it.
const dir = (process.env.CLAUDE_CONFIG_DIR || `${homedir()}/.claude`).replace(/\\/g, "/");
let raw = "";
try { raw = readFileSync(0, "utf8"); } catch { /* no input */ }

const quota = quotaToSave(raw);
if (quota) {
  // Written aside and moved into place, so the office never reads half a file.
  try { writeFileSync(`${dir}/office-quota.json.tmp`, quota); renameSync(`${dir}/office-quota.json.tmp`, `${dir}/office-quota.json`); } catch { /* the numbers wait for the next refresh */ }
}

let previous = null;
try { previous = JSON.parse(readFileSync(`${dir}/office-statusline.json`, "utf8")).previous; } catch { /* none kept */ }
let out = null;
if (previous?.command) {
  // The user's own command, run as a status line command is: through the shell, with the same input.
  const r = spawnSync(previous.command, { shell: true, input: raw, encoding: "utf8", timeout: 5000, windowsHide: true });
  if (!r.error && r.status === 0) out = r.stdout;
}
process.stdout.write(out ?? `${fallbackLine(raw)}\n`);
