// Running a task without a terminal: the office starts the tool's own non-interactive mode in the repo and reads
// what it prints. No pane, no one to answer a permission prompt, so what the agent may do is fixed up front by the
// role's access level:
//   read  look only          Claude: only Read/Grep/Glob exist     Codex: --sandbox read-only
//   edit  change the repo    Claude: plus Edit/Write               Codex: --sandbox workspace-write (its own commands run sandboxed)
//   all   no limits          Claude: --dangerously-skip-permissions  Codex: --dangerously-bypass-approvals-and-sandbox
// For Claude in read and edit, --tools makes only the listed built-in tools exist at all (so no shell and no
// sub-agents, whatever the user's settings already allow), --strict-mcp-config without an MCP config loads no MCP
// server, and dontAsk refuses anything else instead of stopping to ask. Codex runs commands inside its sandbox.
// The prompt goes in on standard input, not on the command line: Windows limits a command line to 32,767 characters.

export const ACCESS = { read: "只讀", edit: "可改 repo", all: "全部放行" };
export const HEADLESS_TOOLS = ["claude", "codex"];
const CLAUDE_TOOLS = { read: "Read,Grep,Glob", edit: "Read,Grep,Glob,Edit,Write" };
const CODEX_SANDBOX = { read: "read-only", edit: "workspace-write" };

// A session id as the tools write them (a UUID, a thread id). Anything else, above all something starting with "-",
// is never handed to a tool's command line, where it would be read as an option.
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const sessionId = (s) => (typeof s === "string" && SESSION_ID.test(s) ? s : "");

// The program's arguments; the program is the tool's own command (claude, codex). The prompt is read from stdin.
// resume: a session to carry on (a task sent back as not finished) instead of starting a new one.
export function headlessArgs(task, access, { resume = null } = {}) {
  if (!HEADLESS_TOOLS.includes(task.tool)) throw new Error(`${task.tool} 還不能 headless 執行`);
  if (!ACCESS[access]) throw new Error(`不認識的權限 ${access}`);
  if (resume != null && !sessionId(resume)) throw new Error("這個 session 編號不像工具寫的，不能接着做");
  if (task.tool === "claude") {
    return ["-p", "--output-format", "stream-json", "--verbose",
      ...(task.model ? ["--model", task.model] : []), ...(task.effort ? ["--effort", task.effort] : []),
      ...(access === "all" ? ["--dangerously-skip-permissions"]
        : ["--tools", CLAUDE_TOOLS[access], "--strict-mcp-config", "--permission-mode", "dontAsk", "--allowedTools", CLAUDE_TOOLS[access]]),
      ...(resume ? ["--resume", resume] : [])];
  }
  return ["exec", "--json", "--skip-git-repo-check",
    ...(task.model ? ["-m", task.model] : []), ...(task.effort ? ["-c", `model_reasoning_effort=${task.effort}`] : []),
    ...(access === "all" ? ["--dangerously-bypass-approvals-and-sandbox"] : ["-s", CODEX_SANDBOX[access]]), ...(resume ? ["resume", resume] : []), "-"];
}

// Where a run stands before it has printed anything.
export const freshRun = () => ({ status: "working", reply: "", session: "", used: null, error: "" });

// Where a run stands after more of its output: state is what the earlier output gave, text is whole lines that
// follow. working, done or failed; its latest reply; its session id (to look at or resume it later); what it used
// once finished; and why it failed. A Codex `error` event on its own (it prints one while it reconnects) is only
// noted: the run fails on turn.failed, or when the program ends without finishing its turn.
export function runStep(tool, state, text) {
  const s = { ...freshRun(), ...state };
  for (const line of String(text).split(/\r?\n/)) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== "object") continue;
    if (tool === "claude") {
      if (e.type === "system" && sessionId(e.session_id)) s.session = e.session_id;
      if (e.type === "assistant") {
        const words = (e.message?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
        if (words) s.reply = words;
      }
      if (e.type === "result") {
        s.session = sessionId(e.session_id) || s.session;
        if (e.result) s.reply = e.result;
        s.status = e.is_error ? "failed" : "done";
        s.error = e.is_error ? e.result || e.subtype || "失敗" : "";
        const u = e.usage;
        if (u) s.used = { input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), cached: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 };
      }
    } else {
      if (e.type === "thread.started" && sessionId(e.thread_id)) s.session = e.thread_id;
      if (e.type === "item.completed" && e.item?.type === "agent_message" && e.item.text) s.reply = e.item.text;
      if (e.type === "turn.completed") {
        s.status = "done";
        s.error = "";
        const u = e.usage ?? {};
        s.used = { input: (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0), cached: u.cached_input_tokens ?? 0, output: u.output_tokens ?? 0 };
      }
      if (e.type === "turn.failed") { s.status = "failed"; s.error = e.error?.message ?? e.message ?? "失敗"; }
      if (e.type === "error" && s.status === "working") s.error = e.message ?? e.error?.message ?? "失敗";
    }
  }
  return s;
}

