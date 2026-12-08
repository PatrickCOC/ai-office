// The office server end to end, with Herdr replaced by a recorder so no pane is opened.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOffice } from "../bin/office.mjs";

// stop and identify stand in for the system: no test ends a real process or asks the system about one.
async function office(t, { agents = [], failOn, output = "", plan = () => [], ready = () => null, totals = () => null, launch, alive, stop, identify = () => "start-1", trust = () => ({ claude: new Set(["*"]), codex: new Set(["*"]) }), claudeDir } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "office-test-"));
  // Claude Code's folder for the office: a scratch one, so no test touches the real ~/.claude.
  claudeDir ??= join(dir, "claude");
  mkdirSync(claudeDir, { recursive: true });
  const repo = join(dir, "game");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repo, "AGENTS.md"), "# rules\n");
  const calls = [];
  const live = [...agents];
  const run = (args) => {
    calls.push(args);
    if (failOn && args[0] === failOn[0] && args[1] === failOn[1]) throw new Error("herdr 失敗");
    if (args[1] === "create") return { result: { root_pane: { pane_id: `w9:p${calls.length}` } } };
    return { result: {} };
  };
  const stopped = [];
  const options = { claudeDir, plan, ready, totals, ...(launch ? { launch } : {}), ...(alive ? { alive } : {}), stop: (pid) => { stopped.push(pid); return stop ? stop(pid) : true; }, identify, grok: async () => [], agy: async () => [], context: () => null, port: 0, dataFile: join(dir, "office.json"), trust, source: () => ({ agents: live, workspaces: [] }), run, read: () => output, settleMs: 0, skills: () => ["test-driven-development", "systematic-debugging", "verification-before-completion"] };
  const servers = [];
  t.after(() => { for (const x of servers) x.close(); rmSync(dir, { recursive: true, force: true }); });
  // An office on the data file: a second one stands for the office after a restart.
  const connect = async () => {
    const server = await startOffice(options);
    servers.push(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
    const api = async (method, path, body, headers = { "X-Office-Token": token }) => {
      const res = await fetch(base + path, { method, headers: { ...headers, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    return { api, base };
  };
  const first = await connect();
  return { dir, repo, claudeDir, calls, live, stopped, ...first, restart: async () => { servers[0].close(); return connect(); } };
}

test("the API refuses calls without the page's token", async (t) => {
  const o = await office(t);
  assert.equal((await o.api("GET", "/api/state", null, {})).status, 403);
  assert.equal((await o.api("POST", "/api/repos", { path: o.repo }, { "X-Office-Token": "wrong" })).status, 403);
  assert.equal((await o.api("GET", "/api/state")).status, 200);
});

test("inspecting a path reports whether it is a folder, its git branch and its rule files", async (t) => {
  const o = await office(t);
  const ok = await o.api("POST", "/api/inspect", { path: o.repo });
  assert.deepEqual([ok.body.exists, ok.body.branch, ok.body.rules, ok.body.folder], [true, "main", ["AGENTS.md"], "game"]);
  assert.equal((await o.api("POST", "/api/inspect", { path: join(o.dir, "nope") })).body.exists, false);
});

test("a repo can be added, renamed and tagged, and a folder that does not exist is refused", async (t) => {
  const o = await office(t);
  assert.equal((await o.api("POST", "/api/repos", { path: join(o.dir, "nope") })).status, 400);
  const added = await o.api("POST", "/api/repos", { path: o.repo, tags: ["遊戲"] });
  assert.deepEqual([added.status, added.body.rooms[0].name, added.body.rooms[0].tags], [200, "game", ["遊戲"]]);
  const renamed = await o.api("POST", "/api/repos/r1", { name: "手機遊戲", tags: ["遊戲", "Godot"] });
  assert.deepEqual([renamed.body.rooms[0].name, renamed.body.rooms[0].tags], ["手機遊戲", ["遊戲", "Godot"]]);
  assert.equal(JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8")).repos[0].name, "手機遊戲");
});

test("an immediate task opens a pane through Herdr, sends the user's words and shows who took it, without writing any file", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo, name: "手機遊戲" });
  // The agent the office starts shows up in its pane, as Herdr would report it.
  o.live.push({ agent: "codex", agent_status: "working", pane_id: "w9:p1", workspace_id: "w9", cwd: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "修正日期顯示錯誤", repos: ["r1"], role: "dev", immediate: true }] });
  assert.deepEqual([r.status, r.body.errors], [200, []]);
  assert.deepEqual(o.calls.map((c) => c.slice(0, 2).join(" ")), ["workspace create", "agent start", "agent prompt", "pane rename"]);
  assert.deepEqual(o.calls[3].slice(2), ["w9:p1", "t1 開發｜修正日期顯示錯誤"]);
  assert.deepEqual(o.calls[1].slice(2), ["dev-t1", "--kind", "codex", "--pane", "w9:p1", "--", "--model", "gpt-6.1-sol"]);
  assert.match(o.calls[2][3], /^修正日期顯示錯誤\n\n（你的角色：開發[，。][^\n]*\n完成後簡短回報/);
  assert.equal(existsSync(join(o.repo, "docs")), false);
  assert.equal(r.body.view.queue.length, 0);

  const [agent] = (await o.api("GET", "/api/state")).body.rooms[0].agents;
  assert.deepEqual([agent.role, agent.title, agent.task], ["開發", "修正日期顯示錯誤", "t1"]);
});

test("a task that is not immediate waits in the queue, can be changed there, and goes out when dispatched", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  const opened = await o.api("POST", "/api/tasks", { tasks: [{ what: "寫測試", repos: ["r1"], role: "dev" }] });
  assert.deepEqual([opened.body.view.queue.length, o.calls.length], [1, 0]);
  const changed = await o.api("POST", "/api/tasks/t1", { role: "qa", tool: "claude" });
  assert.deepEqual([changed.body.queue[0].role, changed.body.queue[0].tool, changed.body.queue[0].model], ["qa", "claude", "haiku"]);
  assert.equal((await o.api("POST", "/api/tasks/t1", { model: "sonnet" })).body.queue[0].model, "sonnet");
  const sent = await o.api("POST", "/api/dispatch", { ids: ["t1"] });
  assert.deepEqual([sent.body.errors, sent.body.view.queue.length], [[], 0]);
  assert.deepEqual(o.calls[1].slice(2), ["qa-t1", "--kind", "claude", "--pane", "w9:p1", "--", "--model", "sonnet"]);
});

test("a task that starts after another is held, then dispatched once that one is accepted", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "第一步", repos: ["r1"], role: "dev" }, { what: "第二步", repos: ["r1"], role: "dev" }] });
  await o.api("POST", "/api/tasks/t2", { start: { type: "after", task: "t1" } });
  const sent = await o.api("POST", "/api/dispatch", { ids: ["t1", "t2"] });
  assert.equal(o.calls.filter((c) => c[1] === "start").length, 1);
  assert.deepEqual(sent.body.view.queue.map((q) => [q.id, q.status]), [["t2", "scheduled"]]);
  await o.api("POST", "/api/tasks/t1/accept");
  const after = await o.api("GET", "/api/state");
  assert.equal(o.calls.filter((c) => c[1] === "start").length, 2);
  assert.deepEqual(after.body.queue, []);
});

