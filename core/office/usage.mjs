// Usage and quota as each tool reports it (found by the tools themselves, data/research/*-monitoring.md). Pure:
// these read replies the server fetched. Nothing here changes a tool's settings.
//   Codex:       `codex app-server`, request account/rateLimits/read (no conversation, uses no quota)
//   Antigravity: not read (running `agy usage` is not allowed); agyQuota is kept only for its parsing test
//   Claude:      context in use, from the session's own record under ~/.claude/projects
//   Grok:        `grok agent stdio`, ACP extension method _x.ai/billing (no session, no model call)

const windowName = (mins) => (mins === 300 ? "5 小時" : mins === 10080 ? "每週" : mins >= 1440 && mins % 1440 === 0 ? `${mins / 1440} 日` : `${mins} 分鐘`);

// One row per window: { tool, group, window, remaining (percent left), resetsAt (ms or null) }.
export function codexQuota(reply) {
  const r = reply?.rateLimits;
  if (!r) return [];
  return [r.primary, r.secondary].filter(Boolean).map((w) => ({
    tool: "codex", group: "Codex", window: windowName(w.windowDurationMins), remaining: Math.max(0, 100 - Math.round(w.usedPercent ?? 0)),
    resetsAt: w.resetsAt ? w.resetsAt * 1000 : null,
  }));
}

// Antigravity's own groups, named as Antigravity's so they are not mistaken for the user's Claude or Codex plans.
// The group for third-party models ("Claude and GPT models") is left out, as the user asked.
export function agyQuota(out) {
  const groups = (out?.command?.data?.groups ?? []).filter((g) => !/claude|gpt/i.test(g.name ?? ""));
  return groups.flatMap((g) => (g.buckets ?? []).map((b) => {
    const reset = Date.parse(b.reset_time ?? "");
    return {
      tool: "antigravity", group: `Antigravity ${String(g.name ?? "").replace(/\s*models?$/i, "")}`, window: b.window === "5h" ? "5 小時" : b.window === "weekly" ? "每週" : b.window,
      remaining: Math.round((b.remaining_fraction ?? 0) * 100),
      // A window not used yet reports 1970-01-01 as its reset time.
      resetsAt: Number.isFinite(reset) && reset > 0 ? reset : null,
    };
  }));
}

// Claude's quota, from the file the user's status line script saves (~/.claude/office-quota.json): the rate_limits
// object Claude hands that script. savedAt (the file's time) says how fresh it is: it only changes while Claude runs.
export function claudeQuota(text, savedAt) {
  let r;
  try { r = JSON.parse(String(text).replace(/^﻿/, "")); } catch { return []; }
  return [["five_hour", "5 小時"], ["seven_day", "每週"]].filter(([k]) => r?.[k] && r[k].used_percentage != null).map(([k, window]) => ({
    tool: "claude", group: "Claude", window, remaining: Math.max(0, 100 - Math.round(r[k].used_percentage)),
    resetsAt: r[k].resets_at ? r[k].resets_at * 1000 : null, savedAt,
  }));
}

// Claude keeps each session's record in a folder named after the working directory, with every character other
// than a letter or digit (":", "\", "/", "_", "." …) as "-".
export const transcriptPath = (home, cwd, sessionId) => `${home.replace(/\\/g, "/")}/.claude/projects/${String(cwd).replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl`;

// The context in use is the last reply's input: new, cache-read and cache-written tokens together.
export function claudeContext(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    const u = e?.type === "assistant" ? e.message?.usage : null;
    if (!u) continue;
    // Each reply also records the effort it was made with.
    return { tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), model: e.message.model ?? "", ...(e.effort ? { effort: e.effort } : {}) };
  }
  return null;
}

// Grok's plan usage, as its own agent reports it: the ACP extension method _x.ai/billing of `grok agent stdio`, asked
// after initialize and authenticate (with Grok's cached sign-in). No session is opened and no model is called.
// creditUsagePercent is the share of the period used; currentPeriod gives its type and end.
const PERIOD = { USAGE_PERIOD_TYPE_WEEKLY: "每週", USAGE_PERIOD_TYPE_DAILY: "每日", USAGE_PERIOD_TYPE_MONTHLY: "每月" };
export function grokQuota(reply) {
  const c = reply?.config;
  if (!c || c.creditUsagePercent == null) return [];
  const end = Date.parse(c.currentPeriod?.end ?? c.billingPeriodEnd ?? "");
  return [{
    tool: "grok", group: reply.subscription_tier ? `Grok ${reply.subscription_tier}` : "Grok",
    window: PERIOD[c.currentPeriod?.type] ?? "本期", remaining: Math.max(0, 100 - Math.round(c.creditUsagePercent)),
    resetsAt: Number.isFinite(end) ? end : null,
  }];
}

