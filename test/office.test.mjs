import test from "node:test";
import assert from "node:assert/strict";
import { dispatchPlan, doneLabel, paneLabel, pickIdle, resumePlan } from "../core/office/dispatch.mjs";
import { renderFollowUp, renderMessage, tidyOutput } from "../core/office/message.mjs";
import { officeView } from "../core/office/office.mjs";
import { acceptTask, addRepo, addRole, dueTasks, emptyState, markDispatched, migrate, openTasks, recommendSkills, removeRepo, removeRole, updateRepo, updateRole, updateTask } from "../core/office/state.mjs";

const NOW = Date.parse("2026-12-03T10:30:00+08:00");
const withRepos = () => {
  let s = emptyState();
  s = addRepo(s, { path: "E:\\work\\mobile-game\\", name: "手機遊戲", tags: ["遊戲", "Godot"], tools: ["claude", "codex"] });
  s = addRepo(s, { path: "E:/work/website", name: "", tags: [], tools: [] });
  return s;
};

test("a new office has a chair, a department head and four working roles, each with a tool and skills", () => {
  const s = emptyState();
  assert.deepEqual(s.roles.map((r) => r.id), ["host", "head", "dev", "review", "qa", "research"]);
  assert.deepEqual(s.roles.filter((r) => r.worker).map((r) => r.id), ["dev", "review", "qa", "research"]);
  assert.ok(s.roles.every((r) => r.tool && Array.isArray(r.skills)));
});

test("addRepo normalises the path, defaults the name to the folder and allows every tool when none is picked", () => {
  const s = withRepos();
  assert.deepEqual(s.repos.map((r) => [r.id, r.path, r.name]), [["r1", "E:/work/mobile-game", "手機遊戲"], ["r2", "E:/work/website", "website"]]);
  assert.deepEqual(s.repos[1].tools, ["claude", "codex", "grok", "antigravity"]);
});

test("addRepo refuses a path that is already in the office, whatever its case or slashes", () => {
  assert.throws(() => addRepo(withRepos(), { path: "e:\\WORK\\website" }), /已經加入/);
});

test("updateRepo changes name and tags and keeps the path; removeRepo takes it out", () => {
  let s = updateRepo(withRepos(), "r2", { name: "官方網站", tags: ["網站", " ", "網站"] });
  assert.deepEqual([s.repos[1].name, s.repos[1].tags, s.repos[1].path], ["官方網站", ["網站"], "E:/work/website"]);
  s = removeRepo(s, "r1");
  assert.deepEqual(s.repos.map((r) => r.id), ["r2"]);
});

test("a task for one repo becomes one queued task with the role's default tool", () => {
  const { state, created } = openTasks(withRepos(), [{ what: "修正日期顯示錯誤", repos: ["r1"], role: "dev" }], { now: NOW });
  assert.equal(created.length, 1);
  const [t] = state.tasks;
  assert.deepEqual([t.id, t.repoId, t.role, t.tool, t.status, t.start.type], ["t1", "r1", "dev", "codex", "queued", "now"]);
  assert.equal(t.what, "修正日期顯示錯誤");
});

test("a task for several repos becomes one step per repo in the same group", () => {
  const { state } = openTasks(withRepos(), [{ what: "登入後顯示遊戲進度", repos: ["r1", "r2"], role: "dev" }], { now: NOW });
  assert.deepEqual(state.tasks.map((t) => [t.repoId, t.group, t.step, t.steps]), [["r1", "g1", 1, 2], ["r2", "g1", 2, 2]]);
});

test("the tool falls back to one the repo allows when the role's default is not allowed there", () => {
  let s = updateRole(withRepos(), "research", { tool: "grok" });
  const { state } = openTasks(s, [{ what: "比較函式庫", repos: ["r1"], role: "research" }], { now: NOW });
  assert.equal(state.tasks[0].tool, "claude");
});

test("a task with no repo chosen waits for one and cannot be dispatched at once", () => {
  const { state, created } = openTasks(withRepos(), [{ what: "整理文件", repos: [], immediate: true }], { now: NOW });
  assert.deepEqual([state.tasks[0].repoId, state.tasks[0].role, created[0].immediate], [null, "dev", false]);
  assert.throws(() => openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "host" }], { now: NOW }), /主持/);
});

test("an immediate task with a repo is reported as such so the caller dispatches it", () => {
  const { created } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev", immediate: true }, { what: "y", repos: ["r2"], role: "dev" }], { now: NOW });
  assert.deepEqual(created.map((c) => [c.id, c.immediate]), [["t1", true], ["t2", false]]);
});

test("openTasks refuses an empty description and an unknown repo", () => {
  assert.throws(() => openTasks(withRepos(), [{ what: "  ", repos: ["r1"], role: "dev" }], { now: NOW }), /要做甚麼/);
  assert.throws(() => openTasks(withRepos(), [{ what: "x", repos: ["r9"], role: "dev" }], { now: NOW }), /r9/);
});

