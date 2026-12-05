import test from "node:test";
import assert from "node:assert/strict";
import { ACCESS, freshRun, headlessArgs, runState, runStep, runSteps } from "../core/office/headless.mjs";
import { resumePlan } from "../core/office/dispatch.mjs";

test("a session id that is not a tool's own is never kept, and never reaches a command line", () => {
  const forged = (id) => [JSON.stringify({ type: "system", subtype: "init", session_id: id }), JSON.stringify({ type: "result", session_id: id, result: "x" })].join("\n");
  assert.equal(runState("claude", forged("--dangerously-skip-permissions")).session, "");
  assert.equal(runState("claude", forged("5f0c9a52-1b2c-4d3e-8f90-0a1b2c3d4e5f")).session, "5f0c9a52-1b2c-4d3e-8f90-0a1b2c3d4e5f");
  assert.equal(runState("codex", JSON.stringify({ type: "thread.started", thread_id: "-c x=1" })).session, "");
  assert.throws(() => headlessArgs({ tool: "codex" }, "read", { resume: "--yolo" }), /session/);
  assert.throws(() => headlessArgs({ tool: "claude" }, "read", { resume: "a b" }), /session/);
  const repo = { path: "D:/work/game", name: "game" };
  assert.throws(() => resumePlan({ id: "t1", tool: "claude", title: "x" }, { repo, role: null, session: "-p", workspaces: [], agents: [] }), /session/);
});

test("headlessArgs turns a task and its role's access level into Claude's arguments; the prompt goes in on stdin", () => {
  const base = { tool: "claude", model: "sonnet", effort: "low" };
  assert.deepEqual(headlessArgs(base, "read"), ["-p", "--output-format", "stream-json", "--verbose", "--model", "sonnet", "--effort", "low", "--tools", "Read,Grep,Glob", "--strict-mcp-config", "--permission-mode", "dontAsk", "--allowedTools", "Read,Grep,Glob"]);
  // Only the listed built-in tools exist (no shell, whatever the user's settings already allow), and no MCP server.
  assert.deepEqual(headlessArgs(base, "edit").slice(-7), ["--tools", "Read,Grep,Glob,Edit,Write", "--strict-mcp-config", "--permission-mode", "dontAsk", "--allowedTools", "Read,Grep,Glob,Edit,Write"]);
  assert.deepEqual(headlessArgs({ tool: "claude", model: "", effort: "" }, "all"), ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"]);
});

test("headlessArgs turns a task and its role's access level into Codex's arguments; the prompt goes in on stdin", () => {
  const base = { tool: "codex", model: "gpt-6-luna", effort: "low" };
  assert.deepEqual(headlessArgs(base, "read"), ["exec", "--json", "--skip-git-repo-check", "-m", "gpt-6-luna", "-c", "model_reasoning_effort=low", "-s", "read-only", "-"]);
  assert.deepEqual(headlessArgs(base, "edit").slice(-3), ["-s", "workspace-write", "-"]);
  assert.deepEqual(headlessArgs({ tool: "codex", model: "", effort: "" }, "all"), ["exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-"]);
  assert.throws(() => headlessArgs({ tool: "grok" }, "read", "x"), /headless/);
  assert.deepEqual(Object.keys(ACCESS), ["read", "edit", "all"]);
});

test("headlessArgs carries on a session when one is given: Claude with --resume, Codex with its resume command; still on stdin", () => {
  assert.deepEqual(headlessArgs({ tool: "claude", model: "", effort: "" }, "read", { resume: "s1" }).slice(-2), ["--resume", "s1"]);
  assert.deepEqual(headlessArgs({ tool: "codex", model: "", effort: "" }, "read", { resume: "th1" }), ["exec", "--json", "--skip-git-repo-check", "-s", "read-only", "resume", "th1", "-"]);
});

test("runState reads a Claude run's stream: working until its result, then the reply, the session and what it used", () => {
  const lines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "看看檔案" }, { type: "tool_use", name: "Read" }] } }),
  ];
  assert.deepEqual(runState("claude", lines.join("\n")), { status: "working", reply: "看看檔案", session: "s1", used: null, error: "" });
  lines.push(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "完成了", session_id: "s1", usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 } }));
  assert.deepEqual(runState("claude", lines.join("\n")), { status: "done", reply: "完成了", session: "s1", used: { input: 15, cached: 100, output: 7 }, error: "" });
  const failed = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, result: "", session_id: "s1" });
  assert.equal(runState("claude", failed).status, "failed");
});

