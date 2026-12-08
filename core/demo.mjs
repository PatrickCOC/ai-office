// Demo mode: the office with everything outside it pretended, so it can be tried without Herdr, without any AI tool
// and without spending anything. Sessions are made up, they "work" for a few seconds and reply with canned text;
// headless runs write a made-up event stream, step by step, in the tools' own formats. Nothing here starts a
// process or calls a model. Data lives in a temporary folder of its own.
// The made-up content (departments, tasks, replies) is in Chinese or English: the system's language, or --lang.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WORK_MS = 7000;   // how long a pretend session works on a prompt
const STEP_MS = 1500;   // the gap between a pretend headless run's steps

// The demo's own words. The office's messages to agents stay as the office writes them.
const TEXT = {
  zh: {
    game: "遊戲", web: "網站", gameReadme: "# 小遊戲\n", webReadme: "# 網站\n",
    tuning: "調整角色跳躍手感", tuningScreen: "正在調整跳躍的重力和起跳速度…", tuned: "跳躍手感調好了。",
    install: "要執行 npm install 嗎？", confirmed: "已確認，繼續安裝…", installed: "安裝完成。", working: "工作中…",
    carryOn: (m) => `接着做：${m}`,
    reply: (t) => `（示範）已完成：${t}\n做了甚麼：讀了 README.md 和 src/，改了 2 個檔案。\n跑了甚麼檢查：相關的 3 個測試通過。\n有沒有未解決的問題：沒有。`,
    followed: (m) => `已補上：${m}\n改了 1 個檔案，相關測試通過。\n沒有未解決的問題。`,
    runSay: (t) => `我先看看這個任務：${t}`, runFollow: (m) => `我接着做：${m}`,
    runDone: (t) => `（示範）已完成：${t}。讀了 README.md 和 src/，改了 1 個檔案，沒有未解決的問題。`,
    runFollowed: (m) => `已補上：${m}。沒有未解決的問題。`,
    skills: ["先寫測試，再寫程式", "按步驟找出問題的根源", "說完成之前先驗證"],
    tasks: ["修好登入頁的錯字", "整理 README 的安裝步驟", "替主選單加一個設定按鈕"],
  },
  en: {
    game: "Game", web: "Website", gameReadme: "# A small game\n", webReadme: "# Website\n",
    tuning: "Tune the character's jump", tuningScreen: "Adjusting the jump's gravity and take-off speed…", tuned: "The jump feels right now.",
    install: "Run npm install?", confirmed: "Confirmed, installing…", installed: "Installed.", working: "Working…",
    carryOn: (m) => `Carrying on: ${m}`,
    reply: (t) => `(demo) Done: ${t}\nWhat I did: read README.md and src/, changed 2 files.\nChecks: the 3 related tests pass.\nOpen issues: none.`,
    followed: (m) => `Added: ${m}\nChanged 1 file; the related tests pass.\nOpen issues: none.`,
    runSay: (t) => `Let me look at this task first: ${t}`, runFollow: (m) => `Carrying on with: ${m}`,
    runDone: (t) => `(demo) Done: ${t}. Read README.md and src/, changed 1 file, no open issues.`,
    runFollowed: (m) => `Added: ${m}. No open issues.`,
    skills: ["Write the test first, then the code", "Find the root cause step by step", "Verify before saying it is done"],
    tasks: ["Fix the typo on the login page", "Tidy the README's install steps", "Add a settings button to the main menu"],
  },
};
// The system's language, unless one is given: Chinese for a Chinese locale, English otherwise.
export const demoLang = (given) => (given === "zh" || given === "en" ? given : /^zh/i.test(Intl.DateTimeFormat().resolvedOptions().locale) ? "zh" : "en");

const firstLine = (text) => String(text).split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
// The office sends what is still missing after this line (see core/office/message.mjs).
const isFollowUp = (text) => /^這個任務還沒有完成/.test(String(text));
const missing = (text) => String(text).split(/\r?\n/)[1]?.trim() ?? "";

// A sample repo: a git folder with a few files, so the office treats it as a project.
function sampleRepo(dir, name, files) {
  const path = join(dir, name);
  mkdirSync(join(path, ".git"), { recursive: true });
  writeFileSync(join(path, ".git", "HEAD"), "ref: refs/heads/main\n");
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(path, f, ".."), { recursive: true }); writeFileSync(join(path, f), text); }
  return path.split("\\").join("/");
}