test("updateTask changes repo, role, tool and start, and only while the task is queued", () => {
  let { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }, { what: "y", repos: ["r2"], role: "dev" }], { now: NOW });
  state = updateTask(state, "t2", { repoId: "r1", role: "review", tool: "claude", start: { type: "after", task: "t1" } });
  assert.deepEqual([state.tasks[1].repoId, state.tasks[1].role, state.tasks[1].tool, state.tasks[1].start], ["r1", "review", "claude", { type: "after", task: "t1" }]);
  state = markDispatched(state, "t1", { pane: "w1:p9", agent: "dev-t1", at: NOW });
  assert.throws(() => updateTask(state, "t1", { role: "qa" }), /已經派出/);
});

test("markDispatched records where the task went; acceptTask closes it", () => {
  let { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }], { now: NOW });
  state = markDispatched(state, "t1", { pane: "w1:p9", agent: "dev-t1", at: NOW });
  assert.deepEqual([state.tasks[0].status, state.tasks[0].pane, state.tasks[0].agent], ["dispatched", "w1:p9", "dev-t1"]);
  assert.equal(acceptTask(state, "t1", NOW).tasks[0].status, "accepted");
});

test("recommendSkills suggests installed skills that fit the role and are not already on it", () => {
  const s = emptyState();
  const installed = ["test-driven-development", "systematic-debugging", "verification-before-completion", "herdr", "game-ui"];
  const dev = s.roles.find((r) => r.id === "dev");
  const got = recommendSkills({ ...dev, skills: ["test-driven-development"] }, installed);
  assert.deepEqual(got, ["systematic-debugging", "verification-before-completion"]);
  assert.deepEqual(recommendSkills({ ...dev, skills: [] }, ["game-ui"]), []);
});

const task = () => {
  const { state } = openTasks(withRepos(), [{ what: "修正匯出報表時日期顯示錯誤的問題。\n要支援兩種日期格式。", repos: ["r1"], role: "dev" }], { now: NOW });
  return { state, task: state.tasks[0], repo: state.repos[0], role: state.roles.find((r) => r.id === "dev") };
};

test("the message is the user's own words, then one short note on reporting and on what to ask first", () => {
  const { task: t, role } = task();
  assert.equal(renderMessage({ ...t, reuse: true }, { role }),
    "修正匯出報表時日期顯示錯誤的問題。\n要支援兩種日期格式。\n\n完成後簡短回報：做了甚麼、改了哪些檔案、跑了甚麼檢查、有沒有未解決的問題。push、安裝套件要先問我。");
});

test("a task sent back as not finished is told only what is still missing, then the same note on reporting", () => {
  const { task: t } = task();
  assert.equal(renderFollowUp(t, "  測試還沒跑。 "), ["這個任務還沒有完成，請在同一個工作上接着做：", "測試還沒跑。", "", "完成後簡短回報：做了甚麼、改了哪些檔案、跑了甚麼檢查、有沒有未解決的問題。push、安裝套件要先問我。"].join(String.fromCharCode(10)));
});

test("a new session is also told its role, what the role does and its skills in one line; an existing session is not", () => {
  const { task: t, role } = task();
  assert.match(renderMessage(t, { role }), /\n\n（你的角色：開發，負責在任務的範圍內實作和修正，交回報告。可用的 skill：test-driven-development、systematic-debugging）\n完成後簡短回報/);
  assert.doesNotMatch(renderMessage({ ...t, reuse: true }, { role }), /你的角色/);
  assert.match(renderMessage(t, { role: { ...role, skills: [], desc: "" } }), /（你的角色：開發）/);
  assert.match(renderMessage(t, { role: { ...role, skills: [], desc: "畫素材" } }), /（你的角色：開發，負責畫素材）/);
});

test("nothing is said about asking first when the task may do everything itself", () => {
  const { task: t, role } = task();
  assert.doesNotMatch(renderMessage({ ...t, allow: ["commit", "push", "install"], reuse: true }, { role }), /要先問我/);
});

const WS = [{ workspace_id: "w1", label: "mobile-game", number: 1 }];
const AGENTS = [{ agent: "claude", agent_status: "working", pane_id: "w1:p1", workspace_id: "w1", cwd: "E:\\work\\mobile-game\\src", terminal_title_stripped: "做地圖" }];

test("dispatch opens a tab in the workspace that already works in the repo, starts the tool there and sends the brief", () => {
  const { task: t, repo, role } = task();
  const plan = dispatchPlan(t, { repo, role, message: "MSG", workspaces: WS, agents: AGENTS });
  assert.deepEqual(plan.map((s) => s.args), [
    ["tab", "create", "--workspace", "w1", "--cwd", "E:/work/mobile-game", "--label", "t1 開發｜修正匯出報表時日期顯示錯誤的問題。", "--no-focus"],
    ["agent", "start", "dev-t1", "--kind", "codex", "--pane", "{pane}", "--", "--model", "gpt-6.1-sol"],
    ["agent", "prompt", "dev-t1", "MSG"],
  ]);
  assert.equal(plan[0].pane, "result.root_pane.pane_id");
});

