// A whole meeting through the office server. Herdr is a recorder that also "opens" sessions; the test plays the
// agents by writing the files they would write.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startOffice } from "../bin/office.mjs";

async function setup(t, { trusted = true, ready = () => null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "meeting-test-"));
  for (const name of ["game", "web"]) mkdirSync(join(dir, name));
  const calls = [], live = [], screen = {};
  let opened = null, n = 0;
  const run = (args) => {
    calls.push(args);
    if (args[1] === "create") {
      opened = { pane: `w1:p${++n}`, cwd: args[args.indexOf("--cwd") + 1] };
      return { result: { root_pane: { pane_id: opened.pane } } };
    }
    if (args[0] === "agent" && args[1] === "start") live.push({ agent: args[4], agent_status: "idle", pane_id: opened.pane, workspace_id: "w1", name: args[2], cwd: opened.cwd });
    return { result: {} };
  };
  const trustSet = new Set();
  const server = await startOffice({ plan: () => [], ready, totals: () => null, grok: async () => [], agy: async () => [], context: () => null, port: 0, dataFile: join(dir, "office.json"), home: dir, trust: () => (trusted ? { claude: new Set(["*"]), codex: new Set(["*"]) } : { claude: trustSet, codex: new Set() }), source: () => ({ agents: live, workspaces: [] }), run, read: (pane) => screen[pane] ?? `${pane} 的回報`, settleMs: 0, skills: () => [] });
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
  const api = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { "X-Office-Token": token, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  await api("POST", "/api/repos", { path: join(dir, "game"), name: "手機遊戲", tools: ["claude", "codex"] });
  await api("POST", "/api/repos", { path: join(dir, "web"), name: "官方網站", tools: ["claude", "codex"] });
  const tick = async () => (await api("GET", "/api/state")).body;
  const until = async (status) => { for (let i = 0; i < 8; i++) { const s = await tick(); if (s.meetings[0].status === status) return s; } throw new Error(`meeting never reached ${status}`); };
  // File times must differ from the mark taken when the office asked, even on a fast machine.
  const write = async (file, content) => { await sleep(15); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, content); };
  const prompted = (pane) => calls.filter((c) => c[0] === "agent" && c[1] === "prompt" && c[2] === pane).map((c) => c[3]);
  const paneOf = (name) => live.find((a) => a.name === name).pane_id;
  const setStatus = (name, status) => { live.find((a) => a.name === name).agent_status = status; };
  // Calls the meeting, then starts it with the default AI for each seat.
  const meet = async (body) => { const r = await api("POST", "/api/meetings", body); if (r.status !== 200) return r; return api("POST", `/api/meetings/${r.body.meetings.at(-1).id}/begin`, {}); };
  return { dir, calls, live, api, meet, tick, until, write, prompted, paneOf, setStatus, trustSet, screen };
}

const PLAN = (extra = "") => `| 編號 | 部門 | 要做的事 | 先後 |\n|---|---|---|---|\n| 1 | 手機遊戲 | 提供玩家進度資料 | — |\n| 2 | 官方網站 | 登入後顯示遊戲進度 | 1 |\n${extra}\n## 問題\n\n登入頁要不要保留社交帳號登入？\n`;

