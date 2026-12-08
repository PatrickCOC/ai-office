import test from "node:test";
import assert from "node:assert/strict";
import { claudeContext, claudeQuota, codexQuota, agyQuota, transcriptPath, grokQuota, codexRecord, grokContext, agyContext, sessionTotals, usedBetween } from "../core/office/usage.mjs";

test("codexQuota turns the rate-limit reply into remaining percentages, naming each window by its length", () => {
  const reply = { rateLimits: { primary: { usedPercent: 28, windowDurationMins: 10080, resetsAt: 1796888212 }, secondary: { usedPercent: 60, windowDurationMins: 300, resetsAt: 1796800000 } }, ordinaryUsageAllowed: true };
  assert.deepEqual(codexQuota(reply), [
    { tool: "codex", group: "Codex", window: "每週", remaining: 72, resetsAt: 1796888212000 },
    { tool: "codex", group: "Codex", window: "5 小時", remaining: 40, resetsAt: 1796800000000 },
  ]);
  assert.deepEqual(codexQuota({ rateLimits: { primary: { usedPercent: 0, windowDurationMins: 90, resetsAt: null }, secondary: null } })[0].window, "90 分鐘");
  assert.deepEqual(codexQuota({}), []);
});

test("agyQuota names its groups as Antigravity's, leaves out the Claude and GPT group, and has no reset time for an unused window", () => {
  const out = { command: { data: { groups: [
    { name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0.8981, reset_time: "2026-12-10T14:07:56Z" }, { window: "5h", remaining_fraction: 1, reset_time: "2026-12-04T15:48:34Z" }] },
    { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
    { name: "Other Models", buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" }] },
  ] } } };
  assert.deepEqual(agyQuota(out), [
    { tool: "antigravity", group: "Antigravity Gemini", window: "每週", remaining: 90, resetsAt: Date.parse("2026-12-10T14:07:56Z") },
    { tool: "antigravity", group: "Antigravity Gemini", window: "5 小時", remaining: 100, resetsAt: Date.parse("2026-12-04T15:48:34Z") },
    { tool: "antigravity", group: "Antigravity Other", window: "5 小時", remaining: 50, resetsAt: null },
  ]);
  assert.deepEqual(agyQuota({ status: "ERROR" }), []);
});

test("transcriptPath finds a Claude session's record from its folder and session id", () => {
  assert.equal(transcriptPath("C:/Users/me", "E:\\Work\\my-project", "abc"), "C:/Users/me/.claude/projects/E--Work-my-project/abc.jsonl");
});

test("claudeContext takes the last reply's input, cached and new tokens as the context in use, with its model", () => {
  const lines = [
    { type: "assistant", message: { model: "claude-opus-5-5", usage: { input_tokens: 10, cache_read_input_tokens: 40000, cache_creation_input_tokens: 2000, output_tokens: 300 } } },
    { type: "user", message: { content: "x" } },
    { type: "assistant", message: { model: "claude-haiku-5-5", usage: { input_tokens: 5, cache_read_input_tokens: 50000, cache_creation_input_tokens: 1000, output_tokens: 20 } } },
    "not json",
  ].map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  assert.deepEqual(claudeContext(lines), { tokens: 51005, model: "claude-haiku-5-5" });
  assert.equal(claudeContext("{\"type\":\"user\"}"), null);
});

test("claudeContext and codexRecord also say which model and effort the session is using now", () => {
  const claude = [
    { type: "assistant", effort: "low", message: { model: "claude-opus-5-5", usage: { input_tokens: 1 } } },
    { type: "assistant", effort: "high", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 2 } } },
  ].map((l) => JSON.stringify(l)).join("\n");
  assert.deepEqual(claudeContext(claude), { tokens: 2, model: "claude-sonnet-5-5", effort: "high" });
  const codex = [
    { type: "turn_context", payload: { model: "gpt-6", effort: "medium" } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 9 }, model_context_window: 100 } } },
    { type: "turn_context", payload: { model: "gpt-6", effort: "xhigh" } },
  ].map((l) => JSON.stringify(l)).join("\n");
  assert.deepEqual(codexRecord(codex).context, { tokens: 9, window: 100, model: "gpt-6", effort: "xhigh" });
  // Started, but no reply yet: what it runs with is known before any tokens are.
  assert.deepEqual(codexRecord(JSON.stringify({ type: "turn_context", payload: { model: "gpt-6", effort: "low" } })).context, { tokens: 0, window: null, model: "gpt-6", effort: "low" });
});

test("claudeQuota reads the file the status line saves, with a BOM, and says when it was saved", () => {
  const text = "﻿" + JSON.stringify({ five_hour: { used_percentage: 7, resets_at: 1796398800 }, seven_day: { used_percentage: 45, resets_at: 1796684400 } });
  assert.deepEqual(claudeQuota(text, 1796390000000), [
    { tool: "claude", group: "Claude", window: "5 小時", remaining: 93, resetsAt: 1796398800000, savedAt: 1796390000000 },
    { tool: "claude", group: "Claude", window: "每週", remaining: 55, resetsAt: 1796684400000, savedAt: 1796390000000 },
  ]);
  assert.deepEqual(claudeQuota("not json", 1), []);
  assert.deepEqual(claudeQuota(JSON.stringify({ five_hour: { used_percentage: 3 } }), 1).map((r) => r.window), ["5 小時"]);
});