test("dispatch creates a workspace named after the repo when none works there, and maps Antigravity to its Herdr kind", () => {
  const { task: t, repo, role } = task();
  const plan = dispatchPlan({ ...t, tool: "antigravity" }, { repo, role, message: "B", workspaces: [], agents: [] });
  assert.deepEqual(plan[0].args, ["workspace", "create", "--cwd", "E:/work/mobile-game", "--label", "手機遊戲", "--no-focus"]);
  assert.deepEqual(plan[1].args.slice(3, 5), ["--kind", "agy"]);
});

test("the office shows each repo with the agents working inside it and counts them", () => {
  const { state } = task();
  const v = officeView(state, { agents: AGENTS, workspaces: WS, now: NOW, seen: new Map() });
  assert.deepEqual(v.rooms.map((r) => [r.name, r.agents.length]), [["手機遊戲", 1], ["website", 0]]);
  assert.deepEqual([v.counts.repos, v.counts.agents, v.counts.working, v.counts.queued], [2, 1, 1, 1]);
  assert.equal(v.rooms[0].agents[0].title, "做地圖");
});

test("an agent on a dispatched task shows that task's role and title instead of the terminal title", () => {
  let { state } = task();
  state = markDispatched(state, "t1", { pane: "w1:p1", agent: "dev-t1", at: NOW - 5 * 60_000 });
  const [a] = officeView(state, { agents: AGENTS, workspaces: WS, now: NOW, seen: new Map() }).rooms[0].agents;
  assert.deepEqual([a.role, a.title, a.task, a.minutes], ["開發", "修正匯出報表時日期顯示錯誤的問題。", "t1", 5]);
});

test("agents outside every repo are listed with their folder so the repo can be added in one step", () => {
  const { state } = task();
  const other = { agent: "codex", agent_status: "idle", pane_id: "w2:p1", workspace_id: "w2", cwd: "E:\\work\\tools", terminal_title_stripped: "tools" };
  const v = officeView(state, { agents: [...AGENTS, other], workspaces: WS, now: NOW, seen: new Map() });
  assert.deepEqual(v.outside.map((g) => [g.path, g.agents.length]), [["E:/work/tools", 1]]);
});

test("what needs the user: an agent waiting for confirmation, and a dispatched task whose agent has finished", () => {
  let { state } = openTasks(withRepos(), [{ what: "鋪設路線", repos: ["r1"], role: "dev" }, { what: "重做登入頁", repos: ["r2"], role: "dev" }], { now: NOW });
  state = markDispatched(state, "t1", { pane: "w1:p1", agent: "dev-t1", at: NOW - 30_000 });
  state = markDispatched(state, "t2", { pane: "w3:p1", agent: "dev-t2", at: NOW - 30_000 });
  const agents = [
    { ...AGENTS[0], agent_status: "blocked" },
    { agent: "claude", agent_status: "done", pane_id: "w3:p1", workspace_id: "w3", cwd: "E:\\work\\website", terminal_title_stripped: "x" },
  ];
  const v = officeView(state, { agents, workspaces: WS, now: NOW, seen: new Map() });
  assert.deepEqual(v.needsYou.map((n) => [n.kind, n.task, n.pane]), [["confirm", "t1", "w1:p1"], ["accept", "t2", "w3:p1"]]);
  assert.equal(v.counts.needsYou, 2);
});

test("an accepted task no longer asks for the user", () => {
  let { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }], { now: NOW });
  state = acceptTask(markDispatched(state, "t1", { pane: "w1:p1", agent: "a", at: NOW - 30_000 }), "t1", NOW);
  const v = officeView(state, { agents: [{ ...AGENTS[0], agent_status: "done" }], workspaces: WS, now: NOW, seen: new Map() });
  assert.deepEqual(v.needsYou, []);
});

test("the queue lists tasks not yet dispatched, with the choices each row offers", () => {
  const { state } = openTasks(withRepos(), [{ what: "登入後顯示遊戲進度", repos: ["r1", "r2"], role: "dev" }], { now: NOW });
  const v = officeView(state, { agents: [], workspaces: [], now: NOW, seen: new Map() });
  assert.deepEqual(v.queue.map((q) => [q.id, q.repoId, q.stepLabel]), [["t1", "r1", "第 1 步，共 2 步"], ["t2", "r2", "第 2 步，共 2 步"]]);
  assert.deepEqual(v.queue[1].startChoices.map((c) => c.value), ["now", "t1"]);
});

// Models: a default per role, and a choice per task.
const modelOf = (s, id) => s.roles.find((r) => r.id === id).model;

test("each default role has a model suited to its work, for the tool it uses", () => {
  const s = emptyState();
  assert.deepEqual(["host", "head", "dev", "review", "qa", "research"].map((id) => modelOf(s, id)), ["opus", "sonnet", "gpt-6.1-sol", "gpt-6-astra", "haiku", "sonnet"]);
});

