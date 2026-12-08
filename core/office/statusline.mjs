// Claude's plan usage reaches the office only through Claude Code's status line: Claude hands the status line command
// its rate_limits on every refresh. The office puts its own small command (bin/claude-statusline.mjs) in that place,
// which saves them and passes the same input on to the status line the user had. Pure; bin/ reads and writes the files.

const parse = (raw) => { try { return JSON.parse(String(raw).replace(/^﻿/, "")); } catch { return null; } };

// What to save as ~/.claude/office-quota.json: the rate_limits as Claude gave them, or null when there are none.
export function quotaToSave(raw) {
  const r = parse(raw)?.rate_limits;
  return r && typeof r === "object" ? JSON.stringify(r) : null;
}

// The line shown when the user had no status line of their own: the model and the two windows used.
export function fallbackLine(raw) {
  const j = parse(raw) ?? {};
  const pct = (w) => (w?.used_percentage == null ? "--" : `${Math.round(Number(w.used_percentage))}%`);
  return `${j.model?.display_name || "Claude"} | 5h ${pct(j.rate_limits?.five_hour)} | 7d ${pct(j.rate_limits?.seven_day)}`;
}

// The office's command is recognised by its script's name, wherever the repo is.
export const SCRIPT = "claude-statusline.mjs";
export const isOurs = (settings) => String(settings?.statusLine?.command ?? "").includes(SCRIPT);

// Claude Code's settings with the office's command as the status line. Its other options (padding and so on) stay.
// previous: the status line the user had (null for none), kept so it can be passed on to and given back.
export function installStatusLine(settings, command) {
  if (isOurs(settings)) throw new Error("Claude 的額度讀取已經設定好了");
  const previous = settings?.statusLine ?? null;
  return { settings: { ...settings, statusLine: { ...(previous ?? {}), type: "command", command } }, previous };
}

// The settings as they were before installing. Only while the status line is still the office's: one changed since
// belongs to the user now, and is left alone.
export function restoreStatusLine(settings, previous) {
  if (!isOurs(settings)) throw new Error("status line 在設定之後被改動過，沒有還原；請自己檢查 Claude 的 settings.json");
  const { statusLine, ...rest } = settings;
  return previous ? { ...rest, statusLine: previous } : rest;
}