test("when Herdr fails the task stays in the queue and the error is reported", async (t) => {
  const o = await office(t, { failOn: ["agent", "start"] });
  await o.api("POST", "/api/repos", { path: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  assert.equal(r.body.errors.length, 1);
  assert.match(r.body.errors[0], /t1.*herdr 失敗/);
  assert.equal(r.body.view.queue.length, 1);
});

test("a finished task shows what its agent last said and can be accepted", async (t) => {
  const o = await office(t, { output: "改了 a.js，測試通過。" });
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "working", pane_id: "w9:p1", workspace_id: "w9", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  o.live[0].agent_status = "done";
  const state = (await o.api("GET", "/api/state")).body;
  assert.deepEqual(state.needsYou.map((n) => [n.kind, n.task]), [["accept", "t1"]]);
  const result = (await o.api("GET", "/api/tasks/t1/result")).body;
  assert.deepEqual([result.result, result.pane, result.what], ["改了 a.js，測試通過。", "w9:p1", "x"]);
  assert.deepEqual((await o.api("POST", "/api/tasks/t1/accept")).body.needsYou, []);
  assert.deepEqual(o.calls.at(-1), ["pane", "rename", "w9:p1", "已驗收 t1｜x"]);
});

test("a pane the office opened for a task can be closed as the task is accepted; a borrowed session never", async (t) => {
  const o = await office(t, { output: "好了" });
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "working", pane_id: "w9:p1", workspace_id: "w9", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  o.live[0].agent_status = "done";
  assert.equal((await o.api("GET", "/api/tasks/t1/result")).body.closable, true);
  const r = await o.api("POST", "/api/tasks/t1/accept", { close: true });
  assert.deepEqual([r.status, r.body.needsYou], [200, []]);
  assert.deepEqual(o.calls.at(-1), ["pane", "close", "w9:p1"]);

  // A session that was already open: never closed, and the acceptance does not happen either.
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "y", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  o.live.at(-1).agent_status = "done";
  assert.equal((await o.api("GET", "/api/tasks/t2/result")).body.closable, false);
  assert.match((await o.api("POST", "/api/tasks/t2/accept", { close: true })).body.error, /不能替你關閉/);
  assert.ok(!o.calls.some((c) => c[0] === "pane" && c[1] === "close" && c[2] === "w1:p4"));
  assert.equal((await o.api("GET", "/api/state")).body.needsYou.find((n) => n.task === "t2")?.kind, "accept");
});

test("direct pane close requires authentication and a live pane, and closes a borrowed session without accepting its task", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  assert.equal((await o.api("POST", "/api/panes/close", { pane: "w1:p4" }, {})).status, 403);
  for (const pane of [null, {}, "--all", "w1:p99"]) {
    assert.equal((await o.api("POST", "/api/panes/close", { pane })).status, 400);
  }
  assert.ok(!o.calls.some((c) => c[0] === "pane" && c[1] === "close"));
  const closed = await o.api("POST", "/api/panes/close", { pane: "w1:p4" });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.ok, true);
  assert.deepEqual(o.calls.filter((c) => c[0] === "pane" && c[1] === "close"), [["pane", "close", "w1:p4"]]);
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.equal(data.tasks[0].status, "closed");
  assert.ok(data.tasks[0].closedAt);
  // Herdr no longer reports the pane on the next refresh.
  o.live.length = 0;
  assert.equal((await o.api("GET", "/api/state")).body.rooms[0].agents.length, 0);
  assert.equal((await o.api("POST", "/api/panes/close", { pane: "w1:p4" })).status, 400);
});

test("direct pane close rechecks resident and meeting protection on the server", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  const file = join(o.dir, "office.json");
  const initial = JSON.parse(readFileSync(file, "utf8"));
  for (const patch of [
    { sessions: { host: { pane: "w1:p4" }, heads: {} } },
    { sessions: { host: null, heads: { r1: { pane: "w1:p4" } } } },
    { tasks: [{ id: "t1", pane: "w1:p4", meeting: "m1", status: "delivered" }] },
  ]) {
    writeFileSync(file, JSON.stringify({ ...initial, ...patch }));
    const r = await o.api("POST", "/api/panes/close", { pane: "w1:p4" });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /主持|主管|會議任務/);
  }
  assert.ok(!o.calls.some((c) => c[0] === "pane" && c[1] === "close"));
});

test("direct pane close reports Herdr failure without marking its task closed", async (t) => {
  const o = await office(t, { failOn: ["pane", "close"] });
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  const r = await o.api("POST", "/api/panes/close", { pane: "w1:p4" });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /herdr 失敗/);
  assert.equal(JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8")).tasks[0].status, "dispatched");
});

test("a pane task found not finished goes back to the same pane with only what is missing, then waits for acceptance again", async (t) => {
  const o = await office(t, { output: "做了一半" });
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "working", pane_id: "w9:p1", workspace_id: "w9", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  o.live[0].agent_status = "done";
  assert.match((await o.api("POST", "/api/tasks/t1/followup", { note: " " })).body.error, /還差甚麼/);
  const r = await o.api("POST", "/api/tasks/t1/followup", { note: "測試還沒跑" });
  assert.equal(r.status, 200);
  const prompt = o.calls.find((c) => c[0] === "agent" && c[1] === "prompt" && c[3].startsWith("這個任務還沒有完成"));
  assert.deepEqual(prompt.slice(0, 3), ["agent", "prompt", "w9:p1"]);
  assert.match(prompt[3], /接着做：\n測試還沒跑\n/);
  // Not waiting for acceptance while it carries on; once it stops again, it is, with the round counted.
  o.live[0].agent_status = "working";
  assert.deepEqual((await o.api("GET", "/api/state")).body.needsYou, []);
  o.live[0].agent_status = "done";
  const again = (await o.api("GET", "/api/state")).body.needsYou.find((n) => n.task === "t1");
  assert.deepEqual([again.kind, again.rounds], ["accept", 1]);
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.deepEqual([data.tasks[0].status, data.tasks[0].pane, data.tasks[0].followUps.map((f) => f.note)], ["dispatched", "w9:p1", ["測試還沒跑"]]);
  // The pane closed: nothing to carry on in.
  o.live.length = 0;
  assert.match((await o.api("POST", "/api/tasks/t1/followup", { note: "再試" })).body.error, /pane 已經關閉|不能接着做/);
});

test("a headless run found not finished is carried on by a new run on the same session, told only what is missing", async (t) => {
  const launched = [];
  const running = new Set(); // the pids still running
  const o = await office(t, { launch: (program, args, opts) => { launched.push({ program, args, opts }); running.add(4242 + launched.length); return { pid: 4242 + launched.length }; }, alive: (pid) => running.has(pid) });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "修好登入", repos: ["r1"], role: "dev", tool: "codex", run: "headless", access: "read", immediate: true }] });
  writeFileSync(launched[0].opts.log, [{ type: "thread.started", thread_id: "th7" }, { type: "item.completed", item: { type: "agent_message", text: "改了一半" } }, { type: "turn.completed", usage: {} }].map((x) => JSON.stringify(x)).join("\n") + "\n");
  running.clear();
  const s = (await o.api("GET", "/api/state")).body;
  const item = s.needsYou.find((n) => n.task === "t1");
  assert.deepEqual([item.kind, item.reply, item.rounds], ["accept", "改了一半", 0]);
  assert.match((await o.api("POST", "/api/tasks/t1/followup", { note: "還有登出", run: "t0-9" })).body.error, /較早|不是/);
  const r = await o.api("POST", "/api/tasks/t1/followup", { note: "還有登出", run: "t1-1" });
  assert.deepEqual(r.body.error, undefined);
  assert.equal(launched.length, 2);
  assert.deepEqual(launched[1].args.slice(-3), ["resume", "th7", "-"]);
  assert.ok(launched[1].args.includes("read-only"));
  assert.match(readFileSync(launched[1].opts.input, "utf8"), /^這個任務還沒有完成，請在同一個工作上接着做：\n還有登出\n/);
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  const task = data.tasks[0];
  assert.deepEqual([task.status, task.headless.run, task.followUp, task.followUps.map((f) => f.note)], ["dispatched", "t1-2", null, ["還有登出"]]);
  // Still working: it cannot be sent back again yet.
  assert.match((await o.api("POST", "/api/tasks/t1/followup", { note: "再一次", run: "t1-2" })).body.error, /執行中/);
});

test("a task for an existing session goes to an idle agent in the repo with a single prompt", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "改一個錯字", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  assert.deepEqual([r.body.errors, r.body.notes], [[], []]);
  assert.deepEqual(o.calls.map((c) => c.slice(0, 3)), [["pane", "get", "w1:p4"], ["agent", "prompt", "w1:p4"], ["pane", "rename", "w1:p4"]]);
  assert.equal(o.calls[2][3], "t1 開發｜改一個錯字");
  assert.match(o.calls[1][3], /^改一個錯字\n\n完成後簡短回報/);
  const [agent] = r.body.view.rooms[0].agents;
  assert.deepEqual([agent.pane, agent.role, agent.task], ["w1:p4", "開發", "t1"]);
});

test("a task meant for an idle session goes to one of the provider chosen, not the role's", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  o.live.push({ agent: "claude", agent_status: "idle", pane_id: "w1:p5", workspace_id: "w1", cwd: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "claude", reuse: true, immediate: true }] });
  assert.deepEqual([r.body.errors, r.body.notes], [[], []]);
  assert.deepEqual(o.calls.filter((c) => c[1] === "prompt").map((c) => c[2]), ["w1:p5"]);
});