test("changing a role's tool moves its model to that tool's equivalent; a model of another tool is refused", () => {
  let s = updateRole(emptyState(), "qa", { tool: "codex" });
  assert.equal(modelOf(s, "qa"), "gpt-6-luna");
  s = updateRole(s, "qa", { model: "gpt-6-astra" });
  assert.equal(modelOf(s, "qa"), "gpt-6-astra");
  assert.throws(() => updateRole(s, "qa", { model: "haiku" }), /haiku/);
  assert.equal(modelOf(updateRole(s, "qa", { model: "" }), "qa"), "");
});

test("a tool without a known ranking of its models starts on the tool's own default", () => {
  assert.equal(modelOf(updateRole(emptyState(), "qa", { tool: "antigravity" }), "qa"), "");
});

test("a task takes its role's model, or the one chosen for it", () => {
  const { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }, { what: "y", repos: ["r1"], role: "dev", model: "gpt-6-luna" }], { now: NOW });
  assert.deepEqual(state.tasks.map((t) => [t.tool, t.model]), [["codex", "gpt-6.1-sol"], ["codex", "gpt-6-luna"]]);
  assert.throws(() => openTasks(withRepos(), [{ what: "z", repos: ["r1"], role: "dev", model: "haiku" }], { now: NOW }), /haiku/);
});

test("when the repo forces another tool, the task gets that tool's equivalent model", () => {
  let s = updateRepo(withRepos(), "r1", { tools: ["claude"] });
  const { state } = openTasks(s, [{ what: "x", repos: ["r1"], role: "dev" }], { now: NOW });
  assert.deepEqual([state.tasks[0].tool, state.tasks[0].model], ["claude", "sonnet"]);
});

test("in the queue the model can be changed, and changing the tool resets it", () => {
  let { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }], { now: NOW });
  state = updateTask(state, "t1", { model: "gpt-6-luna" });
  assert.equal(state.tasks[0].model, "gpt-6-luna");
  state = updateTask(state, "t1", { tool: "claude" });
  assert.deepEqual([state.tasks[0].tool, state.tasks[0].model], ["claude", "sonnet"]);
  assert.throws(() => updateTask(state, "t1", { model: "gpt-6-luna" }), /gpt-6-luna/);
});

test("dispatch starts the tool on the task's model, and passes nothing when the tool's default is wanted", () => {
  const { task: t, repo, role } = task();
  const start = (model) => dispatchPlan({ ...t, model }, { repo, role, message: "B", workspaces: [], agents: [] })[1].args;
  assert.deepEqual(start("gpt-6-luna").slice(7), ["--", "--model", "gpt-6-luna"]);
  assert.deepEqual(start(""), ["agent", "start", "dev-t1", "--kind", "codex", "--pane", "{pane}"]);
});

test("the page gets the model lists, and each queue row the models of its tool", () => {
  const { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }], { now: NOW });
  const v = officeView(state, { agents: [], workspaces: [], now: NOW, seen: new Map() });
  assert.deepEqual(v.models.claude.map((m) => m.value), ["", "fable", "opus", "sonnet", "haiku"]);
  assert.equal(v.models.claude[0].label, "工具預設");
  assert.deepEqual([v.queue[0].model, v.queue[0].modelChoices.map((m) => m.value)], ["gpt-6.1-sol", ["", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna"]]);
});

test("migrate fills in models for data saved before models existed", () => {
  const old = emptyState();
  old.roles = old.roles.map(({ model, ...r }) => r);
  old.tasks = [{ id: "t1", role: "qa", tool: "claude", status: "queued" }];
  const s = migrate(old);
  assert.deepEqual([modelOf(s, "qa"), s.tasks[0].model], ["haiku", "haiku"]);
});

// Existing sessions, and finishing.
test("a task can be marked for an existing idle session, when it is opened or later in the queue", () => {
  let { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev", reuse: true }, { what: "y", repos: ["r1"], role: "dev" }], { now: NOW });
  assert.deepEqual(state.tasks.map((t) => t.reuse), [true, false]);
  state = updateTask(state, "t2", { reuse: true });
  assert.equal(state.tasks[1].reuse, true);
  assert.deepEqual(officeView(state, { agents: [], workspaces: [], now: NOW, seen: new Map() }).queue.map((q) => q.reuse), [true, true]);
});

const idle = (pane, agent, status = "idle", cwd = "E:\\work\\mobile-game") => ({ agent, agent_status: status, pane_id: pane, workspace_id: pane.split(":")[0], cwd });

test("pickIdle takes a free session of the task's provider inside the repo", () => {
  const { task: t, repo } = task();
  const agents = [idle("w1:p1", "claude"), idle("w1:p2", "codex", "done"), idle("w1:p3", "codex", "working"), idle("w2:p1", "codex", "idle", "E:\\work\\website")];
  assert.equal(pickIdle(t, repo, agents, []), "w1:p2");
  assert.equal(pickIdle(t, repo, agents, ["w1:p2"]), null); // the only other free one is Claude, not Codex
});

test("a task for one repo can name the idle session it goes to; changing who does it forgets that session", () => {
  let { state } = openTasks(withRepos(), [
    { what: "x", repos: ["r1"], role: "dev", tool: "claude", reuse: true, idlePane: "w1:p1" },
    { what: "y", repos: ["r1"], role: "dev", idlePane: "w1:p1" }, // not for an existing session: nothing to name
  ], { now: NOW });
  assert.deepEqual(state.tasks.map((t) => t.idlePane), ["w1:p1", null]);
  assert.equal(updateTask(state, "t1", { tool: "codex" }).tasks[0].idlePane, null);
  assert.equal(updateTask(state, "t1", { reuse: false }).tasks[0].idlePane, null);
  assert.equal(updateTask(state, "t1", { idlePane: "w1:p9" }).tasks[0].idlePane, "w1:p9");
  assert.throws(() => openTasks(withRepos(), [{ what: "z", repos: ["r1", "r2"], role: "dev", reuse: true, idlePane: "w1:p1" }], { now: NOW }), /一個部門/);
});

test("pickIdle takes the session the task names while it is free, else another of the same provider", () => {
  const { task: t, repo } = task();
  const agents = [idle("w1:p1", "codex"), idle("w1:p2", "codex")];
  assert.equal(pickIdle({ ...t, idlePane: "w1:p2" }, repo, agents, []), "w1:p2");
  assert.equal(pickIdle({ ...t, idlePane: "w1:p2" }, repo, agents, ["w1:p2"]), "w1:p1");
});

test("the office marks which sessions in a repo are free to take a task", () => {
  const { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }], { now: NOW });
  const delivered = { ...state, tasks: state.tasks.map((t) => ({ ...t, status: "delivered", pane: "w1:p3", meeting: "m1" })) };
  const agents = [idle("w1:p1", "claude"), idle("w1:p2", "codex", "working"), idle("w1:p3", "codex", "done")];
  const v = officeView(delivered, { agents, workspaces: WS, now: NOW, seen: new Map() });
  assert.deepEqual(Object.fromEntries(v.rooms[0].agents.map((a) => [a.pane, a.free])), { "w1:p1": true, "w1:p2": false, "w1:p3": false });
});