test("a meeting runs from the heads' reports to the chair's summary, with the user talking and vetoing on the way", async (t) => {
  const o = await setup(t);
  const started = await o.meet({ title: "十二月版本", agenda: "出新版本", repoIds: ["r1", "r2"] });
  assert.equal(started.status, 200);

  // The chair and one head per repo are opened, each with its role's tool and model, then asked to report.
  let s = await o.until("reports");
  const starts = o.calls.filter((c) => c[1] === "start").map((c) => c.slice(2));
  assert.deepEqual(starts.map((c) => c[0]), ["host", "head-r1", "head-r2"]);
  assert.deepEqual(starts[0].slice(1, 3).concat(starts[0].slice(-2)), ["--kind", "claude", "--model", "opus"]);
  const m = s.meetings[0];
  assert.match(o.prompted(o.paneOf("head-r1"))[0], /出新版本[\s\S]*r1\.report\.md/);
  assert.deepEqual(s.rooms.map((r) => r.agents.map((a) => a.role)), [["主管"], ["主管"]]);
  assert.equal(s.host.role, "主持");

  // Reports in: the chair is asked for the plan and sees both reports.
  await o.write(join(m.dir, "r1.report.md"), "存檔已有進度，但沒有對外介面。");
  s = await o.tick();
  assert.equal(s.meetings[0].status, "reports"); // still waiting for the other head
  await o.write(join(m.dir, "r2.report.md"), "要等遊戲那邊的資料格式。");
  s = await o.until("draft");
  assert.match(o.prompted(o.paneOf("host"))[0], /存檔已有進度[\s\S]*要等遊戲那邊的資料格式[\s\S]*plan\.md/);

  // A plan the office cannot read goes back to the chair with the reason; the user is not involved.
  await o.write(join(m.dir, "plan.md"), "| 編號 | 部門 | 要做的事 | 先後 |\n|---|---|---|---|\n| 1 | 行銷部 | 宣傳 | — |\n");
  s = await o.tick();
  assert.equal(s.meetings[0].status, "draft");
  assert.match(o.prompted(o.paneOf("host")).at(-1), /行銷部/);

  // The plan arrives: the user sees its lines and the chair's question.
  await o.write(join(m.dir, "plan.md"), PLAN("| 3 | 手機遊戲 | 匯出報表 | — |"));
  s = await o.until("open");
  assert.deepEqual(s.meetings[0].items.map((i) => [i.no, i.repoId, i.after]), [[1, "r1", []], [2, "r2", [1]], [3, "r1", []]]);
  assert.deepEqual(s.needsYou.map((n) => [n.kind, n.title]), [["question", "登入頁要不要保留社交帳號登入？"]]);

  // The user answers the chair; the plan comes back as a second version.
  assert.equal((await o.api("POST", "/api/meetings/m1/say", { to: "host", text: "保留社交帳號登入" })).status, 200);
  assert.match(o.prompted(o.paneOf("host")).at(-1), /保留社交帳號登入/);
  await o.write(join(m.dir, "plan.md"), PLAN("| 3 | 手機遊戲 | 匯出報表 | — |").replace("登入頁要不要保留社交帳號登入？", "無"));
  s = await o.until("open");
  assert.deepEqual([s.meetings[0].round, s.meetings[0].question, s.needsYou.length], [2, "", 0]);

  // A veto drops a line; finalizing writes the agreed plan and hands each head its own lines.
  await o.api("POST", "/api/meetings/m1/veto", { no: 3, vetoed: true });
  assert.equal((await o.api("POST", "/api/meetings/m1/finalize")).status, 200);
  const final = readFileSync(join(m.dir, "plan.final.md"), "utf8");
  assert.match(final, /\| 2 \| 官方網站 \| 登入後顯示遊戲進度 \| 1 \|/);
  assert.doesNotMatch(final, /匯出報表/);
  assert.match(o.prompted(o.paneOf("head-r1")).at(-1), /第 1 項：提供玩家進度資料[\s\S]*你不寫程式/);
  assert.doesNotMatch(o.prompted(o.paneOf("head-r1")).at(-1), /匯出報表/);

  // The heads split their lines. Tasks appear with the people the heads chose.
  const head = "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |\n|---|---|---|---|---|---|---|---|\n";
  await o.write(join(m.dir, "r1.tasks.md"), `${head}| 1 | 1 | 進度資料的對外介面 | 開發 | Codex | gpt-6.1-sol | medium | — |\n| 2 | 1 | 進度資料的測試資料 | 開發 | Claude | haiku | low | 1 |\n`);
  await o.write(join(m.dir, "r2.tasks.md"), `${head}| 1 | 2 | 登入頁顯示進度 | 開發 |  |  |  | — |\n`);
  s = await o.until("running");
  assert.deepEqual(s.work.map((w) => [w.id, w.repoId, w.tool, w.model, w.effort, w.status]), [
    ["t1", "r1", "codex", "gpt-6.1-sol", "medium", "queued"], ["t2", "r1", "claude", "haiku", "low", "queued"], ["t3", "r2", "codex", "gpt-6.1-sol", "", "queued"],
  ]);
  assert.deepEqual(s.queue, []); // meeting tasks are not for the user to dispatch

  // Only the task with nothing before it goes out: t2 waits for t1, t3 for the whole of line 1.
  s = await o.tick();
  assert.deepEqual(s.work.map((w) => w.status), ["dispatched", "queued", "queued"]);
  assert.deepEqual(s.work.map((w) => w.waitingFor), [[], ["t1"], ["t1", "t2"]]);
  assert.deepEqual(o.calls.filter((c) => c[1] === "start").at(-1).slice(2), ["dev-t1", "--kind", "codex", "--pane", o.paneOf("dev-t1"), "--", "--model", "gpt-6.1-sol", "-c", "model_reasoning_effort=medium"]);

  // The worker finishes: its report goes to the head, who returns it once, then passes it.
  o.setStatus("dev-t1", "done");
  s = await o.tick();
  assert.equal(s.work[0].status, "delivered");
  assert.match(o.prompted(o.paneOf("head-r1")).at(-1), /t1[\s\S]*的回報[\s\S]*qa\/t1\.md/);
  await o.write(join(m.dir, "qa", "t1.md"), "驗收：退回\n玩家沒有存檔時會出錯。");
  s = await o.tick();
  assert.deepEqual([s.work[0].status, s.work[0].rejections], ["dispatched", 1]);
  assert.match(o.prompted(o.paneOf("dev-t1")).at(-1), /退回[\s\S]*玩家沒有存檔時會出錯/);
  s = await o.tick();
  assert.equal(s.work[0].status, "delivered");
  await o.write(join(m.dir, "qa", "t1.md"), "驗收：通過\n4 項檢查全部通過。");
  s = await o.tick();
  assert.equal(s.work[0].status, "accepted");
  assert.deepEqual(s.needsYou, []); // the head accepts; the user is not asked

  // The next task's turn comes by itself, and so on to the end.
  s = await o.tick();
  assert.deepEqual(s.work.map((w) => w.status), ["accepted", "dispatched", "queued"]);
  o.setStatus("dev-t2", "done");
  await o.tick();
  await o.write(join(m.dir, "qa", "t2.md"), "驗收：通過\n資料齊全。");
  await o.tick();
  s = await o.tick();
  assert.deepEqual(s.work.map((w) => w.status), ["accepted", "accepted", "dispatched"]);
  o.setStatus("dev-t3", "done");
  await o.tick();
  await o.write(join(m.dir, "qa", "t3.md"), "驗收：通過\n頁面顯示正確。");
  await o.tick();

  // Everything accepted: the chair summarises, the meeting closes, and every session starts afresh.
  s = await o.until("summary");
  assert.match(o.prompted(o.paneOf("host")).at(-1), /t1[\s\S]*t3[\s\S]*summary\.md/);
  await o.write(join(m.dir, "summary.md"), "三個任務全部完成。");
  s = await o.until("closed");
  assert.equal(s.meetings[0].log.at(-1).text, "三個任務全部完成。");
  for (const name of ["host", "head-r1", "head-r2"]) assert.equal(o.prompted(o.paneOf(name)).at(-1), "/clear", name);
});