test("a task goes to the idle session the user picked, and says so when that one is no longer free", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p5", workspace_id: "w1", cwd: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "codex", reuse: true, idlePane: "w1:p5", immediate: true }] });
  assert.deepEqual([r.body.errors, r.body.notes], [[], []]);
  assert.deepEqual(o.calls.filter((c) => c[1] === "prompt").map((c) => c[2]), ["w1:p5"]);
  o.live[1].agent_status = "working";
  const again = await o.api("POST", "/api/tasks", { tasks: [{ what: "y", repos: ["r1"], role: "dev", tool: "codex", reuse: true, idlePane: "w1:p5", immediate: true }] });
  assert.match(again.body.notes[0], /t2：你選的 session（w1:p5）已經不閒置，改派給 w1:p4/);
  assert.deepEqual(o.calls.filter((c) => c[1] === "prompt").map((c) => c[2]), ["w1:p5", "w1:p4"]);
});

test("the office sets Claude's status line up to save its quota, and gives the user's own back", async (t) => {
  const claudeDir = mkdtempSync(join(tmpdir(), "claude-dir-"));
  t.after(() => rmSync(claudeDir, { recursive: true, force: true }));
  const mine = { statusLine: { type: "command", command: "my line", padding: 1 }, theme: "dark" };
  writeFileSync(join(claudeDir, "settings.json"), JSON.stringify(mine, null, 2));
  const o = await office(t, { claudeDir });
  assert.equal((await o.api("GET", "/api/state")).body.claudeStatusLine, "other");
  const r = await o.api("POST", "/api/claude-quota/setup");
  assert.equal(r.status, 200);
  assert.equal(r.body.claudeStatusLine, "office");
  const now = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
  assert.match(now.statusLine.command, /claude-statusline\.mjs"$/);
  assert.deepEqual([now.theme, now.statusLine.padding], ["dark", 1]);
  assert.deepEqual(JSON.parse(readFileSync(join(claudeDir, "office-statusline.json"), "utf8")).previous, mine.statusLine);
  const backup = readdirSync(claudeDir).find((f) => f.startsWith("settings.json.office-backup-"));
  assert.deepEqual(JSON.parse(readFileSync(join(claudeDir, backup), "utf8")), mine);
  assert.match((await o.api("POST", "/api/claude-quota/setup")).body.error, /已經設定/);
  const back = await o.api("POST", "/api/claude-quota/restore");
  assert.equal(back.body.claudeStatusLine, "other");
  assert.deepEqual(JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8")), mine);
});

test("Claude settings the office cannot read are left as they are", async (t) => {
  const o = await office(t);
  const { claudeDir } = o;
  writeFileSync(join(claudeDir, "settings.json"), "{ not json");
  assert.match((await o.api("POST", "/api/claude-quota/setup")).body.error, /讀不懂/);
  assert.equal(readFileSync(join(claudeDir, "settings.json"), "utf8"), "{ not json");
  // No settings yet: one is made with only the status line.
  rmSync(join(claudeDir, "settings.json"));
  assert.equal((await o.api("GET", "/api/state")).body.claudeStatusLine, "none");
  await o.api("POST", "/api/claude-quota/setup");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"))), ["statusLine"]);
});

test("when no session is idle, a task meant for one opens a new pane instead and says so", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  assert.deepEqual(r.body.errors, []);
  assert.match(r.body.notes[0], /t1.*沒有閒置的 session.*新的 pane/);
  assert.deepEqual(o.calls.map((c) => c.slice(0, 2).join(" ")), ["workspace create", "agent start", "agent prompt", "pane rename"]);
});

test("a role's tool and skills can be changed, and it gets suggestions from the installed skills", async (t) => {
  const o = await office(t);
  const before = (await o.api("GET", "/api/state")).body;
  assert.deepEqual(before.roles.find((r) => r.id === "dev").suggest, ["verification-before-completion"]);
  const after = await o.api("POST", "/api/roles/dev", { tool: "claude", skills: ["test-driven-development", "verification-before-completion"] });
  const dev = after.body.roles.find((r) => r.id === "dev");
  assert.deepEqual([dev.tool, dev.model, dev.skills, dev.suggest], ["claude", "sonnet", ["test-driven-development", "verification-before-completion"], ["systematic-debugging"]]);
  assert.equal((await o.api("POST", "/api/roles/dev", { model: "haiku" })).body.roles.find((r) => r.id === "dev").model, "haiku");
  assert.deepEqual(after.body.installed, ["test-driven-development", "systematic-debugging", "verification-before-completion"]);
});

test("two offices on the same data file see each other's changes instead of overwriting them", async (t) => {
  const a = await office(t);
  const second = await startOffice({ plan: () => [], grok: async () => [], agy: async () => [], context: () => null, port: 0, dataFile: join(a.dir, "office.json"), trust: () => ({ claude: new Set(["*"]), codex: new Set(["*"]) }), source: () => ({ agents: [], workspaces: [] }), run: () => ({ result: {} }), skills: () => [] });
  t.after(() => second.close());
  const base = `http://127.0.0.1:${second.address().port}`;
  const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
  const b = (method, path, body) => fetch(base + path, { method, headers: { "X-Office-Token": token, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());

  await a.api("POST", "/api/repos", { path: a.repo, name: "由甲加入" });
  assert.deepEqual((await b("GET", "/api/state")).rooms.map((r) => r.name), ["由甲加入"]);
  await b("POST", "/api/tasks", { tasks: [{ what: "由乙開的任務", repos: ["r1"], role: "dev" }] });
  await a.api("POST", "/api/repos/r1", { tags: ["甲改的"] });
  const seenByB = await b("GET", "/api/state");
  assert.deepEqual([seenByB.rooms[0].tags, seenByB.queue.map((q) => q.title)], [["甲改的"], ["由乙開的任務"]]);
});

test("an existing session gets its own label back once its task is accepted", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "改一個錯字", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  await o.api("POST", "/api/tasks/t1/accept");
  assert.deepEqual(o.calls.at(-1), ["pane", "rename", "w1:p4", "--clear"]);
});

test("a label that cannot be set does not fail the dispatch", async (t) => {
  const o = await office(t, { failOn: ["pane", "rename"] });
  await o.api("POST", "/api/repos", { path: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  assert.deepEqual([r.body.errors, r.body.view.queue.length], [[], 0]);
});

test("a task whose agent never appears, or disappears, is marked lost and can be sent again", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  // Nothing ever shows up in the pane the office opened (the tool exited at once, e.g. not logged in).
  const s = (await o.api("GET", "/api/state")).body;
  assert.deepEqual(s.needsYou.map((n) => [n.kind, n.task]), [["lost", "t1"]]);
  assert.match(s.needsYou[0].title, /x/);
  const again = await o.api("POST", "/api/tasks/t1/resend");
  assert.equal(again.status, 200);
  assert.equal(o.calls.filter((c) => c[1] === "start").length, 2);
});

test("the page gets the plan limits the sessions left on disk and each session's context in use", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "office-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = [{ agent: "claude", agent_status: "working", pane_id: "w1:p1", workspace_id: "w1", cwd: dir, agent_session: { value: "s1" } }];
  const plan = () => [{ tool: "codex", group: "Codex", window: "每週", remaining: 72, resetsAt: 1, savedAt: 5 }];
  const server = await startOffice({ port: 0, dataFile: join(dir, "office.json"), trust: () => ({ claude: new Set(["*"]), codex: new Set(["*"]) }), source: () => ({ agents: live, workspaces: [] }), run: () => ({ result: {} }), read: () => "", settleMs: 0, skills: () => [], plan, grok: async () => [], agy: async () => [], context: (a) => (a.agent_session?.value === "s1" ? { tokens: 51005, model: "claude-haiku-5-5" } : null) });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
  const s = await (await fetch(`${base}/api/state`, { headers: { "X-Office-Token": token } })).json();
  assert.deepEqual(s.usage.quota.map((q) => [q.tool, q.window, q.remaining]), [["codex", "每週", 72]]);
  assert.deepEqual(s.outside[0].agents[0].context, { tokens: 51005, model: "claude-haiku-5-5" });
});

test("a session whose task is finished and only waits for acceptance is free to take the next small task", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "第一件", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  o.live[0].agent_status = "done"; // finished; not yet accepted
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "第二件", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  assert.deepEqual(r.body.notes, []);
  assert.equal(o.calls.filter((c) => c[1] === "create").length, 0); // no new pane
  assert.deepEqual(o.calls.filter((c) => c[1] === "prompt").map((c) => c[2]), ["w1:p4", "w1:p4"]);
});

test("a session still working on its task is not given another", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "第一件", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  o.live[0].agent_status = "working";
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "第二件", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  assert.match(r.body.notes[0], /沒有閒置的 session/);
});