test("dispatch to an existing session is one prompt to its pane: no new pane, no tool start", () => {
  const { task: t, repo, role } = task();
  const plan = dispatchPlan({ ...t, reuse: true }, { repo, role, message: "MSG", workspaces: WS, agents: AGENTS, pane: "w1:p2" });
  assert.deepEqual(plan, [{ args: ["agent", "prompt", "w1:p2", "MSG"] }]);
});

test("an agent that looks finished in the first seconds after dispatch is not counted yet", () => {
  let { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }], { now: NOW });
  state = markDispatched(state, "t1", { pane: "w1:p1", agent: "a", at: NOW - 5_000 });
  const done = [{ ...AGENTS[0], agent_status: "done" }];
  assert.deepEqual(officeView(state, { agents: done, workspaces: WS, now: NOW, seen: new Map() }).needsYou, []);
  assert.equal(officeView(state, { agents: done, workspaces: WS, now: NOW + 30_000, seen: new Map() }).needsYou.length, 1);
});

// Labels: a session says which task it is on, so sessions can be told apart after several rounds.
test("a session's label names the task: its number, the role and the start of what was asked", () => {
  const { task: t, role } = task();
  assert.equal(paneLabel(t, role), "t1 開發｜修正匯出報表時日期顯示錯誤的問題。");
  const long = { ...t, title: "把第二章的地圖鋪好路線，玩家可以由村莊一直走到礦洞的入口" };
  assert.equal(paneLabel(long, role), "t1 開發｜把第二章的地圖鋪好路線，玩家可以由村莊一直走到…");
});

test("after acceptance a session the office opened is marked as finished with that task", () => {
  const { task: t, role } = task();
  assert.equal(doneLabel(t, role), "已驗收 t1｜修正匯出報表時日期顯示錯誤的問題。");
});

// Effort: chosen next to the model, per role and per task.
const effortOf = (s, id) => s.roles.find((r) => r.id === id).effort;

test("roles start on the tool's own effort, and a role's effort can be set to a level its tool has", () => {
  let s = emptyState();
  assert.deepEqual(s.roles.map((r) => r.effort), ["", "", "", "", "", ""]);
  s = updateRole(s, "host", { effort: "max" });
  assert.equal(effortOf(s, "host"), "max");
  assert.throws(() => updateRole(s, "qa", { effort: "ultra" }), /ultra/); // Claude has no ultra
});

test("changing a role's tool keeps its effort when the new tool has that level, and drops it otherwise", () => {
  let s = updateRole(emptyState(), "host", { effort: "max" });
  assert.equal(effortOf(updateRole(s, "host", { tool: "antigravity" }), "host"), "max");
  assert.equal(effortOf(updateRole(s, "host", { tool: "grok" }), "host"), ""); // Grok has no max
});