test("a task the head returns twice goes to the user, who can send it back with their own words", async (t) => {
  const o = await setup(t);
  await o.meet({ agenda: "修一個問題", repoIds: ["r1"] });
  let s = await o.until("reports");
  const m = s.meetings[0];
  await o.write(join(m.dir, "r1.report.md"), "可以做。");
  await o.until("draft");
  await o.write(join(m.dir, "plan.md"), "| 編號 | 部門 | 要做的事 | 先後 |\n|---|---|---|---|\n| 1 | 手機遊戲 | 修正存檔 | — |\n");
  await o.until("open");
  await o.api("POST", "/api/meetings/m1/finalize");
  await o.write(join(m.dir, "r1.tasks.md"), "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |\n|---|---|---|---|---|---|---|---|\n| 1 | 1 | 修正存檔 | 開發 | | | | — |\n");
  await o.until("running");
  await o.tick();
  for (const reason of ["第一次：缺測試", "第二次：仍然出錯"]) {
    o.setStatus("dev-t1", "done");
    await o.tick();
    await o.write(join(m.dir, "qa", "t1.md"), `驗收：退回\n${reason}`);
    s = await o.tick();
  }
  assert.equal(s.work[0].status, "escalated");
  assert.deepEqual(s.needsYou.map((n) => [n.kind, n.task]), [["escalated", "t1"]]);
  assert.match(s.needsYou[0].reason, /第二次：仍然出錯/);
  o.setStatus("dev-t1", "working");
  const back = await o.api("POST", "/api/tasks/t1/rework", { note: "改用舊的存檔格式" });
  assert.equal(back.status, 200);
  assert.match(o.prompted(o.paneOf("dev-t1")).at(-1), /改用舊的存檔格式/);
  assert.equal(back.body.work[0].status, "dispatched");
});