test("a task whose pane is closed after its agent was seen is simply closed, not something for the user to handle", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "研究", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  o.live[0].agent_status = "working";
  await o.api("GET", "/api/state"); // seen working
  o.live.length = 0; // the user (or anyone) closed the pane
  const s = (await o.api("GET", "/api/state")).body;
  assert.deepEqual(s.needsYou, []);
  assert.equal(s.work.find((w) => w.id === "t1")?.status ?? "closed", "closed");
});

test("a lost task can be dismissed from the list", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  assert.equal((await o.api("GET", "/api/state")).body.needsYou.length, 1);
  const r = await o.api("POST", "/api/tasks/t1/dismiss");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.needsYou, []);
});

test("pictures from the user's own asset folder are served read-only, only PNGs inside it, and the page is told they exist", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "office-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "pack", "sub"), { recursive: true });
  writeFileSync(join(dir, "pack", "sub", "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(dir, "pack", "secret.txt"), "no");
  writeFileSync(join(dir, "outside.png"), "no");
  const server = await startOffice({ port: 0, dataFile: join(dir, "office.json"), plan: () => [], grok: async () => [], agy: async () => [], assets: () => ({ limezu: join(dir, "pack") }), trust: () => ({}), source: () => ({ agents: [], workspaces: [] }), run: () => ({ result: {} }), read: () => "", settleMs: 0, skills: () => [], quota: async () => [], context: () => null });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const ok = await fetch(`${base}/assets/limezu/sub/a.png`);
  assert.deepEqual([ok.status, ok.headers.get("content-type")], [200, "image/png"]);
  assert.equal((await fetch(`${base}/assets/limezu/secret.txt`)).status, 404);
  assert.equal((await fetch(`${base}/assets/limezu/..%2Foutside.png`)).status, 404);
  assert.equal((await fetch(`${base}/assets/limezu/../outside.png`)).status, 404);
  assert.equal((await fetch(`${base}/assets/other/a.png`)).status, 404);
  const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
  const s = await (await fetch(`${base}/api/state`, { headers: { "X-Office-Token": token } })).json();
  assert.deepEqual(s.assets, { limezu: true });
});

test("Grok and Antigravity are asked only while a session of theirs runs: when one shows up and when one finishes a turn, at most every 5 minutes, keeping no sign-in data", async (t) => {
  const asked = { grok: 0, agy: 0 };
  const grok = async () => { asked.grok++; return [{ tool: "grok", group: "Grok SuperGrok", window: "每週", remaining: 91, resetsAt: 2, email: "never kept" }]; };
  const agy = async () => { asked.agy++; return []; };
  const dir = mkdtempSync(join(tmpdir(), "office-ask-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = [];
  const server = await startOffice({ port: 0, dataFile: join(dir, "office.json"), plan: () => [], grok, agy, context: () => null, trust: () => ({}), source: () => ({ agents: live, workspaces: [] }), run: () => ({ result: {} }), read: () => "", settleMs: 0, skills: () => [] });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
  const look = async () => { const s = await (await fetch(`${base}/api/state`, { headers: { "X-Office-Token": token } })).json(); await new Promise((r) => setTimeout(r, 20)); return s; };
  await look(); await look();
  assert.deepEqual(asked, { grok: 0, agy: 0 }); // no session of theirs: nothing is asked
  live.push({ agent: "grok", agent_status: "idle", pane_id: "w1:p1", workspace_id: "w1", cwd: dir });
  await look(); await look();
  assert.deepEqual(asked, { grok: 1, agy: 0 }); // the Grok session showed up
  live[0].agent_status = "working"; await look();
  live[0].agent_status = "idle"; await look();
  assert.equal(asked.grok, 1); // finished a turn, but within 5 minutes of the last ask
  const s = await look();
  assert.deepEqual(s.usage.quota, [{ tool: "grok", group: "Grok SuperGrok", window: "每週", remaining: 91, resetsAt: 2, savedAt: s.usage.quota[0].savedAt }]);
  assert.equal((await (await fetch(`${base}/api/usage/refresh`, { method: "POST", headers: { "X-Office-Token": token } })).json()).error, "not found");
});

test("a task for a tool with 5% or less of its quota left is held for the user, who can send it anyway", async (t) => {
  const o = await office(t, { plan: () => [{ tool: "codex", group: "Codex", window: "每週", remaining: 4, resetsAt: null, savedAt: 1 }, { tool: "claude", group: "Claude", window: "5 小時", remaining: 60, resetsAt: null, savedAt: 1 }] });
  await o.api("POST", "/api/repos", { path: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "codex", immediate: true }] });
  assert.match(r.body.errors[0], /Codex[\s\S]*4%/);
  assert.equal(o.calls.filter((c) => c[1] === "prompt").length, 0);
  let s = (await o.api("GET", "/api/state")).body;
  const held = s.needsYou.find((n) => n.kind === "quota");
  assert.deepEqual([held.task, held.remaining], ["t1", 4]);
  const go = await o.api("POST", "/api/tasks/t1/send-anyway", { at: held.at });
  assert.equal(go.status, 200);
  assert.equal(o.calls.filter((c) => c[1] === "prompt").length, 1);
  assert.equal(go.body.view.needsYou.filter((n) => n.kind === "quota").length, 0);
  // A tool with enough left goes out as usual.
  const ok = await o.api("POST", "/api/tasks", { tasks: [{ what: "y", repos: ["r1"], role: "dev", tool: "claude", immediate: true }] });
  assert.deepEqual(ok.body.errors, []);
});

test("a task is not sent to a tool that is not installed or not signed in; the reason says what to do", async (t) => {
  const o = await office(t, { ready: (tool) => (tool === "codex" ? "Codex 未登入：在終端機執行 codex login" : null) });
  await o.api("POST", "/api/repos", { path: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "codex", immediate: true }] });
  assert.match(r.body.errors[0], /Codex 未登入/);
  assert.equal(o.calls.length, 0);
  assert.equal((await o.api("POST", "/api/tasks", { tasks: [{ what: "y", repos: ["r1"], role: "dev", tool: "claude", immediate: true }] })).body.errors.length, 0);
});

test("each task records what it used: the session's tokens when it finished less those when it went out", async (t) => {
  const now = { "w1:p4": { input: 100, cached: 1000, output: 10 } };
  const o = await office(t, { totals: (a) => now[a.pane_id] ?? null });
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "codex", reuse: true, immediate: true }] });
  o.live[0].agent_status = "working";
  await o.api("GET", "/api/state");
  now["w1:p4"] = { input: 150, cached: 1500, output: 30 };
  o.live[0].agent_status = "done";
  await o.api("GET", "/api/state");
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.deepEqual(data.tasks[0].used, { input: 50, cached: 500, output: 20 });
});

test("a headless role's task runs without a pane: the tool's own program in the repo, its prompt on stdin, its output followed until it is done, then accepted as usual", async (t) => {
  const launched = [];
  let running = true;
  const o = await office(t, { launch: (program, args, opts) => { launched.push({ program, args, opts }); return { pid: 4242 }; }, alive: () => running });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", access: "edit", tool: "codex" });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "修好登入", repos: ["r1"], role: "dev", immediate: true }] });
  assert.deepEqual(r.body.errors, []);
  assert.equal(o.calls.length, 0); // no Herdr pane
  assert.equal(launched.length, 1);
  assert.equal(launched[0].program, "codex");
  assert.deepEqual(launched[0].args.slice(0, 3), ["exec", "--json", "--skip-git-repo-check"]);
  assert.ok(launched[0].args.includes("workspace-write"));
  assert.equal(launched[0].args.at(-1), "-");
  assert.match(readFileSync(launched[0].opts.input, "utf8"), /^修好登入/);
  assert.equal(launched[0].opts.cwd.replaceAll("\\", "/"), o.repo.replaceAll("\\", "/"));
  const log = launched[0].opts.log;
  writeFileSync(log, JSON.stringify({ type: "thread.started", thread_id: "t9" }) + "\n");
  let s = (await o.api("GET", "/api/state")).body;
  // Not in the room with the Herdr sessions: in the background runs, with its repo and access.
  assert.equal(s.rooms[0].agents.length, 0);
  const desk = s.background.find((a) => a.task === "t1");
  assert.deepEqual([desk.status, desk.headless, desk.run, desk.repo, desk.access], ["working", true, "t1-1", "game", "edit"]);
  // Still working: it cannot be accepted yet.
  assert.match((await o.api("POST", "/api/tasks/t1/accept", { run: "t1-1" })).body.error, /執行中/);
  writeFileSync(log, [JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "改好了" } }), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 9 } })].join("\n") + "\n", { flag: "a" });
  running = false;
  s = (await o.api("GET", "/api/state")).body;
  // Marked headless, so the page lists it under headless mode only.
  assert.deepEqual(s.needsYou.map((n) => [n.kind, n.task, n.run, n.headless]), [["accept", "t1", "t1-1", true]]);
  const result = (await o.api("GET", "/api/tasks/t1/result")).body;
  assert.deepEqual([result.result, result.run, result.status], ["改好了", "t1-1", "done"]);
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.deepEqual(data.tasks[0].used, { input: 40, cached: 60, output: 9 });
  assert.equal(data.tasks[0].headless.state.session, "t9"); // read in an earlier poll, kept
  assert.match((await o.api("POST", "/api/tasks/t1/accept", { run: "t1-0" })).body.error, /較早/);
  assert.equal((await o.api("POST", "/api/tasks/t1/accept", { run: "t1-1" })).status, 200);
});