test("a task takes its role's effort, or the one chosen for it, and follows the role again when its tool changes", () => {
  let s = updateRole(withRepos(), "dev", { effort: "high" });
  let { state } = openTasks(s, [{ what: "x", repos: ["r1"], role: "dev" }, { what: "y", repos: ["r1"], role: "dev", effort: "low" }], { now: NOW });
  assert.deepEqual(state.tasks.map((t) => t.effort), ["high", "low"]);
  assert.throws(() => openTasks(s, [{ what: "z", repos: ["r1"], role: "dev", effort: "extreme" }], { now: NOW }), /extreme/);
  state = updateTask(state, "t1", { effort: "xhigh" });
  assert.equal(state.tasks[0].effort, "xhigh");
  state = updateTask(state, "t1", { tool: "claude" });
  assert.equal(state.tasks[0].effort, "");
});

test("dispatch passes the effort the way each tool takes it", () => {
  const { task: t, repo, role } = task();
  const extra = (tool, model, effort) => dispatchPlan({ ...t, tool, model, effort }, { repo, role, message: "B", workspaces: [], agents: [] })[1].args.slice(7);
  assert.deepEqual(extra("claude", "sonnet", "high"), ["--", "--model", "sonnet", "--effort", "high"]);
  assert.deepEqual(extra("codex", "gpt-6-luna", "low"), ["--", "--model", "gpt-6-luna", "-c", "model_reasoning_effort=low"]);
  assert.deepEqual(extra("grok", "", "medium"), ["--", "--effort", "medium"]);
  assert.deepEqual(extra("antigravity", "", "max"), ["--", "--effort", "max"]);
  assert.deepEqual(extra("claude", "", ""), []);
});

test("the page gets the effort levels of each tool, and each queue row those of its tool", () => {
  const { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev" }], { now: NOW });
  const v = officeView(state, { agents: [], workspaces: [], now: NOW, seen: new Map() });
  assert.deepEqual(v.efforts.claude.map((e) => e.value), ["", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual([v.queue[0].effort, v.queue[0].effortChoices.map((e) => e.value)], ["", ["", "low", "medium", "high", "xhigh", "max", "ultra"]]);
});

test("migrate gives data saved before efforts existed the tool's own effort", () => {
  const old = emptyState();
  old.roles = old.roles.map(({ effort, ...r }) => r);
  old.tasks = [{ id: "t1", role: "qa", tool: "claude", model: "haiku", status: "queued" }];
  const s = migrate(old);
  assert.deepEqual([effortOf(s, "qa"), s.tasks[0].effort], ["", ""]);
});

test("tidyOutput drops the empty rows a terminal pads its screen with", () => {
  assert.equal(tidyOutput("\n\n  \n❯ 問題\n\n\n\n● 答案   \n  第二行\n\n\n"), "❯ 問題\n\n● 答案\n  第二行");
});

test("migrate turns the old Team lead role into the chair, adds the department head and moves its tasks to a worker", () => {
  const old = emptyState();
  old.roles = [{ id: "lead", name: "Team lead", desc: "x", tool: "codex", model: "gpt-6-astra", effort: "high", skills: ["herdr"] }, ...old.roles.filter((r) => r.worker).map(({ worker, ...r }) => r)];
  old.tasks = [{ id: "t1", role: "lead", tool: "codex", model: "gpt-6-astra", status: "queued" }];
  const s = migrate(old);
  assert.deepEqual(s.roles.map((r) => r.id), ["host", "head", "dev", "review", "qa", "research"]);
  const host = s.roles[0];
  assert.deepEqual([host.name, host.tool, host.model, host.effort, host.skills], ["主持", "codex", "gpt-6-astra", "high", ["herdr"]]);
  assert.equal(s.tasks[0].role, "dev");
  assert.deepEqual(s.meetings, []);
});

test("a task can name its provider; the model then follows that provider, and a provider the repo does not allow is refused", () => {
  const { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], role: "dev", tool: "claude" }, { what: "y", repos: ["r1"], role: "dev", tool: "claude", model: "haiku", effort: "low" }], { now: NOW });
  assert.deepEqual(state.tasks.map((t) => [t.tool, t.model, t.effort]), [["claude", "sonnet", ""], ["claude", "haiku", "low"]]);
  assert.throws(() => openTasks(withRepos(), [{ what: "z", repos: ["r1"], role: "dev", tool: "grok" }], { now: NOW }), /Grok/);
});

test("a session waiting for the folder-trust prompt is shown as that, with the folder", () => {
  const { state } = task();
  const blocked = [{ ...AGENTS[0], agent_status: "blocked", cwd: "E:/work/mobile-game" }];
  const v = officeView(state, { agents: blocked, workspaces: WS, now: NOW, seen: new Map(), screens: new Map([["w1:p1", "Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder"]]) });
  assert.deepEqual(v.needsYou.map((n) => [n.kind, n.title]), [["trust", "E:/work/mobile-game"]]);
  const other = officeView(state, { agents: blocked, workspaces: WS, now: NOW, seen: new Map(), screens: new Map([["w1:p1", "Allow Bash: git push?"]]) });
  assert.equal(other.needsYou[0].kind, "confirm");
});

test("pickIdle only takes a session of the task's own provider", () => {
  const { task: t, repo } = task();
  const agents = [idle("w1:p1", "claude"), idle("w1:p2", "grok")];
  assert.equal(pickIdle(t, repo, agents, []), null); // the task is for Codex: none of these may take it
  assert.equal(pickIdle({ ...t, tool: "antigravity" }, repo, [idle("w1:p3", "agy")], []), "w1:p3");
});

