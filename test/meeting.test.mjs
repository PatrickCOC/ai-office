import test from "node:test";
import assert from "node:assert/strict";
import { blockers, parsePlan, parseSplit, parseVerdict, prompts } from "../core/office/meeting.mjs";
import { addRepo, emptyState } from "../core/office/state.mjs";

const office = () => {
  let s = emptyState();
  s = addRepo(s, { path: "E:/work/mobile-game", name: "手機遊戲", tools: ["claude", "codex"] });
  s = addRepo(s, { path: "E:/work/website", name: "官方網站" });
  return s;
};

const PLAN = `# 總表

| 編號 | 部門 | 要做的事 | 先後 |
|---|---|---|---|
| 1 | 手機遊戲 | 提供玩家進度資料 | — |
| 2 | 官方網站 | 登入後顯示遊戲進度 | 1 |
| 3 | 手機遊戲 | 第二章地圖：鋪好路線 | 1 |

## 問題

登入頁要不要保留社交帳號登入？
`;

test("parsePlan reads each line of the table: its number, department and what it waits for", () => {
  const r = parsePlan(PLAN, office().repos);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.items, [
    { no: 1, repoId: "r1", text: "提供玩家進度資料", after: [] },
    { no: 2, repoId: "r2", text: "登入後顯示遊戲進度", after: [1] },
    { no: 3, repoId: "r1", text: "第二章地圖：鋪好路線", after: [1] },
  ]);
  assert.equal(r.question, "登入頁要不要保留社交帳號登入？");
});

test("parsePlan treats 無 under 問題 as no question, and a missing section too", () => {
  assert.equal(parsePlan(PLAN.replace("登入頁要不要保留社交帳號登入？", "無"), office().repos).question, "");
  assert.equal(parsePlan(PLAN.split("## 問題")[0], office().repos).question, "");
});

test("parsePlan reports an unknown department, a repeated number, a missing prerequisite and an empty table", () => {
  const bad = PLAN.replace("| 2 | 官方網站 |", "| 2 | 行銷部 |").replace("| 3 | 手機遊戲 | 第二章地圖：鋪好路線 | 1 |", "| 1 | 手機遊戲 | 重複 | — |\n| 4 | 手機遊戲 | 另一項 | 9 |");
  const errors = parsePlan(bad, office().repos).errors.join("\n");
  for (const part of ["行銷部", "編號 1 重複", "9"]) assert.ok(errors.includes(part), `errors should mention: ${part}\n${errors}`);
  assert.match(parsePlan("# 總表\n沒有表格", office().repos).errors[0], /找不到表格/);
});

const SPLIT = `| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |
|---|---|---|---|---|---|---|---|
| 1 | 1 | 進度資料的對外介面 | 開發 | Codex | gpt-6.1-sol | medium | — |
| 2 | 1 | 進度資料的測試資料 | 開發 | Claude | haiku | low | 1 |
| 3 | 3 | 村莊到礦洞的路線 | 開發 |  |  |  | 1、2 |
`;
const ITEMS = [{ no: 1, repoId: "r1", text: "a", after: [] }, { no: 2, repoId: "r2", text: "b", after: [1] }, { no: 3, repoId: "r1", text: "c", after: [1] }];

test("parseSplit reads the head's tasks with who does each, and fills blanks from the role's settings", () => {
  const s = office();
  const r = parseSplit(SPLIT, { state: s, repo: s.repos[0], items: ITEMS });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.rows, [
    { no: 1, item: 1, what: "進度資料的對外介面", role: "dev", tool: "codex", model: "gpt-6.1-sol", effort: "medium", waits: [] },
    { no: 2, item: 1, what: "進度資料的測試資料", role: "dev", tool: "claude", model: "haiku", effort: "low", waits: [1] },
    { no: 3, item: 3, what: "村莊到礦洞的路線", role: "dev", tool: "codex", model: "gpt-6.1-sol", effort: "", waits: [1, 2] },
  ]);
});

test("parseSplit refuses what the head may not arrange", () => {
  const s = office();
  const bad = [
    "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |", "|---|---|---|---|---|---|---|---|",
    "| 1 | 2 | 別的部門的事 | 開發 | | | | — |",
    "| 2 | 1 | 自己來 | 部門主管 | | | | — |",
    "| 3 | 1 | 不允許的工具 | 開發 | Grok | | | — |",
    "| 4 | 1 | 不存在的模型 | 開發 | Claude | gpt-6-luna | | — |",
    "| 5 | 1 | 等一個不存在的行 | 開發 | | | | 7 |",
  ].join("\n");
  const errors = parseSplit(bad, { state: s, repo: s.repos[0], items: ITEMS }).errors.join("\n");
  for (const part of ["總表第 2 項不屬於", "部門主管", "Grok", "gpt-6-luna", "7"]) assert.ok(errors.includes(part), `errors should mention: ${part}\n${errors}`);
});