test("a headless run that ends without a result is failed and can be sent again; a running one can be stopped, but only the run the page showed", async (t) => {
  const running = new Set([4243]);
  let pid = 4243;
  const o = await office(t, { launch: () => ({ pid: pid++ }), alive: (x) => running.has(x), stop: (x) => running.delete(x) });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "claude" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  running.delete(4243); // the program ended, its output has no result
  let s = (await o.api("GET", "/api/state")).body;
  assert.deepEqual(s.needsYou.map((n) => n.kind), ["failed"]);
  assert.match((await o.api("POST", "/api/tasks/t1/accept", { run: "t1-1" })).body.error, /失敗/);
  running.add(4244); // the run sent again is going
  assert.equal((await o.api("POST", "/api/tasks/t1/resend", { run: "t1-1" })).status, 200);
  // A page still showing the first run cannot stop the second.
  assert.match((await o.api("POST", "/api/tasks/t1/stop", { run: "t1-1" })).body.error, /較早/);
  assert.deepEqual(o.stopped, []);
  const stop = await o.api("POST", "/api/tasks/t1/stop", { run: "t1-2" });
  assert.equal(stop.status, 200);
  assert.deepEqual(o.stopped, [4244]);
  s = (await o.api("GET", "/api/state")).body;
  assert.match(s.needsYou.find((n) => n.task === "t1").reason, /你停止了/);
});

test("a headless run is stopped only when the system has ended it, and not once it has finished", async (t) => {
  const o = await office(t, { launch: () => ({ pid: 5000 }), alive: () => true, stop: () => false });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  const refused = await o.api("POST", "/api/tasks/t1/stop", { run: "t1-1" });
  assert.match(refused.body.error, /停不了/);
  let data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.equal(data.tasks[0].headless.state.status, "working");
  // The run has just finished: stopping it keeps its result instead of marking it failed.
  writeFileSync(data.tasks[0].headless.log, JSON.stringify({ type: "turn.completed", usage: {} }) + "\n");
  assert.match((await o.api("POST", "/api/tasks/t1/stop", { run: "t1-1" })).body.error, /完成/);
  data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.equal(data.tasks[0].headless.state.status, "done");
});

test("after a restart, a run whose pid now belongs to another program is failed and that program is never stopped", async (t) => {
  let who = "start-1";
  const o = await office(t, { launch: () => ({ pid: 6000 }), alive: () => true, identify: () => who });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  const again = await o.restart();
  who = "start-2"; // the run ended while the office was down; pid 6000 is someone else's now
  const s = (await again.api("GET", "/api/state")).body;
  assert.match(s.needsYou.find((n) => n.task === "t1").reason, /編號已被其他程式使用/);
  assert.equal((await again.api("POST", "/api/tasks/t1/stop", { run: "t1-1" })).status, 400);
  assert.deepEqual(o.stopped, []);
});

test("runs are claimed per data file: a fresh claim by another office stops a second start, a stale one is taken back; a run being started is left to its office for a while", async (t) => {
  const launched = [];
  const o = await office(t, { launch: (p, a, opts) => { launched.push(opts); return { pid: 7000 }; } });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev" }] });
  const runs = join(o.dir, "runs", "office.json");
  mkdirSync(runs, { recursive: true });
  writeFileSync(join(runs, "t1-1.claim"), JSON.stringify({ office: 1, at: Date.now() }));
  let r = await o.api("POST", "/api/dispatch", { ids: ["t1"] });
  assert.match(r.body.errors[0], /另一個辦公室/);
  assert.equal(launched.length, 0);
  // Left by an office that stopped right after claiming: passed by, and the run starts on the next id.
  writeFileSync(join(runs, "t1-1.claim"), JSON.stringify({ office: 1, at: Date.now() - 10 * 60_000 }));
  r = await o.api("POST", "/api/dispatch", { ids: ["t1"] });
  assert.deepEqual(r.body.errors, []);
  assert.equal(launched.length, 1);
  assert.ok(launched[0].log.replaceAll("\\", "/").includes("/runs/office.json/t1-2"));
  // Another office is starting run 2 right now: left alone. Still starting long after: failed.
  const file = join(o.dir, "office.json");
  const seed = (launchingAt, launchedBy) => {
    // Its office stopped before it could write down a process.
    rmSync(join(runs, "t1-2.pid"), { force: true });
    const data = JSON.parse(readFileSync(file, "utf8"));
    data.tasks[0] = { ...data.tasks[0], status: "dispatched", runs: 2, headless: { run: "t1-2", pid: null, started: null, launching: true, launchingAt, launchedBy, log: join(runs, "t1-2.ndjson"), offset: 0, access: "read", state: { status: "working", reply: "", session: "", error: "" } } };
    writeFileSync(file, JSON.stringify(data));
  };
  seed(Date.now());
  let s = (await o.api("GET", "/api/state")).body;
  assert.equal(s.needsYou.filter((n) => n.task === "t1").length, 0);
  // Long after, but the office starting it is still running (here: the test's parent process): still left alone.
  seed(Date.now() - 10 * 60_000, process.ppid);
  s = (await o.api("GET", "/api/state")).body;
  assert.equal(s.needsYou.filter((n) => n.task === "t1").length, 0);
  seed(Date.now() - 10 * 60_000);
  s = (await o.api("GET", "/api/state")).body;
  assert.match(s.needsYou.find((n) => n.task === "t1").reason, /啟動程序時中斷/);
});

test("a run whose process cannot be identified is followed as still going, and is neither stopped nor sent again beside it", async (t) => {
  let who = "start-1";
  const o = await office(t, { launch: () => ({ pid: 6100 }), alive: () => true, identify: () => who });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  const again = await o.restart();
  who = null; // the system cannot say which process pid 6100 is
  let s = (await again.api("GET", "/api/state")).body;
  assert.equal(s.background.find((a) => a.task === "t1").status, "working");
  assert.match((await again.api("POST", "/api/tasks/t1/stop", { run: "t1-1" })).body.error, /無法確認/);
  assert.deepEqual(o.stopped, []);
  // Its output still arrives and is read.
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  writeFileSync(data.tasks[0].headless.log, JSON.stringify({ type: "turn.completed", usage: {} }) + "\n");
  s = (await again.api("GET", "/api/state")).body;
  assert.equal(s.needsYou.find((n) => n.task === "t1").kind, "accept");
});

test("a stop the system cannot confirm leaves the run going; a failed run whose process is gone can be let go", async (t) => {
  let who = "start-1";
  const live = new Set([6200]);
  const o = await office(t, { launch: () => ({ pid: 6200 }), alive: (p) => live.has(p), identify: () => who, stop: () => { who = null; return false; } });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  assert.match((await o.api("POST", "/api/tasks/t1/stop", { run: "t1-1" })).body.error, /停不了/);
  assert.match((await o.api("POST", "/api/tasks/t1/resend", { run: "t1-1" })).body.error, /不需要|仍在跑/);
  live.delete(6200);
  let s = (await o.api("GET", "/api/state")).body;
  assert.equal(s.needsYou.find((n) => n.task === "t1").kind, "failed");
  assert.equal((await o.api("POST", "/api/tasks/t1/dismiss", { run: "t1-1" })).status, 200);
  s = (await o.api("GET", "/api/state")).body;
  assert.equal(s.needsYou.filter((n) => n.task === "t1").length, 0);
  assert.equal((await o.api("DELETE", "/api/repos/r1")).status, 200);
});