export function demoWorld({ lang } = {}) {
  const T = TEXT[demoLang(lang)];
  const dir = mkdtempSync(join(tmpdir(), "ai-office-demo-"));
  const repos = {
    game: sampleRepo(dir, "game", { "README.md": T.gameReadme, "src/main.js": "// game\n" }),
    web: sampleRepo(dir, "web", { "README.md": T.webReadme, "src/login.html": "<form></form>\n" }),
  };
  const home = sampleRepo(dir, "office-home", { "README.md": "# office\n" });
  // What a pretend session answers, as the last lines of its pane.
  const replyFor = (prompt) => (isFollowUp(prompt) ? T.followed(missing(prompt)) : T.reply(firstLine(prompt)));

  // ---- pretend Herdr: workspaces, panes and the agents in them ----
  let n = 0;
  const workspaces = [{ workspace_id: "w1", label: "game" }, { workspace_id: "w2", label: "web" }];
  const agents = [
    { agent: "codex", agent_status: "working", pane_id: "w1:p1", workspace_id: "w1", cwd: repos.game, name: "", terminal_title_stripped: T.tuning },
    { agent: "claude", agent_status: "idle", pane_id: "w1:p2", workspace_id: "w1", cwd: repos.game, name: "", terminal_title_stripped: "" },
    { agent: "claude", agent_status: "blocked", pane_id: "w2:p1", workspace_id: "w2", cwd: repos.web, name: "", terminal_title_stripped: T.install },
  ];
  const screens = new Map([["w1:p1", T.tuningScreen], ["w1:p2", ""], ["w2:p1", `${T.install}\n❯ 1. Yes\n  2. No`]]);
  const labels = new Map();
  const paneDir = new Map(); // pane -> the folder it was opened in
  const timers = new Set();
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
  const agentOf = (key) => agents.find((a) => a.pane_id === key || (a.name && a.name === key));
  // The session already working at the start finishes after a while, then stays idle.
  later(20000, () => { const a = agentOf("w1:p1"); if (a) { a.agent_status = "idle"; screens.set(a.pane_id, T.tuned); } });

  const source = () => ({ agents, workspaces });
  const read = (pane) => { if (!agents.some((a) => a.pane_id === pane)) throw new Error("讀不到這個 pane"); return screens.get(pane) ?? ""; };
  function run(args) {
    const [group, verb] = args;
    const flag = (name) => args[args.indexOf(name) + 1];
    if (group === "workspace" && verb === "create") {
      const ws = `w${workspaces.length + 1}`;
      workspaces.push({ workspace_id: ws, label: flag("--label") });
      const pane = `${ws}:p${++n}`;
      paneDir.set(pane, flag("--cwd"));
      return { result: { workspace: { workspace_id: ws }, root_pane: { pane_id: pane } } };
    }
    if (group === "tab" && verb === "create") {
      const pane = `${flag("--workspace")}:p${10 + ++n}`;
      paneDir.set(pane, flag("--cwd"));
      return { result: { root_pane: { pane_id: pane } } };
    }
    if (group === "agent" && verb === "start") {
      const pane = flag("--pane");
      agents.push({ agent: flag("--kind"), agent_status: "idle", pane_id: pane, workspace_id: pane.split(":")[0], cwd: paneDir.get(pane) ?? home, name: args[2], terminal_title_stripped: "" });
      return { result: { agent: { pane_id: pane } } };
    }
    if (group === "agent" && verb === "prompt") {
      const a = agentOf(args[2]);
      if (!a) throw new Error("找不到這個 session");
      a.agent_status = "working";
      a.terminal_title_stripped = isFollowUp(args[3]) ? T.carryOn(missing(args[3])) : firstLine(args[3]);
      screens.set(a.pane_id, T.working);
      later(WORK_MS, () => { a.agent_status = "done"; screens.set(a.pane_id, replyFor(args[3])); });
      return { result: {} };
    }
    if (group === "agent" && verb === "focus") {
      // "Going to" a session waiting for confirmation: in the demo, it is answered for the user a moment later.
      const a = agentOf(args[2]);
      if (a?.agent_status === "blocked") later(2000, () => { a.agent_status = "working"; screens.set(a.pane_id, T.confirmed); later(WORK_MS, () => { a.agent_status = "idle"; screens.set(a.pane_id, T.installed); }); });
      return { result: {} };
    }
    if (group === "pane" && verb === "rename") { labels.set(args[2], args[3]); return { result: {} }; }
    if (group === "pane" && verb === "get") return { result: { pane: { label: labels.get(args[2]) ?? null } } };
    if (group === "pane" && verb === "close") {
      const i = agents.findIndex((a) => a.pane_id === args[2]);
      if (i >= 0) agents.splice(i, 1);
      return { result: {} };
    }
    return { result: {} };
  }

  // ---- pretend headless runs: the tools' own event streams, written a step at a time ----
  const running = new Map(); // pid -> the timers of its run
  let pid = 90000;
  function launch(program, args, { log, input }) {
    const me = ++pid;
    const prompt = readFileSync(input, "utf8");
    const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : args.includes("resume") ? args[args.indexOf("resume") + 1] : null;
    const session = resume ?? `demo-${me}`;
    const follow = isFollowUp(prompt);
    const say = follow ? T.runFollow(missing(prompt)) : T.runSay(firstLine(prompt));
    const done = follow ? T.runFollowed(missing(prompt)) : T.runDone(firstLine(prompt));
    const lines = program === "codex" ? [
      { type: "thread.started", thread_id: session },
      { type: "item.completed", item: { id: "i1", type: "agent_message", text: say } },
      { type: "item.started", item: { id: "i2", type: "command_execution", command: "ls src" } },
      { type: "item.completed", item: { id: "i2", type: "command_execution", command: "ls src", exit_code: 0 } },
      { type: "item.completed", item: { id: "i3", type: "file_change", changes: [{ path: "src/main.js", kind: "update" }] } },
      { type: "item.completed", item: { id: "i4", type: "agent_message", text: done } },
      { type: "turn.completed", usage: { input_tokens: 9200, cached_input_tokens: 6400, output_tokens: 820 } },
    ] : [
      { type: "system", subtype: "init", session_id: session },
      { type: "assistant", message: { content: [{ type: "text", text: say }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "README.md" } }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Glob", input: { pattern: "src/**" } }] } },
      { type: "assistant", message: { content: [{ type: "text", text: done }] } },
      { type: "result", is_error: false, result: done, session_id: session, usage: { input_tokens: 1200, cache_read_input_tokens: 8800, output_tokens: 640 } },
    ];
    writeFileSync(log, "");
    const mine = new Set();
    running.set(me, mine);
    lines.forEach((line, i) => {
      const t = setTimeout(() => {
        mine.delete(t);
        appendFileSync(log, `${JSON.stringify(line)}\n`);
        if (i === lines.length - 1) running.delete(me);
      }, (i + 1) * STEP_MS);
      mine.add(t);
    });
    return { pid: me };
  }
  const alive = (p) => running.has(p);
  const stop = (p) => { for (const t of running.get(p) ?? []) clearTimeout(t); running.delete(p); return true; };

  // ---- quota and the rest: made up, read by nothing outside ----
  const at = Date.now();
  const plan = () => [
    { tool: "claude", group: "Claude", window: "5 小時", remaining: 72, resetsAt: at + 2.5 * 3600_000 },
    { tool: "claude", group: "Claude", window: "每週", remaining: 58, resetsAt: at + 4 * 86400_000 },
    { tool: "codex", group: "Codex", window: "每週", remaining: 81, resetsAt: at + 3 * 86400_000 },
  ];
  const catalog = () => [
    { name: "test-driven-development", description: T.skills[0], tools: ["claude"] },
    { name: "systematic-debugging", description: T.skills[1], tools: ["claude", "codex"] },
    { name: "verification-before-completion", description: T.skills[2], tools: ["claude"] },
  ];
  const trusted = () => ({ claude: new Set(["*"]), codex: new Set(["*"]), grok: new Set(["*"]), antigravity: new Set(["*"]) });

  return {
    dir, repos, text: T,
    options: {
      // Its own Claude folder: setting up the Claude quota in the demo never touches the real one.
      claudeDir: (mkdirSync(join(dir, "claude"), { recursive: true }), join(dir, "claude").split("\\").join("/")),
      dataFile: join(dir, "office.json").split("\\").join("/"), home, source, run, read, launch, alive, stop,
      identify: (p) => `demo-${p}`, ready: () => null, trust: trusted, plan, grok: async () => [], agy: async () => [],
      settleMs: WORK_MS + 1000, // a pretend session never pauses mid-task, so a short wait is enough
      // Always the built-in art: the demo shows what anyone who downloads the office sees, never an asset pack.
      context: (a) => DEMO_CONTEXT[a.agent] ?? null, totals: () => null, assets: () => ({}), catalog, skills: () => catalog().map((s) => s.name), demo: true,
    },
    close: () => { for (const t of timers) clearTimeout(t); for (const p of running.keys()) stop(p); },
  };
}

// What a pretend session runs with, shown where an idle session is picked for a task.
const DEMO_CONTEXT = { claude: { tokens: 48000, window: 200000, model: "sonnet", effort: "high" }, codex: { tokens: 63000, window: 258400, model: "gpt-6.1-terra", effort: "medium" } };

// The office's first state in the demo: two departments and two tasks already under way, so there is something to
// look at, accept or send back from the first minute.
export async function seedDemo(base, world) {
  const { repos, text: T } = world;
  const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
  const api = (method, path, body) => fetch(`${base}/api${path}`, { method, headers: { "x-office-token": token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
  await api("POST", "/repos", { path: repos.game, name: T.game, tools: ["claude", "codex"] });
  await api("POST", "/repos", { path: repos.web, name: T.web, tools: ["claude", "codex"] });
  await api("POST", "/tasks", { tasks: [
    { what: T.tasks[0], role: "dev", repos: ["r2"], tool: "claude", run: "pane", immediate: true },
    { what: T.tasks[1], role: "dev", repos: ["r1"], tool: "codex", run: "headless", access: "read", immediate: true },
    { what: T.tasks[2], role: "dev", repos: ["r1"], tool: "claude", run: "pane" },
  ] });
}