test("parseVerdict reads the first line as pass or return, with the reason after it", () => {
  assert.deepEqual(parseVerdict("驗收：通過\n跑了 4 項檢查，全部通過。"), { ok: true, reason: "跑了 4 項檢查，全部通過。" });
  assert.deepEqual(parseVerdict("\n驗收: 退回\n玩家沒有存檔時會出錯。\n請補上。"), { ok: false, reason: "玩家沒有存檔時會出錯。\n請補上。" });
  assert.equal(parseVerdict("看起來不錯").ok, null);
});

const TASKS = [
  { id: "t1", meeting: "m1", repoId: "r1", item: 1, no: 1, waits: [], status: "accepted" },
  { id: "t2", meeting: "m1", repoId: "r1", item: 1, no: 2, waits: [1], status: "dispatched" },
  { id: "t3", meeting: "m1", repoId: "r1", item: 3, no: 3, waits: [1, 2], status: "queued" },
  { id: "t4", meeting: "m1", repoId: "r2", item: 2, no: 1, waits: [], status: "queued" },
  { id: "t5", meeting: "m2", repoId: "r1", item: 1, no: 1, waits: [], status: "queued" },
];

test("a task waits for the tasks before it in its own department", () => {
  assert.deepEqual(blockers(TASKS[2], TASKS, ITEMS), ["t2"]);
});

test("a task also waits for every task of the lines its own line comes after, in any department", () => {
  assert.deepEqual(blockers(TASKS[3], TASKS, ITEMS), ["t2"]);
  const done = TASKS.map((t) => (t.id === "t2" ? { ...t, status: "accepted" } : t));
  assert.deepEqual(blockers(done[3], done, ITEMS), []);
});

test("tasks of another meeting never block", () => {
  assert.deepEqual(blockers(TASKS[4], TASKS, ITEMS), []);
});

test("the prompts name the file to write and keep the head out of the code", () => {
  const s = office();
  const m = { id: "m1", title: "十二月版本", agenda: "出新版本", dir: "E:/office/data/meetings/m1" };
  assert.match(prompts.report(m, s.repos[0]), /出新版本[\s\S]*E:\/office\/data\/meetings\/m1\/r1\.report\.md/);
  const draft = prompts.draft(m, s.repos, { r1: "存檔已有進度", r2: "要等格式" });
  for (const part of ["手機遊戲", "存檔已有進度", "官方網站", "要等格式", "E:/office/data/meetings/m1/plan.md", "| 編號 | 部門 | 要做的事 | 先後 |", "## 問題"]) assert.ok(draft.includes(part), part);
  const split = prompts.split(m, s, s.repos[0], ITEMS.filter((i) => i.repoId === "r1"));
  for (const part of ["第 1 項", "第 3 項", "r1.tasks.md", "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |", "你不寫程式", "Claude", "Codex"]) assert.ok(split.includes(part), part);
  assert.doesNotMatch(split, /Grok/); // the repo does not allow it
  const qa = prompts.qa(m, { id: "t5", title: "進度資料的對外介面", what: "做介面" }, "改了 api.gd，測試通過");
  for (const part of ["t5", "改了 api.gd，測試通過", "qa/t5.md", "驗收：通過", "驗收：退回"]) assert.ok(qa.includes(part), part);
  assert.match(prompts.revise(m, "報表這個月不做", [{ no: 3, text: "第二章地圖" }]), /報表這個月不做[\s\S]*第 3 項[\s\S]*plan\.md/);
  assert.match(prompts.fix("E:/x/plan.md", ["編號 1 重複"]), /E:\/x\/plan\.md[\s\S]*編號 1 重複/);
});

test("the chair and the heads are told that the office does the dispatching, and heads that they check work themselves", () => {
  const s = office();
  const m = { id: "m1", title: "t", agenda: "a", dir: "E:/x" };
  const draft = prompts.draft(m, s.repos, {});
  assert.match(draft, /辦公室會按.*provider.*派出/);
  const split = prompts.split(m, s, s.repos[0], [{ no: 1, text: "x" }]);
  assert.match(split, /驗收由你自己做/);
  assert.match(split, /不要把驗收.*寫成任務/);
  assert.match(split, /辦公室會按.*provider.*派出/);
});