test("a task from before runs had ids can still be accepted from the page", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev" }] });
  const file = join(o.dir, "office.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.tasks[0] = { ...data.tasks[0], status: "dispatched", headless: { pid: 1, log: join(o.dir, "old.ndjson"), access: "read", state: { status: "done", reply: "好了", session: "", error: "" } } };
  writeFileSync(file, JSON.stringify(data));
  const again = await o.restart();
  const result = (await again.api("GET", "/api/tasks/t1/result")).body;
  assert.equal(result.run, "t1-1");
  assert.equal((await again.api("POST", "/api/tasks/t1/accept", { run: result.run })).status, 200);
});

test("a headless start that fails leaves a scheduled task scheduled, with the user's release still given", async (t) => {
  const o = await office(t, { launch: () => { throw new Error("codex 在 PATH 上只有 codex.cmd"); } });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "a", repos: ["r1"], role: "dev", tool: "claude" }, { what: "b", repos: ["r1"], role: "dev" }] });
  const file = join(o.dir, "office.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.tasks[1] = { ...data.tasks[1], status: "scheduled", start: { type: "after", task: "t1" }, sendAnyway: true };
  data.tasks[0] = { ...data.tasks[0], status: "accepted" };
  writeFileSync(file, JSON.stringify(data));
  const s = (await o.api("GET", "/api/state")).body;
  assert.match(s.errors.join(), /codex\.cmd/);
  const t2 = JSON.parse(readFileSync(file, "utf8")).tasks[1];
  assert.deepEqual([t2.status, t2.sendAnyway, t2.headless ?? null], ["scheduled", true, null]);
});

test("a session handed to a second task before the office looked again: the first task's use is settled at the hand-over", async (t) => {
  const now = { "w1:p4": { input: 100, cached: 0, output: 0 } };
  const o = await office(t, { totals: (a) => now[a.pane_id] ?? null });
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "A", repos: ["r1"], role: "dev", tool: "codex", reuse: true, immediate: true }] });
  now["w1:p4"] = { input: 150, cached: 0, output: 0 };
  await o.api("POST", "/api/tasks", { tasks: [{ what: "B", repos: ["r1"], role: "dev", tool: "codex", reuse: true, immediate: true }] });
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.deepEqual([data.tasks[0].used?.input, data.tasks[0].usedFrozen], [50, true]);
});

test("a release given for one hold does not release a later one", async (t) => {
  const o = await office(t, { plan: () => [{ tool: "codex", group: "Codex", window: "每週", remaining: 4, resetsAt: null, savedAt: 1 }] });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "codex", immediate: true }] });
  const held = (await o.api("GET", "/api/state")).body.needsYou.find((n) => n.kind === "quota");
  assert.match((await o.api("POST", "/api/tasks/t1/send-anyway", { at: held.at - 1 })).body.error, /更新/);
  assert.equal((await o.api("POST", "/api/tasks/t1/send-anyway", { at: held.at })).status, 200);
});

test("a headless task is not started in a folder the tool has not trusted, even when the form asked to reuse a session", async (t) => {
  const launched = [];
  const o = await office(t, { launch: () => { launched.push(1); return { pid: 1 }; }, trust: () => ({ claude: new Set(), codex: new Set() }) });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "claude" });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", reuse: true, immediate: true }] });
  assert.match(r.body.errors[0], /還沒有信任/);
  assert.equal(launched.length, 0);
});

test("a failed headless task sent again to a pane carries nothing of the run before", async (t) => {
  const o = await office(t, { launch: () => ({ pid: 8000 }), alive: () => false });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "claude" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  await o.api("GET", "/api/state"); // failed: no result
  // Sent again as a Herdr pane, chosen on the task (the role still says headless).
  assert.equal((await o.api("POST", "/api/tasks/t1/resend", { run: "t1-1", as: "pane" })).status, 200);
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  // It went to a new pane (no agent shows up in this test, so it reads as lost rather than dispatched).
  assert.deepEqual([data.tasks[0].headless, data.tasks[0].used], [null, null]);
  assert.ok(data.tasks[0].pane && o.calls.some((c) => c[1] === "prompt"));
  const s = (await o.api("GET", "/api/state")).body;
  assert.equal(s.needsYou.filter((n) => n.kind === "failed").length, 0);
});

test("a scheduled task held for its tool's quota is shown with its button and not tried again until the user says so", async (t) => {
  const o = await office(t, { plan: () => [{ tool: "codex", group: "Codex", window: "每週", remaining: 3, resetsAt: null, savedAt: 1 }] });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "a", repos: ["r1"], role: "dev", tool: "claude", immediate: true }, { what: "b", repos: ["r1"], role: "dev", tool: "codex" }] });
  await o.api("POST", "/api/tasks/t2", { start: { type: "after", task: "t1" } });
  await o.api("POST", "/api/dispatch", { ids: ["t2"] });
  await o.api("POST", "/api/tasks/t1/accept");
  let s = (await o.api("GET", "/api/state")).body;
  const held = s.needsYou.find((n) => n.kind === "quota");
  assert.equal(held?.task, "t2");
  const at = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8")).tasks[1].quotaHeld.at;
  await new Promise((r) => setTimeout(r, 5));
  await o.api("GET", "/api/state");
  assert.equal(JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8")).tasks[1].quotaHeld.at, at); // not retried
  await o.api("POST", "/api/tasks/t2/send-anyway", { at: held.at });
  s = (await o.api("GET", "/api/state")).body;
  const t2 = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8")).tasks[1];
  assert.ok(t2.pane && !t2.sendAnyway && !t2.quotaHeld); // went out; the release is used up
});

test("a quota window whose reset time has passed does not hold a task", async (t) => {
  const o = await office(t, { plan: () => [{ tool: "codex", group: "Codex", window: "5 小時", remaining: 0, resetsAt: Date.now() - 1000, savedAt: 1 }] });
  await o.api("POST", "/api/repos", { path: o.repo });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "codex", immediate: true }] });
  assert.deepEqual(r.body.errors, []);
});

test("a session reused by a second task: the first keeps what it used, the second gets only what came after", async (t) => {
  const now = { "w1:p4": { input: 100, cached: 0, output: 0 } };
  const o = await office(t, { totals: (a) => now[a.pane_id] ?? null });
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "A", repos: ["r1"], role: "dev", tool: "codex", reuse: true, immediate: true }] });
  now["w1:p4"] = { input: 150, cached: 0, output: 0 };
  o.live[0].agent_status = "done";
  await o.api("GET", "/api/state");
  await o.api("POST", "/api/tasks", { tasks: [{ what: "B", repos: ["r1"], role: "dev", tool: "codex", reuse: true, immediate: true }] });
  now["w1:p4"] = { input: 180, cached: 0, output: 0 };
  await o.api("GET", "/api/state");
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.deepEqual([data.tasks[0].used.input, data.tasks[1].used.input], [50, 30]);
});

test("a reused session whose record cannot be read leaves the task's use unknown, not counted from zero", async (t) => {
  let readable = false;
  const o = await office(t, { totals: () => (readable ? { input: 1010, cached: 0, output: 0 } : null) });
  await o.api("POST", "/api/repos", { path: o.repo });
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w1:p4", workspace_id: "w1", cwd: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "A", repos: ["r1"], role: "dev", tool: "codex", reuse: true, immediate: true }] });
  readable = true;
  o.live[0].agent_status = "done";
  await o.api("GET", "/api/state");
  assert.equal(JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8")).tasks[0].used, null);
});

test("a repo with work still out cannot be removed", async (t) => {
  const o = await office(t, { launch: () => ({ pid: 9000 }) });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  assert.match((await o.api("DELETE", "/api/repos/r1")).body.error, /t1/);
});

test("a reply longer than one read is read whole, not lost in pieces", async (t) => {
  const launched = [];
  let running = true;
  const o = await office(t, { launch: (p, a, opts) => { launched.push(opts); return { pid: 6300 }; }, alive: () => running });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", immediate: true }] });
  const long = "長".repeat(2_000_000); // about 6 MB in one line
  writeFileSync(launched[0].log, [JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: long } }), JSON.stringify({ type: "turn.completed", usage: {} })].join("\n") + "\n");
  running = false;
  await o.api("GET", "/api/state");
  const result = (await o.api("GET", "/api/tasks/t1/result")).body;
  assert.deepEqual([result.status, result.result.length], ["done", long.length]);
});

test("a hold seen again on the next look keeps its time, so the release the page shows still fits", async (t) => {
  const o = await office(t, { plan: () => [{ tool: "codex", group: "Codex", window: "每週", remaining: 4, resetsAt: null, savedAt: 1 }] });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "codex", immediate: true }] });
  const held = (await o.api("GET", "/api/state")).body.needsYou.find((n) => n.kind === "quota");
  await new Promise((r) => setTimeout(r, 5));
  await o.api("POST", "/api/dispatch", { ids: ["t1"] }); // tried again, same tool, same reading
  assert.equal((await o.api("POST", "/api/tasks/t1/send-anyway", { at: held.at })).status, 200);
});