test("grokQuota reads the share used, the period and its end from Grok's billing reply", () => {
  const reply = { config: { creditUsagePercent: 9, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-12-01T11:58:02.534+00:00", end: "2026-12-08T11:58:02.534+00:00" }, prepaidBalance: { val: 0 } }, subscription_tier: "SuperGrok" };
  assert.deepEqual(grokQuota(reply), [{ tool: "grok", group: "Grok SuperGrok", window: "每週", remaining: 91, resetsAt: Date.parse("2026-12-08T11:58:02.534+00:00") }]);
  assert.deepEqual(grokQuota({ error: { code: -32601 } }), []);
  assert.deepEqual(grokQuota({ config: { creditUsagePercent: 120 } }), [{ tool: "grok", group: "Grok", window: "本期", remaining: 0, resetsAt: null }]);
});

test("codexRecord takes the context in use, the window and the plan's limits from a Codex session's own record", () => {
  const text = [
    JSON.stringify({ timestamp: "2026-12-04T14:00:00Z", type: "session_meta", payload: { id: "x" } }),
    JSON.stringify({ timestamp: "2026-12-04T14:09:30Z", type: "event_msg", payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: 40, window_minutes: 10080, resets_at: 1796888212 } } } }),
    JSON.stringify({ timestamp: "2026-12-04T14:10:00Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 62948 }, model_context_window: 258400 }, rate_limits: { primary: { used_percent: 41, window_minutes: 10080, resets_at: 1796888212 }, secondary: null } } }),
    "not json",
  ].join("\n");
  assert.deepEqual(codexRecord(text), {
    context: { tokens: 62948, window: 258400 },
    quota: [{ tool: "codex", group: "Codex", window: "每週", remaining: 59, resetsAt: 1796888212000, savedAt: Date.parse("2026-12-04T14:10:00Z") }],
  });
  assert.deepEqual(codexRecord(""), { context: null, quota: [] });
});

test("grokContext and agyContext read the context in use from those tools' own session records", () => {
  assert.deepEqual(grokContext(JSON.stringify({ contextTokensUsed: 138388, contextWindowTokens: 256000, contextWindowUsage: 54 })), { tokens: 138388, window: 256000 });
  assert.equal(grokContext("{}"), null);
  const steps = [
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-carbon-high", input_tokens: 100, cache_read_tokens: 900, output_tokens: 5 }),
    JSON.stringify({ step_index: 2, type: "TOOL_RESULT" }),
    JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-carbon-high", input_tokens: 5833, cache_read_tokens: 501538, output_tokens: 3268 }),
  ].join("\n");
  assert.deepEqual(agyContext(steps), { tokens: 507371, model: "gemini-4-carbon-high" });
  assert.equal(agyContext("nothing"), null);
});

test("transcriptPath names the folder as Claude does: every character other than a letter or digit becomes -", () => {
  assert.equal(transcriptPath("C:/Users/me", String.raw`E:\Work\my_game`, "abc"), "C:/Users/me/.claude/projects/E--Work-my-game/abc.jsonl");
});

test("sessionTotals adds up a session's tokens as input, cached and output, the same way for every tool", () => {
  const claude = [
    JSON.stringify({ type: "assistant", message: { id: "m1", usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 } } }),
    JSON.stringify({ type: "assistant", message: { id: "m1", usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 } } }), // the same reply, another block
    JSON.stringify({ type: "assistant", message: { id: "m2", usage: { input_tokens: 20, cache_read_input_tokens: 2000, output_tokens: 7 } } }),
    JSON.stringify({ type: "user", message: {} }),
  ].join("\n");
  assert.deepEqual(sessionTotals("claude", claude), { input: 130, cached: 3000, output: 12 });
  const codex = JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 501228, cached_input_tokens: 446464, output_tokens: 2186 } } } });
  assert.deepEqual(sessionTotals("codex", codex), { input: 54764, cached: 446464, output: 2186 });
  const grok = JSON.stringify({ session: { inputTokens: 7486179, cachedReadTokens: 6742912, outputTokens: 50954 } });
  assert.deepEqual(sessionTotals("grok", grok), { input: 743267, cached: 6742912, output: 50954 });
  const agy = [JSON.stringify({ input_tokens: 100, cache_read_tokens: 900, output_tokens: 5 }), JSON.stringify({ type: "TOOL" }), JSON.stringify({ input_tokens: 5833, cache_read_tokens: 501538, output_tokens: 3268 })].join("\n");
  assert.deepEqual(sessionTotals("agy", agy), { input: 5933, cached: 502438, output: 3273 });
  assert.equal(sessionTotals("codex", ""), null);
});

test("usedBetween is what a task used: the session's totals at its end less those when it went out", () => {
  assert.deepEqual(usedBetween({ input: 10, cached: 100, output: 1 }, { input: 25, cached: 400, output: 9 }), { input: 15, cached: 300, output: 8 });
  assert.deepEqual(usedBetween(null, { input: 5, cached: 0, output: 2 }), { input: 5, cached: 0, output: 2 }); // a new session starts at zero
  assert.equal(usedBetween({ input: 1, cached: 0, output: 0 }, null), null);
});