test("the user cannot talk or finalize while the meeting is waiting for someone, and a meeting needs an agenda and a department", async (t) => {
  const o = await setup(t);
  assert.equal((await o.api("POST", "/api/meetings", { agenda: "", repoIds: ["r1"] })).status, 400);
  assert.equal((await o.api("POST", "/api/meetings", { agenda: "x", repoIds: [] })).status, 400);
  await o.meet({ agenda: "x", repoIds: ["r1"] });
  await o.until("reports");
  assert.equal((await o.api("POST", "/api/meetings/m1/say", { to: "host", text: "快點" })).status, 400);
  assert.equal((await o.api("POST", "/api/meetings/m1/finalize")).status, 400);
});

test("a session held at a prompt when it starts makes the meeting wait, not fail", async (t) => {
  const o = await setup(t);
  await o.meet({ agenda: "x", repoIds: ["r1"] });
  await o.tick();
  o.setStatus("host", "blocked"); // e.g. the folder-trust prompt
  let s = await o.tick();
  s = await o.tick();
  assert.deepEqual([s.meetings[0].status, s.meetings[0].note], ["starting", ""]);
  assert.equal(o.prompted(o.paneOf("head-r1")).length, 0);
  o.setStatus("host", "idle");
  s = await o.until("reports");
  assert.equal(o.prompted(o.paneOf("head-r1")).length, 1);
});

test("the chair works in the office's own folder, not in the meeting folder", async (t) => {
  const o = await setup(t);
  await o.meet({ agenda: "x", repoIds: ["r1"] });
  await o.until("reports");
  const opened = o.calls.find((c) => c[1] === "create");
  assert.equal(opened[opened.indexOf("--cwd") + 1], o.dir.replaceAll("\\", "/"));
});

test("a meeting does not start while a folder it needs is untrusted, and says which; confirming opens the tool there", async (t) => {
  const o = await setup(t, { trusted: false });
  const refused = await o.meet({ agenda: "x", repoIds: ["r1"] });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /信任[\s\S]*Claude/);
  assert.equal(o.calls.length, 0);

  let s = await o.tick();
  const room = s.rooms.find((r) => r.id === "r1");
  assert.equal(room.trust.claude, "untrusted");
  assert.equal(s.home.trust.claude, "untrusted");

  const opened = await o.api("POST", "/api/trust", { repoId: "r1", tool: "claude" });
  assert.equal(opened.status, 200);
  assert.deepEqual(o.calls.map((c) => c.slice(0, 2).join(" ")), ["workspace create", "agent start"]);
  const pane = o.calls[0] && o.live.at(-1).pane_id;
  assert.deepEqual(opened.body.trusting.map((x) => [x.repoId, x.tool, x.pane]), [["r1", "claude", pane]]);

  // Once the user has confirmed in that pane, the office sees it in Claude's record and closes the pane it opened.
  o.trustSet.add(room.path.replace(/\\/g, "/").toLowerCase());
  s = await o.tick();
  assert.equal(s.rooms.find((r) => r.id === "r1").trust.claude, "trusted");
  assert.deepEqual(o.calls.at(-1), ["pane", "close", pane]);
  assert.deepEqual(s.trusting, []);
});

test("a task whose provider is untrusted in its folder is not sent out", async (t) => {
  const o = await setup(t, { trusted: false });
  const r = await o.api("POST", "/api/tasks", { tasks: [{ what: "x", repos: ["r1"], role: "dev", tool: "claude", immediate: true }] });
  assert.match(r.body.errors[0], /t1.*信任/);
  assert.equal(o.calls.length, 0);
});

test("asking to confirm the same folder again brings back the pane already open for it instead of opening another", async (t) => {
  const o = await setup(t, { trusted: false });
  await o.api("POST", "/api/trust", { repoId: "r1", tool: "claude" });
  const again = await o.api("POST", "/api/trust", { repoId: "r1", tool: "claude" });
  assert.equal(o.calls.filter((c) => c[1] === "create").length, 1);
  assert.deepEqual(o.calls.at(-1), ["agent", "focus", again.body.trusting[0].pane]);
});

