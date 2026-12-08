import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fallbackLine, installStatusLine, isOurs, quotaToSave, restoreStatusLine } from "../core/office/statusline.mjs";

const WRAP = '"C:/node/node.exe" "E:/office/bin/claude-statusline.mjs"';
const INPUT = { model: { display_name: "Opus" }, rate_limits: { five_hour: { used_percentage: 12.4, resets_at: 1796398800 }, seven_day: { used_percentage: 40 } } };

test("the quota saved is the rate_limits Claude hands the status line, and nothing without them", () => {
  assert.deepEqual(JSON.parse(quotaToSave(JSON.stringify(INPUT))), INPUT.rate_limits);
  assert.equal(quotaToSave(JSON.stringify({ model: {} })), null);
  assert.equal(quotaToSave("not json"), null);
});

test("with no status line of the user's own, a short line shows the model and the two windows", () => {
  assert.equal(fallbackLine(JSON.stringify(INPUT)), "Opus | 5h 12% | 7d 40%");
  assert.equal(fallbackLine("{}"), "Claude | 5h -- | 7d --");
});

test("installing puts the office's command in front and keeps the user's own status line to pass on to", () => {
  const mine = { statusLine: { type: "command", command: "powershell -File my.ps1", padding: 1 }, theme: "dark" };
  const { settings, previous } = installStatusLine(mine, WRAP);
  assert.deepEqual(settings, { statusLine: { type: "command", command: WRAP, padding: 1 }, theme: "dark" });
  assert.deepEqual(previous, mine.statusLine);
  assert.ok(isOurs(settings));
  assert.deepEqual(installStatusLine({ theme: "dark" }, WRAP), { settings: { theme: "dark", statusLine: { type: "command", command: WRAP } }, previous: null });
  assert.throws(() => installStatusLine(settings, WRAP), /已經設定/);
});

test("restoring gives back exactly what was there, and refuses when someone has changed the status line since", () => {
  const { settings, previous } = installStatusLine({ statusLine: { type: "command", command: "my" }, theme: "dark" }, WRAP);
  assert.deepEqual(restoreStatusLine(settings, previous), { statusLine: { type: "command", command: "my" }, theme: "dark" });
  assert.deepEqual(restoreStatusLine(installStatusLine({ theme: "dark" }, WRAP).settings, null), { theme: "dark" });
  assert.throws(() => restoreStatusLine({ statusLine: { type: "command", command: "other" } }, previous), /改動/);
});

test("the status line script saves the quota and passes Claude's input on to the user's own command", () => {
  const dir = mkdtempSync(join(tmpdir(), "statusline-"));
  try {
    const script = fileURLToPath(new URL("../bin/claude-statusline.mjs", import.meta.url));
    const run = () => execFileSync(process.execPath, [script], { input: JSON.stringify(INPUT), env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, encoding: "utf8" });
    // No status line of the user's own: the short line.
    assert.equal(run().trim(), "Opus | 5h 12% | 7d 40%");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "office-quota.json"), "utf8")), INPUT.rate_limits);
    // The user's own: it gets the same input, and its output is what shows.
    writeFileSync(join(dir, "prev.mjs"), "let s='';process.stdin.on('data',(d)=>{s+=d;}).on('end',()=>{process.stdout.write('mine: '+JSON.parse(s).model.display_name);});");
    writeFileSync(join(dir, "office-statusline.json"), JSON.stringify({ previous: { type: "command", command: `"${process.execPath}" "${join(dir, "prev.mjs")}"` } }));
    assert.equal(run(), "mine: Opus");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