test("a stale claim is never taken over: the run takes the next id, and a fresh claim there stops a second office", async (t) => {
  const launched = [];
  const o = await office(t, { launch: (p, a, opts) => { launched.push(opts); return { pid: 6400 }; } });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev" }, { what: "y", repos: ["r1"], role: "dev" }] });
  const runs = join(o.dir, "runs", "office.json");
  mkdirSync(runs, { recursive: true });
  const stale = JSON.stringify({ office: 1, at: 0 });
  writeFileSync(join(runs, "t1-1.claim"), stale);
  assert.deepEqual((await o.api("POST", "/api/dispatch", { ids: ["t1"] })).body.errors, []);
  assert.ok(launched[0].log.replaceAll("\\", "/").endsWith("/t1-2.ndjson"));
  assert.equal(readFileSync(join(runs, "t1-1.claim"), "utf8"), stale); // left as it was
  // Another office passed the same stale claim a moment earlier and holds the next id: this one stops.
  writeFileSync(join(runs, "t2-1.claim"), stale);
  writeFileSync(join(runs, "t2-2.claim"), JSON.stringify({ office: 2, at: Date.now() }));
  assert.match((await o.api("POST", "/api/dispatch", { ids: ["t2"] })).body.errors[0], /另一個辦公室/);
  // An old claim whose office is still running (here: the test's parent process) is a slow office, not a stale one.
  writeFileSync(join(runs, "t2-2.claim"), JSON.stringify({ office: process.ppid, at: 0 }));
  assert.match((await o.api("POST", "/api/dispatch", { ids: ["t2"] })).body.errors[0], /另一個辦公室/);
  assert.equal(launched.length, 1);
  // Once that office is gone, the old claim is passed by.
  writeFileSync(join(runs, "t2-2.claim"), stale);
  assert.deepEqual((await o.api("POST", "/api/dispatch", { ids: ["t2"] })).body.errors, []);
  assert.ok(launched[1].log.replaceAll("\\", "/").endsWith("/t2-3.ndjson"));
});

test("a dispatch whose task another office sent (and saw accepted) meanwhile goes no further", async (t) => {
  const launched = [];
  let meanwhile = null;
  const o = await office(t, { launch: (p, a, opts) => { launched.push(opts); return { pid: 6500 }; }, ready: () => { meanwhile?.(); return null; } });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev" }] });
  const file = join(o.dir, "office.json");
  // While this office checks the tool, another one sends t1 on run 2 and the user accepts it.
  meanwhile = () => {
    meanwhile = null;
    const data = JSON.parse(readFileSync(file, "utf8"));
    data.tasks[0] = { ...data.tasks[0], status: "accepted", runs: 2 };
    writeFileSync(file, JSON.stringify(data));
  };
  const r = await o.api("POST", "/api/dispatch", { ids: ["t1"] });
  assert.match(r.body.errors[0], /另一個辦公室派出/);
  assert.equal(launched.length, 0);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).tasks[0].status, "accepted");
});

test("an office whose picture is stale cannot write it over another office's work", async (t) => {
  let meanwhile = null;
  const trusted = { claude: new Set(["*"]), codex: new Set(["*"]) };
  const o = await office(t, { plan: () => [{ tool: "codex", group: "Codex", window: "每週", remaining: 3, resetsAt: null, savedAt: 1 }], trust: () => { meanwhile?.(); return trusted; } });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "codex" }] });
  const file = join(o.dir, "office.json");
  // Just after this office has read the file, another office sends t1 out; this office then goes to save a hold.
  meanwhile = () => {
    meanwhile = null;
    const data = JSON.parse(readFileSync(file, "utf8"));
    data.tasks[0] = { ...data.tasks[0], status: "dispatched", runs: 1, pane: "w8:p1" };
    data.rev = (data.rev ?? 0) + 1; // what every save by an office does
    writeFileSync(file, JSON.stringify(data));
  };
  const r = await o.api("POST", "/api/dispatch", { ids: ["t1"] });
  assert.match(r.body.errors?.join() ?? r.body.error, /另一個辦公室剛更改了資料/);
  const t1 = JSON.parse(readFileSync(file, "utf8")).tasks[0];
  assert.deepEqual([t1.status, t1.runs, t1.quotaHeld ?? null], ["dispatched", 1, null]);
});

test("a save claims its revision first: one claimed by a running office stops it, one left by a stopped office is passed by", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  const file = join(o.dir, "office.json");
  const revs = join(o.dir, "revs", "office.json");
  const rev = () => JSON.parse(readFileSync(file, "utf8")).rev;
  const before = rev();
  // Another office (still running: here, the test's parent process) has claimed the next revision.
  writeFileSync(join(revs, String(before + 1)), JSON.stringify({ pid: process.ppid, started: "start-1" }));
  const r = await o.api("POST", "/api/repos/r1", { name: "改名" });
  assert.match(r.body.error, /另一個辦公室剛更改了資料/);
  assert.equal(rev(), before);
  // That office has stopped without writing: its claim is passed by and the save takes the next revision.
  writeFileSync(join(revs, String(before + 1)), JSON.stringify({ pid: 999999, started: "start-1" }));
  assert.equal((await o.api("POST", "/api/repos/r1", { name: "改名" })).status, 200);
  assert.deepEqual([rev(), JSON.parse(readFileSync(file, "utf8")).repos[0].name], [before + 2, "改名"]);
});

test("a revision claimed by a process this office may not look at counts as held, not abandoned", async (t) => {
  const o = await office(t);
  await o.api("POST", "/api/repos", { path: o.repo });
  const file = join(o.dir, "office.json");
  const before = JSON.parse(readFileSync(file, "utf8")).rev;
  // The system's own process: asking about it is refused (EPERM), which must not read as "gone".
  const guarded = process.platform === "win32" ? 4 : 1;
  writeFileSync(join(o.dir, "revs", "office.json", String(before + 1)), JSON.stringify({ pid: guarded, started: null }));
  assert.match((await o.api("POST", "/api/repos/r1", { name: "改名" })).body.error, /另一個辦公室剛更改了資料/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).rev, before);
});

test("a Linux process's start time is read from /proc as clock ticks since boot, the same in every time zone", async () => {
  const { statStart } = await import("../bin/office.mjs");
  const fields = Array.from({ length: 50 }, (_, i) => String(i + 3)); // field 3 onwards
  fields[19] = "987654"; // field 22
  assert.equal(statStart(`4242 (node (worker) x) ${fields.join(" ")}`), "987654");
  assert.equal(statStart(""), null);
});

test("a young revision claim on a running pid is held even when that pid's start time reads differently", async (t) => {
  const o = await office(t, { identify: () => "read-another-way" });
  await o.api("POST", "/api/repos", { path: o.repo });
  const file = join(o.dir, "office.json");
  const before = JSON.parse(readFileSync(file, "utf8")).rev;
  const claim = join(o.dir, "revs", "office.json", String(before + 1));
  writeFileSync(claim, JSON.stringify({ pid: process.ppid, started: "as-its-office-read-it", at: Date.now() }));
  assert.match((await o.api("POST", "/api/repos/r1", { name: "改名" })).body.error, /另一個辦公室剛更改了資料/);
  // Long after, a running pid with another start time is another program: the claim is passed by.
  writeFileSync(claim, JSON.stringify({ pid: process.ppid, started: "as-its-office-read-it", at: Date.now() - 60 * 60_000 }));
  assert.equal((await o.api("POST", "/api/repos/r1", { name: "改名" })).status, 200);
});

test("a revision claim written without its time, by an earlier version, is as old as its file", async (t) => {
  const o = await office(t, { identify: () => "read-another-way" });
  await o.api("POST", "/api/repos", { path: o.repo });
  const file = join(o.dir, "office.json");
  const before = JSON.parse(readFileSync(file, "utf8")).rev;
  writeFileSync(join(o.dir, "revs", "office.json", String(before + 1)), JSON.stringify({ pid: process.ppid, started: "Sat Dec  5 11:00:00 2026" }));
  assert.match((await o.api("POST", "/api/repos/r1", { name: "改名" })).body.error, /另一個辦公室剛更改了資料/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).rev, before);
});