test("a meeting task whose agent is gone waits for the user instead of blocking the department silently", async (t) => {
  const o = await setup(t);
  await o.meet({ agenda: "x", repoIds: ["r1"] });
  let s = await o.until("reports");
  const m = s.meetings[0];
  await o.write(join(m.dir, "r1.report.md"), "ok");
  await o.until("draft");
  await o.write(join(m.dir, "plan.md"), "| 編號 | 部門 | 要做的事 | 先後 |\n|---|---|---|---|\n| 1 | 手機遊戲 | a | — |\n");
  await o.until("open");
  await o.api("POST", "/api/meetings/m1/finalize");
  await o.write(join(m.dir, "r1.tasks.md"), "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |\n|---|---|---|---|---|---|---|---|\n| 1 | 1 | a | 開發 | | | | — |\n");
  await o.until("running");
  await o.tick();
  o.live.splice(o.live.findIndex((a) => a.name === "dev-t1"), 1); // the worker's pane closed
  s = await o.tick();
  assert.equal(s.work[0].status, "lost");
  assert.deepEqual(s.needsYou.map((n) => [n.kind, n.task]), [["lost", "t1"]]);
  s = await o.tick();
  assert.equal(o.calls.filter((c) => c[1] === "start" && c[2] === "dev-t1").length, 1); // not sent again by itself
});

test("after a meeting closes, a Codex session that asks where to start the new conversation keeps its folder", async (t) => {
  const o = await setup(t);
  await o.api("POST", "/api/roles/head", { tool: "codex", model: "gpt-6-luna" });
  await o.meet({ agenda: "x", repoIds: ["r1"] });
  let s = await o.until("reports");
  const m = s.meetings[0];
  await o.write(join(m.dir, "r1.report.md"), "ok");
  await o.until("draft");
  await o.write(join(m.dir, "plan.md"), "| 編號 | 部門 | 要做的事 | 先後 |\n|---|---|---|---|\n| 1 | 手機遊戲 | a | — |\n");
  await o.until("open");
  await o.api("POST", "/api/meetings/m1/finalize");
  await o.write(join(m.dir, "r1.tasks.md"), "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |\n|---|---|---|---|---|---|---|---|\n| 1 | 1 | a | 開發 | | | | — |\n");
  await o.until("running");
  await o.tick();
  o.setStatus("dev-t1", "done");
  await o.tick();
  await o.write(join(m.dir, "qa", "t1.md"), "驗收：通過\nok");
  await o.until("summary");
  await o.write(join(m.dir, "summary.md"), "done");
  await o.until("closed");
  const head = o.paneOf("head-r1");
  assert.equal(o.prompted(head).at(-1), "/new");
  // Codex now shows its worktree question; the office picks the first choice, the current folder.
  o.screen[head] = "Where should the new conversation run?\n› 1. Use current Git worktree";
  o.setStatus("head-r1", "blocked");
  await o.tick();
  assert.deepEqual(o.calls.at(-1), ["agent", "send-keys", head, "enter"]);
});

test("confirm-all opens one pane per untrusted folder and provider, grouped in a single workspace, and does not open them twice", async (t) => {
  const o = await setup(t, { trusted: false });
  let s = await o.tick();
  // Two repos with Claude and Codex each, plus the chair's folder for the chair's provider (Claude).
  assert.equal(s.untrusted.length, 5);
  const r = await o.api("POST", "/api/trust/all");
  assert.equal(r.status, 200);
  assert.deepEqual([o.calls.filter((c) => c[0] === "workspace").length, o.calls.filter((c) => c[0] === "tab").length, o.calls.filter((c) => c[1] === "start").length], [1, 4, 5]);
  assert.equal(r.body.trusting.length, 5);
  const before = o.calls.length;
  await o.api("POST", "/api/trust/all");
  assert.equal(o.calls.filter((c, i) => i >= before && (c[1] === "create" || c[1] === "start")).length, 0);
});