test("every role has its own fixed character, which the user can change, and older data gets one too", () => {
  const s = emptyState();
  const avatars = s.roles.map((r) => r.avatar);
  assert.equal(new Set(avatars).size, s.roles.length);
  assert.ok(avatars.every((n) => Number.isInteger(n) && n >= 1 && n <= 20));
  assert.equal(updateRole(s, "dev", { avatar: 17 }).roles.find((r) => r.id === "dev").avatar, 17);
  assert.throws(() => updateRole(s, "dev", { avatar: 21 }), /角色造型/);
  const old = { ...s, roles: s.roles.map(({ avatar, ...r }) => r) };
  assert.deepEqual(migrate(old).roles.map((r) => r.avatar), avatars);
  const kept = { ...s, roles: s.roles.map((r) => (r.id === "qa" ? { ...r, avatar: 9 } : r)) };
  assert.equal(migrate(kept).roles.find((r) => r.id === "qa").avatar, 9);
});

test("the user can add a worker role of their own, with a name, a description, a tool and a free character", () => {
  let s = addRole(emptyState(), { name: "美術", desc: "畫素材", tool: "codex" });
  const r = s.roles.at(-1);
  assert.deepEqual([r.name, r.desc, r.tool, r.worker, r.custom, r.skills], ["美術", "畫素材", "codex", true, true, []]);
  assert.match(r.id, /^custom-/);
  assert.ok(!emptyState().roles.some((x) => x.avatar === r.avatar));
  assert.throws(() => addRole(s, { name: "美術" }), /已經有/);
  assert.throws(() => addRole(s, { name: "  " }), /名稱/);
  assert.throws(() => addRole(s, { name: "x", tool: "nope" }), /不認識/);
  s = addRole(s, { name: "文案" });
  assert.notEqual(s.roles.at(-1).id, r.id);
  assert.equal(s.roles.at(-1).tool, "claude");
});

test("only a role the user added can be removed, and not while a task still waits for or is doing work under it", () => {
  let s = addRole(emptyState(), { name: "美術" });
  const id = s.roles.at(-1).id;
  assert.throws(() => removeRole(s, "dev"), /內置/);
  s = { ...s, tasks: [{ id: "t1", role: id, status: "dispatched" }] };
  assert.throws(() => removeRole(s, id), /t1/);
  s = { ...s, tasks: [{ id: "t1", role: id, status: "accepted" }] };
  assert.equal(removeRole(s, id).roles.some((r) => r.id === id), false);
});

test("each worker role says how it runs (a pane or headless) and what a headless run may do; the user can change both", () => {
  const s = emptyState();
  const dev = s.roles.find((r) => r.id === "dev"), review = s.roles.find((r) => r.id === "review");
  assert.deepEqual([dev.run, dev.access, review.run, review.access], ["pane", "edit", "pane", "read"]);
  assert.equal(s.roles.find((r) => r.id === "host").run, undefined); // residents always run in a pane
  const next = updateRole(s, "dev", { run: "headless", access: "all" }).roles.find((r) => r.id === "dev");
  assert.deepEqual([next.run, next.access], ["headless", "all"]);
  assert.throws(() => updateRole(s, "dev", { run: "cloud" }), /執行方式/);
  assert.throws(() => updateRole(s, "dev", { access: "root" }), /權限/);
  const old = { ...s, roles: s.roles.map(({ run, access, ...r }) => r) };
  assert.deepEqual(migrate(old).roles.filter((r) => r.worker).map((r) => [r.id, r.run, r.access]), [["dev", "pane", "edit"], ["review", "pane", "read"], ["qa", "pane", "read"], ["research", "pane", "read"]]);
  const mine = addRole(s, { name: "美術" }).roles.at(-1);
  assert.deepEqual([mine.run, mine.access], ["pane", "read"]);
});