test("a started program's process is written to the run's own file, so it is not lost when another office keeps the data file busy", async (t) => {
  const launched = [];
  let busy = null;
  const o = await office(t, { launch: (p, a, opts) => { launched.push(opts); busy?.(); return { pid: 6600 }; }, alive: () => true });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev" }, { what: "y", repos: ["r1"], role: "dev" }] });
  const file = join(o.dir, "office.json"), revs = join(o.dir, "revs", "office.json"), runs = join(o.dir, "runs", "office.json");
  const rev = () => JSON.parse(readFileSync(file, "utf8")).rev ?? 0;
  // Another office (still running) holds the next revisions: every save from here on is refused.
  const hold = () => { mkdirSync(revs, { recursive: true }); for (let n = rev() + 1; n <= rev() + 80; n++) writeFileSync(join(revs, String(n)), JSON.stringify({ pid: process.ppid, started: "start-1", at: Date.now() })); };
  const release = () => { for (let n = rev() + 1; n <= rev() + 80; n++) rmSync(join(revs, String(n)), { force: true }); };
  // Before the program starts: nothing is launched and the claim is given back, so the task can go out at once.
  hold();
  let r = await o.api("POST", "/api/dispatch", { ids: ["t1"] });
  assert.match(r.body.errors[0], /另一個辦公室剛更改了資料/);
  assert.equal(launched.length, 0);
  assert.equal(existsSync(join(runs, "t1-1.claim")), false);
  release();
  // After it starts: the data file cannot take the process, its own file has it.
  busy = () => { busy = null; hold(); };
  r = await o.api("POST", "/api/dispatch", { ids: ["t1"] });
  assert.equal(r.status, 200);
  assert.match(r.body.errors[0], /另一個辦公室剛更改了資料/);
  assert.equal(launched.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(runs, "t1-1.pid"), "utf8")), { pid: 6600, started: "start-1" });
  let task = JSON.parse(readFileSync(file, "utf8")).tasks[0];
  assert.deepEqual([task.headless.run, task.headless.pid, task.headless.launching], ["t1-1", null, true]);
  // Once the file is free, an office following the runs takes the process from the run's file.
  release();
  const again = await o.restart();
  const s = (await again.api("GET", "/api/state")).body;
  task = JSON.parse(readFileSync(file, "utf8")).tasks[0];
  assert.deepEqual([task.headless.pid, task.headless.started, task.headless.launching], [6600, "start-1", false]);
  assert.equal(s.background.find((a) => a.task === "t1").status, "working");
  assert.equal(s.needsYou.filter((n) => n.task === "t1").length, 0);
});

test("a task runs as chosen on it, whatever its role's default: headless on a pane role, a pane on a headless role", async (t) => {
  const launched = [];
  const o = await office(t, { launch: (p, a, opts) => { launched.push(opts); return { pid: 6700 }; }, alive: () => true });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "pane", tool: "codex" });
  let r = await o.api("POST", "/api/tasks", { tasks: [{ what: "背景", repos: ["r1"], role: "dev", run: "headless", access: "read", immediate: true }] });
  assert.deepEqual(r.body.errors, []);
  assert.equal(launched.length, 1);
  assert.equal(o.calls.filter((c) => c[1] === "create" || c[1] === "split").length, 0);
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex" });
  r = await o.api("POST", "/api/tasks", { tasks: [{ what: "看得到", repos: ["r1"], role: "dev", run: "pane", immediate: true }] });
  assert.equal(launched.length, 1);
  assert.ok(o.calls.some((c) => c[0] === "agent" && c[1] === "start"));
  // Changed while it waits in the queue.
  await o.api("POST", "/api/tasks", { tasks: [{ what: "等候", repos: ["r1"], role: "dev", run: "pane" }] });
  assert.equal((await o.api("POST", "/api/tasks/t3", { run: "headless", access: "edit" })).status, 200);
  r = await o.api("POST", "/api/dispatch", { ids: ["t3"] });
  assert.deepEqual(r.body.errors, []);
  assert.equal(launched.length, 2);
  const data = JSON.parse(readFileSync(join(o.dir, "office.json"), "utf8"));
  assert.equal(data.tasks[2].headless.access, "edit");
});

test("a headless run shows its steps while it works, and once stopped can be taken over in a Herdr pane on its own session", async (t) => {
  let running = true;
  const launched = [];
  const o = await office(t, { launch: (p, a, opts) => { launched.push(opts); return { pid: 6800 }; }, alive: () => running });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "claude", model: "sonnet" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "修好", repos: ["r1"], role: "dev", immediate: true }] });
  const { log } = launched[0];
  const file = join(o.repo, "src", "a.js").replaceAll("\\", "/");
  const back = o.repo.replaceAll("/", "\\");
  writeFileSync(log, [{ type: "system", subtype: "init", session_id: "sess-1" }, { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: file } }, { type: "tool_use", name: "Glob", input: { path: back } }, { type: "tool_use", name: "Read", input: { file_path: `${back}\\b.js` } }] } }].map((x) => JSON.stringify(x)).join("\n") + "\n");
  let r = (await o.api("GET", "/api/tasks/t1/result")).body;
  // The repo's own path is left out of file names, with either slash; the repo folder itself reads ".".
  assert.deepEqual([r.status, r.steps.map((x) => x.text), r.canTakeOver], ["working", ["開始", "讀 src/a.js", "找檔案 .", "讀 b.js"], false]);
  assert.match((await o.api("POST", "/api/tasks/t1/takeover", { run: "t1-1" })).body.error, /執行中/);
  writeFileSync(log, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "好了", session_id: "sess-1" }) + "\n", { flag: "a" });
  running = false;
  r = (await o.api("GET", "/api/tasks/t1/result")).body;
  assert.deepEqual([r.status, r.session, r.canTakeOver, r.steps.at(-1).text], ["done", "sess-1", true, "完成"]);
  assert.match((await o.api("POST", "/api/tasks/t1/takeover", { run: "t1-0" })).body.error, /較早/);
  const took = await o.api("POST", "/api/tasks/t1/takeover", { run: "t1-1" });
  assert.equal(took.status, 200);
  const start = o.calls.find((c) => c[0] === "agent" && c[1] === "start");
  assert.deepEqual(start.slice(start.indexOf("--")), ["--", "--model", "sonnet", "--resume", "sess-1"]);
  assert.ok(o.calls.some((c) => c[0] === "pane" && c[1] === "rename" && c[3]?.startsWith("接手 t1")));
  assert.ok(!o.calls.some((c) => c[1] === "prompt")); // nothing sent: the user carries on
  // While that pane is open, the run is not taken over twice; the task can still be accepted.
  o.live.push({ pane_id: took.body.pane, agent: "claude", agent_status: "idle", cwd: o.repo, workspace_id: "w9" });
  r = (await o.api("GET", "/api/tasks/t1/result")).body;
  assert.deepEqual([r.takenOver, r.canTakeOver], [took.body.pane, false]);
  assert.match((await o.api("POST", "/api/tasks/t1/takeover", { run: "t1-1" })).body.error, /已經在/);
  assert.equal((await o.api("POST", "/api/tasks/t1/accept", { run: "t1-1" })).status, 200);
});

test("a Codex run is taken over with codex resume; a run that left no session cannot be", async (t) => {
  const launched = [];
  let running = true;
  const o = await office(t, { launch: (p, a, opts) => { launched.push(opts); return { pid: 6900 }; }, alive: () => running });
  await o.api("POST", "/api/repos", { path: o.repo });
  await o.api("POST", "/api/roles/dev", { run: "headless", tool: "codex", effort: "low" });
  await o.api("POST", "/api/tasks", { tasks: [{ what: "a", repos: ["r1"], role: "dev", immediate: true }, { what: "b", repos: ["r1"], role: "dev", immediate: true }] });
  writeFileSync(launched[0].log, [{ type: "thread.started", thread_id: "th-9" }, { type: "turn.failed", error: { message: "x" } }].map((x) => JSON.stringify(x)).join("\n") + "\n");
  running = false;
  await o.api("GET", "/api/state");
  const took = await o.api("POST", "/api/tasks/t1/takeover", { run: "t1-1" });
  assert.equal(took.status, 200, JSON.stringify(took.body));
  const start = o.calls.find((c) => c[0] === "agent" && c[1] === "start");
  assert.deepEqual(start.slice(start.indexOf("--")), ["--", "resume", "th-9", "--model", start[start.indexOf("--model") + 1], "-c", "model_reasoning_effort=low"]);
  // t2 ended before saying anything: there is no session to take over.
  assert.match((await o.api("POST", "/api/tasks/t2/takeover", { run: "t2-1" })).body.error, /沒有留下 session/);
});