test("a meeting's task goes to an idle session of its provider in the repo before a new pane is opened", async (t) => {
  const o = await setup(t);
  await o.meet({ agenda: "x", repoIds: ["r1"] });
  let s = await o.until("reports");
  const m = s.meetings[0];
  const repoPath = s.rooms.find((r) => r.id === "r1").path;
  o.live.push({ agent: "codex", agent_status: "idle", pane_id: "w5:p1", workspace_id: "w5", cwd: repoPath, name: "spare" });
  await o.write(join(m.dir, "r1.report.md"), "ok");
  await o.until("draft");
  await o.write(join(m.dir, "plan.md"), "| 編號 | 部門 | 要做的事 | 先後 |\n|---|---|---|---|\n| 1 | 手機遊戲 | a | — |\n");
  await o.until("open");
  await o.api("POST", "/api/meetings/m1/finalize");
  await o.write(join(m.dir, "r1.tasks.md"), "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |\n|---|---|---|---|---|---|---|---|\n| 1 | 1 | a | 開發 | Codex | | | — |\n");
  await o.until("running");
  const opened = o.calls.filter((c) => c[1] === "create").length;
  s = await o.tick();
  assert.equal(s.work[0].status, "dispatched");
  assert.equal(o.calls.filter((c) => c[1] === "create").length, opened); // no new pane for the worker
  assert.equal(o.prompted("w5:p1").length, 1);
});

test("the user can cancel a meeting: its unfinished tasks are cancelled, working agents are interrupted, and the sessions are cleared", async (t) => {
  const o = await setup(t);
  await o.meet({ agenda: "x", repoIds: ["r1"] });
  let s = await o.until("reports");
  const m = s.meetings[0];
  await o.write(join(m.dir, "r1.report.md"), "ok");
  await o.until("draft");
  await o.write(join(m.dir, "plan.md"), "| 編號 | 部門 | 要做的事 | 先後 |\n|---|---|---|---|\n| 1 | 手機遊戲 | a | — |\n| 2 | 手機遊戲 | b | 1 |\n");
  await o.until("open");
  await o.api("POST", "/api/meetings/m1/finalize");
  await o.write(join(m.dir, "r1.tasks.md"), "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |\n|---|---|---|---|---|---|---|---|\n| 1 | 1 | a | 開發 | Claude | | | — |\n| 2 | 2 | b | 開發 | Claude | | | 1 |\n");
  await o.until("running");
  s = await o.tick();
  const sent = s.work.find((w) => w.status === "dispatched");
  o.live.find((a) => a.pane_id === sent.pane).agent_status = "working";
  const r = await o.api("POST", "/api/meetings/m1/cancel");
  assert.equal(r.status, 200);
  const after = r.body.meetings[0];
  assert.deepEqual([after.status, after.cancelled], ["closed", true]);
  assert.deepEqual(r.body.work.map((w) => w.status).sort(), ["cancelled", "cancelled"]);
  assert.ok(o.calls.some((c) => c[1] === "send-keys" && c[2] === sent.pane && c[3] === "escape"));
  assert.equal(r.body.needsYou.filter((n) => n.meeting === "m1").length, 0);
});

test("calling a meeting opens no session and sends nothing: the user first picks each seat's AI, then starts it", async (t) => {
  const o = await setup(t);
  const called = await o.api("POST", "/api/meetings", { agenda: "x", repoIds: ["r1"] });
  assert.equal(called.status, 200);
  let s = await o.tick();
  s = await o.tick();
  const m = s.meetings[0];
  assert.equal(m.status, "gathering");
  assert.deepEqual(Object.keys(m.seats), ["host", "r1"]);
  assert.equal(m.seats.host.tool, "claude");
  assert.equal(o.calls.length, 0);
  assert.equal((await o.api("POST", "/api/meetings/m1/say", { to: "host", text: "hi" })).status, 400);

  const begun = await o.api("POST", "/api/meetings/m1/begin", { seats: { host: { tool: "codex", model: "gpt-6.1-sol", effort: "high" } } });
  assert.equal(begun.status, 200);
  await o.until("reports");
  const host = o.calls.find((c) => c[1] === "start" && c[2] === "host");
  assert.deepEqual([host[host.indexOf("--kind") + 1], host.includes("gpt-6.1-sol")], ["codex", true]);
  const head = o.calls.find((c) => c[1] === "start" && c[2] === "head-r1");
  assert.equal(head[head.indexOf("--kind") + 1], "claude");
});

test("a meeting called but not started can be cancelled without touching any session", async (t) => {
  const o = await setup(t);
  await o.api("POST", "/api/meetings", { agenda: "x", repoIds: ["r1"] });
  const r = await o.api("POST", "/api/meetings/m1/cancel");
  assert.deepEqual([r.body.meetings[0].status, r.body.meetings[0].cancelled], ["closed", true]);
  assert.equal(o.calls.length, 0);
});