test("removeRepo refuses while work is still out in the repo", () => {
  let { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"] }], { now: NOW });
  state = markDispatched(state, "t1", { pane: "w1:p9", agent: "dev-t1", at: NOW });
  assert.throws(() => removeRepo(state, "r1"), /t1/);
  assert.equal(removeRepo(state, "r2").repos.length, 1);
});

test("a quota hold and the user's release belong to the tool: changing the tool clears them; going out uses them up", () => {
  let { state } = openTasks(withRepos(), [{ what: "x", repos: ["r1"], tool: "codex" }], { now: NOW });
  state = { ...state, tasks: state.tasks.map((t) => ({ ...t, quotaHeld: { remaining: 3, window: "每週", at: NOW }, sendAnyway: true })) };
  const moved = updateTask(state, "t1", { tool: "claude" });
  assert.deepEqual([moved.tasks[0].quotaHeld, moved.tasks[0].sendAnyway], [null, false]);
  const out = markDispatched(state, "t1", { pane: "w1:p9", agent: "", at: NOW });
  assert.deepEqual([out.tasks[0].quotaHeld, out.tasks[0].sendAnyway, out.tasks[0].headless], [null, false, null]);
});

test("dueTasks leaves a scheduled task held for quota until the user releases it", () => {
  let { state } = openTasks(withRepos(), [{ what: "a", repos: ["r1"] }, { what: "b", repos: ["r1"] }], { now: NOW });
  state = { ...state, tasks: state.tasks.map((t) => (t.id === "t1" ? { ...t, status: "accepted" } : { ...t, status: "scheduled", start: { type: "after", task: "t1" }, quotaHeld: { remaining: 2 } })) };
  assert.deepEqual(dueTasks(state, []), []);
  state = { ...state, tasks: state.tasks.map((t) => (t.id === "t2" ? { ...t, sendAnyway: true } : t)) };
  assert.deepEqual(dueTasks(state, []), ["t2"]);
});

test("each task has its own way of running: its role's when opened, then its own; headless only where the tool can", () => {
  let s = updateRole(withRepos(), "dev", { tool: "codex", run: "headless", access: "edit" });
  // From the role, and chosen on the task.
  let { state } = openTasks(s, [{ what: "a", repos: ["r1"], role: "dev", reuse: true }, { what: "b", repos: ["r1"], role: "dev", run: "pane", reuse: true }, { what: "c", repos: ["r1"], role: "research", run: "headless", access: "read", tool: "claude" }], { now: NOW });
  assert.deepEqual(state.tasks.map((t) => [t.run, t.access, t.reuse]), [["headless", "edit", false], ["pane", "edit", true], ["headless", "read", false]]);
  // A tool that cannot run headless is refused headless, and a role's headless falls back to a pane on it.
  assert.throws(() => openTasks(s, [{ what: "x", repos: ["r2"], role: "dev", tool: "grok", run: "headless" }], { now: NOW }), /還不能 headless/);
  assert.equal(openTasks(s, [{ what: "x", repos: ["r2"], role: "dev", tool: "grok" }], { now: NOW }).state.tasks[0].run, "pane");
  assert.throws(() => openTasks(s, [{ what: "x", repos: ["r1"], role: "dev", access: "root" }], { now: NOW }), /權限/);
  // Changed on the task while it waits: headless never reuses a session; another role brings that role's way.
  state = updateTask(state, "t2", { run: "headless", access: "all" });
  assert.deepEqual([state.tasks[1].run, state.tasks[1].access, state.tasks[1].reuse], ["headless", "all", false]);
  state = updateTask(state, "t2", { role: "research" });
  assert.deepEqual([state.tasks[1].run, state.tasks[1].access], ["pane", "read"]);
  state = updateTask(state, "t1", { tool: "grok" });
  assert.equal(state.tasks[0].run, "pane");
  assert.throws(() => updateTask(state, "t1", { run: "headless" }), /還不能 headless/);
});

test("headless runs are kept out of the rooms, in a list of background runs; a task saved before tasks had a way of running follows its role", () => {
  let s = updateRole(withRepos(), "dev", { tool: "codex", run: "headless", access: "read" });
  s = openTasks(s, [{ what: "背景工作", repos: ["r1"], role: "dev" }, { what: "舊任務", repos: ["r1"], role: "dev" }], { now: NOW }).state;
  const { run: _r, access: _a, ...legacy } = s.tasks[1];
  s = { ...s, tasks: [{ ...s.tasks[0], status: "dispatched", dispatchedAt: NOW, headless: { run: "t1-1", access: "read", state: { status: "working" } } }, legacy] };
  const v = officeView(s, { agents: [], workspaces: [], now: NOW, seen: new Map() });
  assert.equal(v.rooms[0].agents.length, 0);
  assert.deepEqual(v.background.map((a) => [a.task, a.repo, a.access, a.status]), [["t1", "手機遊戲", "read", "working"]]);
  assert.deepEqual(v.queue.map((q) => [q.id, q.run, q.access, q.canHeadless]), [["t2", "headless", "read", true]]);
});

test("resumePlan opens the tool in the repo on the run's session with nothing sent: claude --resume, codex resume", () => {
  const repo = { path: "E:/work/mobile-game", name: "手機遊戲" }, role = { id: "dev", name: "開發" };
  const claude = resumePlan({ id: "t4", title: "修好", tool: "claude", model: "sonnet", effort: "" }, { repo, role, session: "s-1", workspaces: [], agents: [] });
  assert.deepEqual(claude.map((x) => x.args.slice(0, 2)), [["workspace", "create"], ["agent", "start"]]);
  assert.deepEqual(claude[1].args.slice(claude[1].args.indexOf("--")), ["--", "--model", "sonnet", "--resume", "s-1"]);
  const codex = resumePlan({ id: "t5", title: "看", tool: "codex", model: "", effort: "low" }, { repo, role, session: "th-1", workspaces: [], agents: [] });
  assert.deepEqual(codex[1].args.slice(codex[1].args.indexOf("--")), ["--", "resume", "th-1", "-c", "model_reasoning_effort=low"]);
  assert.equal(codex[1].args[2], "take-t5");
});