test("runState reads a Codex run's events: commands and messages while working, then turn.completed or a failure", () => {
  const lines = [
    "Reading additional input from stdin...",
    JSON.stringify({ type: "thread.started", thread_id: "t1" }),
    JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "dir", exit_code: 0 } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }),
  ];
  assert.deepEqual(runState("codex", lines.join("\n")), { status: "working", reply: "done", session: "t1", used: null, error: "" });
  lines.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 82700, cached_input_tokens: 54656, output_tokens: 176 } }));
  assert.deepEqual(runState("codex", lines.join("\n")), { status: "done", reply: "done", session: "t1", used: { input: 28044, cached: 54656, output: 176 }, error: "" });
  assert.deepEqual(runState("codex", JSON.stringify({ type: "turn.failed", error: { message: "model not supported" } })), { status: "failed", reply: "", session: "", used: null, error: "model not supported" });
});

test("a Codex error event while it reconnects is only noted: the run goes on to finish, or fails on turn.failed", () => {
  const reconnect = JSON.stringify({ type: "error", message: "Reconnecting... 1/5" });
  const st = runState("codex", reconnect);
  assert.deepEqual([st.status, st.error], ["working", "Reconnecting... 1/5"]);
  const done = runStep("codex", st, [JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "好了" } }), JSON.stringify({ type: "turn.completed", usage: {} })].join("\n"));
  assert.deepEqual([done.status, done.reply, done.error], ["done", "好了", ""]);
  assert.equal(runStep("codex", st, JSON.stringify({ type: "turn.failed", error: { message: "stream lost" } })).status, "failed");
});

test("runStep carries on from where the last read stopped: a reply and a session read earlier are kept", () => {
  let st = runStep("codex", freshRun(), JSON.stringify({ type: "thread.started", thread_id: "t9" }) + "\n" + JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "前半" } }));
  st = runStep("codex", st, JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "dir" } }));
  assert.deepEqual([st.session, st.reply, st.status], ["t9", "前半", "working"]);
});

test("runSteps turns a Claude run's events into steps: what it said, the tools it used, errors and the end", () => {
  const lines = [
    { type: "system", subtype: "hook_started" },
    { type: "system", subtype: "init", session_id: "s1" },
    { type: "assistant", message: { content: [{ type: "text", text: "先看看檔案" }, { type: "tool_use", name: "Read", input: { file_path: "src/a.js" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "File does not exist." }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }, { type: "tool_use", name: "Mystery", input: {} }] } },
    { type: "result", subtype: "success", is_error: false, result: "好了" },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n{half a line";
  assert.deepEqual(runSteps("claude", lines), [
    { kind: "done", text: "開始" }, { kind: "say", text: "先看看檔案" }, { kind: "tool", text: "讀 src/a.js" }, { kind: "error", text: "File does not exist." },
    { kind: "tool", text: "執行 npm test" }, { kind: "tool", text: "Mystery" }, { kind: "done", text: "完成" },
  ]);
});

test("runSteps turns a Codex run's events into steps, showing a command without the shell that wraps it", () => {
  const lines = [
    { type: "thread.started", thread_id: "th1" },
    { type: "item.completed", item: { id: "i0", type: "agent_message", text: "我會讀 a.txt。" } },
    { type: "item.started", item: { id: "i1", type: "command_execution", command: "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command 'Get-Content a.txt'" } },
    { type: "item.completed", item: { id: "i1", type: "command_execution", command: "x", exit_code: 1, aggregated_output: "not found" } },
    { type: "item.completed", item: { id: "i2", type: "command_execution", command: "/bin/bash -lc 'ls'", exit_code: 0 } },
    { type: "item.completed", item: { id: "i3", type: "file_change", changes: [{ path: "NOTE.md", kind: "add" }] } },
    { type: "item.completed", item: { id: "i4", type: "error", message: "failed to parse plugin hooks config C:\\x\\hooks.json: unknown field `modules`" } },
    { type: "item.completed", item: { id: "i5", type: "error", message: "model overloaded" } },
    { type: "error", message: "Reconnecting... 1/5" },
    { type: "turn.failed", error: { message: "stream closed" } },
  ].map((x) => JSON.stringify(x)).join("\n");
  assert.deepEqual(runSteps("codex", lines), [
    { kind: "done", text: "開始" }, { kind: "say", text: "我會讀 a.txt。" }, { kind: "tool", text: "執行 Get-Content a.txt" }, { kind: "error", text: "指令結束碼 1：not found" },
    { kind: "tool", text: "執行 ls" }, { kind: "tool", text: "改檔 NOTE.md（新增）" },
    { kind: "note", text: "failed to parse plugin hooks config C:\\x\\hooks.json: unknown field `modules`" }, { kind: "error", text: "model overloaded" },
    { kind: "error", text: "Reconnecting... 1/5（重試中）" }, { kind: "error", text: "stream closed" },
  ]);
});