// Where a run stands from everything it has printed so far.
export const runState = (tool, text) => runStep(tool, freshRun(), text);

// What a run has done so far, step by step, for the user to follow while it goes: what it said, what it read,
// changed or ran, and what went wrong. Each step is { kind, text }: kind is say, think, tool, note, error or done.
// Lines that are not whole events are skipped.
const CUT = 300;
const cut = (s, n = CUT) => { const x = String(s ?? "").replace(/\s+/g, " ").trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
// A Codex command on Windows comes wrapped in the shell that runs it: shown as the command itself.
const bare = (cmd) => {
  const s = Array.isArray(cmd) ? cmd.join(" ") : String(cmd ?? "");
  const m = /^"?[^"]*?(?:pwsh|powershell|bash|sh|cmd)(?:\.exe)?"?\s+(?:-Command|-l?c|\/c)\s+([\s\S]*)$/i.exec(s);
  return m ? m[1].replace(/^'([\s\S]*)'$/, "$1").replace(/^"([\s\S]*)"$/, "$1") : s;
};
const CLAUDE_TOOL = { Read: "讀", Write: "寫", Edit: "改", MultiEdit: "改", Glob: "找檔案", Grep: "搜尋", Bash: "執行", PowerShell: "執行", WebFetch: "讀網頁", WebSearch: "上網搜尋", TodoWrite: "更新待辦", Task: "交給子代理", Agent: "交給子代理" };
function claudeTool(name, input = {}) {
  const what = input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ?? "";
  return `${CLAUDE_TOOL[name] ?? name}${what ? ` ${what}` : ""}`;
}
export function runSteps(tool, text) {
  const steps = [];
  const started = new Set();
  const add = (kind, s) => { const t = cut(s); if (t) steps.push({ kind, text: t }); };
  for (const line of String(text).split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== "object") continue;
    if (tool === "claude") {
      if (e.type === "system" && e.subtype === "init") add("done", "開始");
      else if (e.type === "assistant") {
        for (const c of e.message?.content ?? []) {
          if (c.type === "text") add("say", c.text);
          else if (c.type === "thinking") add("think", c.thinking);
          else if (c.type === "tool_use") add("tool", claudeTool(c.name, c.input));
        }
      } else if (e.type === "user") {
        for (const c of e.message?.content ?? []) {
          if (c.type === "tool_result" && c.is_error) add("error", Array.isArray(c.content) ? c.content.map((x) => x.text ?? "").join(" ") : c.content);
        }
      } else if (e.type === "result") add(e.is_error ? "error" : "done", e.is_error ? e.result || e.subtype || "失敗" : "完成");
    } else if (tool === "codex") {
      const it = e.item ?? {};
      if (e.type === "thread.started") add("done", "開始");
      else if (e.type === "item.started" && it.type === "command_execution") { started.add(it.id); add("tool", `執行 ${bare(it.command)}`); }
      else if (e.type === "item.completed") {
        if (it.type === "agent_message") add("say", it.text);
        else if (it.type === "reasoning") add("think", it.text);
        else if (it.type === "command_execution") {
          if (!started.has(it.id)) add("tool", `執行 ${bare(it.command)}`);
          if (it.exit_code != null && it.exit_code !== 0) add("error", `指令結束碼 ${it.exit_code}${it.aggregated_output ? `：${it.aggregated_output}` : ""}`);
        } else if (it.type === "file_change") add("tool", `改檔 ${(it.changes ?? []).map((c) => `${c.path}${c.kind ? `（${{ add: "新增", delete: "刪除", update: "修改" }[c.kind] ?? c.kind}）` : ""}`).join("、")}`);
        else if (it.type === "web_search") add("tool", `上網搜尋 ${it.query ?? ""}`);
        else if (it.type === "mcp_tool_call") add("tool", `${it.server ?? ""}${it.server ? "." : ""}${it.tool ?? "工具"}`);
        // Codex's warning about the user's own plugin or hooks settings is not the task going wrong: shown as a note.
        else if (it.type === "error") add(/^failed to (parse|load) .*(plugin|hooks?) .*config/i.test(it.message ?? "") ? "note" : "error", it.message);
      } else if (e.type === "turn.failed") add("error", e.error?.message ?? "失敗");
      else if (e.type === "error") add("error", `${e.message ?? "連線錯誤"}（重試中）`);
      else if (e.type === "turn.completed") add("done", "完成");
    }
  }
  return steps;
}