// ---- what the sessions write themselves (read from files only, nothing is run) ----

// A Codex session's record (~/.codex/sessions/…/rollout-…-<session id>.jsonl): after each reply it adds a token_count
// event with the context in use, the model's window and the plan's limits.
export function codexRecord(text) {
  // turn: the model and effort of the latest turn_context, which Codex writes at the start of every turn.
  let context = null, quota = [], turn = null;
  for (const line of String(text).split(/\r?\n/)) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const p = e?.payload;
    if (e?.type === "turn_context" && p) { turn = { model: p.model ?? "", effort: p.effort ?? "" }; continue; }
    if (p?.type !== "token_count") continue;
    const at = Date.parse(e.timestamp ?? "");
    if (p.info?.last_token_usage) context = { tokens: p.info.last_token_usage.input_tokens ?? 0, window: p.info.model_context_window ?? null };
    const r = p.rate_limits;
    if (r) quota = [r.primary, r.secondary].filter((w) => w && w.used_percent != null).map((w) => ({
      tool: "codex", group: "Codex", window: windowName(w.window_minutes), remaining: Math.max(0, 100 - Math.round(w.used_percent)),
      resetsAt: w.resets_at ? w.resets_at * 1000 : null, savedAt: Number.isFinite(at) ? at : null,
    }));
  }
  if (turn) context = { ...(context ?? { tokens: 0, window: null }), ...turn };
  return { context, quota };
}

// A Grok session's signals.json: the context in use and the window.
export function grokContext(text) {
  let s;
  try { s = JSON.parse(String(text)); } catch { return null; }
  return s && s.contextTokensUsed != null ? { tokens: s.contextTokensUsed, window: s.contextWindowTokens ?? null } : null;
}

// An Antigravity conversation's transcript_full.jsonl: each model step's input, new and cached.
export function agyContext(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"input_tokens"')) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (e?.input_tokens == null) continue;
    return { tokens: (e.input_tokens ?? 0) + (e.cache_read_tokens ?? 0), model: e.model ?? "" };
  }
  return null;
}

// ---- what a task used ----

// A session's tokens so far, from its own record, as { input (new, not cached), cached (read from cache), output }.
//   claude: every reply once (its blocks repeat the same usage under one message id)
//   codex:  the last token_count's running total (its input includes the cached part)
//   grok:   usage.json's session totals (its input includes the cached part)
//   agy:    every model step added up (its input excludes the cached part)
export function sessionTotals(kind, text) {
  const lines = () => String(text).split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (kind === "claude") {
    const seen = new Set();
    let input = 0, cached = 0, output = 0, any = false;
    for (const e of lines()) {
      const u = e.type === "assistant" ? e.message?.usage : null;
      if (!u || seen.has(e.message.id)) continue;
      seen.add(e.message.id); any = true;
      input += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0); cached += u.cache_read_input_tokens ?? 0; output += u.output_tokens ?? 0;
    }
    return any ? { input, cached, output } : null;
  }
  if (kind === "codex") {
    let t = null;
    for (const e of lines()) if (e.payload?.type === "token_count" && e.payload.info?.total_token_usage) t = e.payload.info.total_token_usage;
    return t ? { input: (t.input_tokens ?? 0) - (t.cached_input_tokens ?? 0), cached: t.cached_input_tokens ?? 0, output: t.output_tokens ?? 0 } : null;
  }
  if (kind === "grok") {
    let s;
    try { s = JSON.parse(String(text)).session; } catch { return null; }
    return s ? { input: (s.inputTokens ?? 0) - (s.cachedReadTokens ?? 0), cached: s.cachedReadTokens ?? 0, output: s.outputTokens ?? 0 } : null;
  }
  if (kind === "agy") {
    let input = 0, cached = 0, output = 0, any = false;
    for (const e of lines()) {
      if (e.input_tokens == null) continue;
      any = true; input += e.input_tokens; cached += e.cache_read_tokens ?? 0; output += e.output_tokens ?? 0;
    }
    return any ? { input, cached, output } : null;
  }
  return null;
}

// What a task used: the session's totals when it finished less those when it went out (a new session from zero).
export function usedBetween(start, end) {
  if (!end) return null;
  const s = start ?? { input: 0, cached: 0, output: 0 };
  return { input: Math.max(0, end.input - s.input), cached: Math.max(0, end.cached - s.cached), output: Math.max(0, end.output - s.output) };
}