test("the call-meeting form only calls the meeting: its seats are kept, nothing is opened or sent until the user starts it", async (t) => {
  const o = await setup(t);
  const r = await o.api("POST", "/api/meetings", { agenda: "x", repoIds: ["r1"], seats: { host: { tool: "codex", model: "", effort: "" }, r1: { tool: "claude", model: "", effort: "high" } } });
  assert.equal(r.status, 200);
  let s = await o.tick();
  s = await o.tick();
  assert.equal(s.meetings[0].status, "gathering");
  assert.equal(s.meetings[0].seats.r1.effort, "high");
  assert.equal(o.calls.length, 0);
  await o.api("POST", "/api/meetings/m1/begin", {});
  await o.until("reports");
  assert.equal(o.calls.find((c) => c[1] === "start" && c[2] === "host")[4], "codex");

  // A tool a repo does not allow is refused at once; an untrusted folder is refused when the user starts.
  const u = await setup(t, { trusted: false });
  assert.equal((await u.api("POST", "/api/meetings", { agenda: "x", repoIds: ["r1"], seats: { r1: { tool: "grok" } } })).status, 400);
  assert.equal((await u.api("POST", "/api/meetings", { agenda: "x", repoIds: ["r1"] })).status, 200);
  const refused = await u.api("POST", "/api/meetings/m1/begin", {});
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /信任/);
  assert.equal((await u.tick()).meetings[0].status, "gathering");
  assert.equal(u.calls.length, 0);
});

test("before the start the user can change who takes part and each seat's AI; after it, not", async (t) => {
  const o = await setup(t);
  await o.api("POST", "/api/meetings", { agenda: "x", repoIds: ["r1"] });
  let r = await o.api("POST", "/api/meetings/m1/setup", { repoIds: ["r1", "r2"], seats: { r2: { tool: "codex", model: "", effort: "low" } } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.meetings[0].repoIds, ["r1", "r2"]);
  assert.equal(r.body.meetings[0].seats.r2.effort, "low");
  r = await o.api("POST", "/api/meetings/m1/setup", { repoIds: ["r2"] });
  assert.deepEqual([r.body.meetings[0].repoIds, "r1" in r.body.meetings[0].seats], [["r2"], false]);
  assert.equal((await o.api("POST", "/api/meetings/m1/setup", { repoIds: [] })).status, 400);
  // A seat's AI is only a known tool, model and effort: they become the tool's command-line options.
  for (const seat of [{ tool: "codex", model: "--dangerously-bypass-approvals-and-sandbox" }, { tool: "codex", effort: "x --yolo" }, { tool: "sh" }]) {
    assert.equal((await o.api("POST", "/api/meetings/m1/setup", { seats: { host: seat } })).status, 400);
  }
  assert.equal(o.calls.length, 0);
  await o.api("POST", "/api/meetings/m1/begin", {});
  assert.equal((await o.api("POST", "/api/meetings/m1/setup", { repoIds: ["r1"] })).status, 400);
});

test("a meeting task that cannot go out yet does not hold up the meeting's other tasks", async (t) => {
  const o = await setup(t, { ready: (tool) => (tool === "codex" ? "Codex 未登入：在終端機執行 codex login" : null) });
  await o.meet({ agenda: "x", repoIds: ["r1"] });
  const s0 = await o.until("reports");
  const m = s0.meetings[0];
  await o.write(join(m.dir, "r1.report.md"), "ok");
  await o.until("draft");
  await o.write(join(m.dir, "plan.md"), "| 編號 | 部門 | 要做的事 | 先後 |\n|---|---|---|---|\n| 1 | 手機遊戲 | a | — |\n");
  await o.until("open");
  await o.api("POST", "/api/meetings/m1/finalize");
  await o.write(join(m.dir, "r1.tasks.md"), "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |\n|---|---|---|---|---|---|---|---|\n| 1 | 1 | a | 開發 | Codex | | | — |\n| 2 | 1 | b | 開發 | Claude | | | — |\n");
  await o.until("running");
  const s = await o.tick();
  assert.deepEqual(s.work.map((w) => [w.what, w.status]), [["a", "queued"], ["b", "dispatched"]]);
  assert.match(s.needsYou.find((n) => n.kind === "stuck")?.title ?? "", /未能派出.*Codex 未登入/);
});
