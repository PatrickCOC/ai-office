// A meeting: the chair and one head per repo agree on the work, the chair writes it down as one table, each head
// splits its own part into tasks. This module is the pure half: reading what the agents wrote, deciding what a task
// waits for, and wording what the office says to them. The office only carries messages; it never calls a model.
import { tableRows, visibleLines } from "../md.mjs";
import { EFFORTS, modelFor, MODELS, TOOL_NAME, toolFor, TOOLS } from "./state.mjs";

const numbers = (cell) => [...String(cell ?? "").matchAll(/\d+/g)].map((m) => Number(m[0]));
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const rowsOf = (text) => tableRows(visibleLines(text));

// The chair's table: | 編號 | 部門 | 要做的事 | 先後 |, and an optional "## 問題" for the user.
export function parsePlan(text, repos) {
  const items = [], errors = [];
  const rows = rowsOf(text);
  if (!rows.length) errors.push("找不到表格。表格要有「編號｜部門｜要做的事｜先後」四欄。");
  for (const { cells } of rows) {
    const no = Number(cells[0]);
    if (!Number.isInteger(no) || no < 1) { errors.push(`編號「${cells[0]}」不是數字`); continue; }
    if (items.some((i) => i.no === no)) { errors.push(`編號 ${no} 重複`); continue; }
    const repo = repos.find((r) => same(r.name, cells[1]) || same(r.id, cells[1]));
    if (!repo) { errors.push(`第 ${no} 項的部門「${cells[1]}」不在參加會議的部門內（${repos.map((r) => r.name).join("、")}）`); continue; }
    if (!String(cells[2] ?? "").trim()) { errors.push(`第 ${no} 項沒有寫要做的事`); continue; }
    items.push({ no, repoId: repo.id, text: cells[2].trim(), after: numbers(cells[3]) });
  }
  for (const i of items) for (const a of i.after) {
    if (a === i.no || !items.some((x) => x.no === a)) errors.push(`第 ${i.no} 項的「先後」寫了第 ${a} 項，但表內沒有這一項`);
  }
  const q = /^##\s*問題\s*$/m.exec(text);
  const question = q ? text.slice(q.index + q[0].length).split(/^#{1,6}\s/m)[0].trim() : "";
  return { items, question: /^(無|沒有|none)?[。.]?$/i.test(question) ? "" : question, errors };
}

// A head's split of its own lines: | 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |.
// Blank provider, model or effort follow the role's settings. items: every line of the plan.
export function parseSplit(text, { state, repo, items }) {
  const rows = [], errors = [];
  const mine = items.filter((i) => i.repoId === repo.id && !i.vetoed);
  const table = rowsOf(text);
  if (!table.length) errors.push("找不到表格。表格要有「編號｜來自總表｜任務｜角色｜Provider｜模型｜Effort｜先後」八欄。");
  for (const { cells } of table) {
    const no = Number(cells[0]);
    if (!Number.isInteger(no) || no < 1) { errors.push(`編號「${cells[0]}」不是數字`); continue; }
    if (rows.some((r) => r.no === no)) { errors.push(`編號 ${no} 重複`); continue; }
    const item = Number(cells[1]);
    if (!mine.some((i) => i.no === item)) { errors.push(`第 ${no} 行：總表第 ${cells[1]} 項不屬於你的部門，或已被否決。你的部門只有第 ${mine.map((i) => i.no).join("、")} 項`); continue; }
    const what = String(cells[2] ?? "").trim();
    if (!what) { errors.push(`第 ${no} 行沒有寫任務`); continue; }
    const role = state.roles.find((r) => same(r.name, cells[3] || "開發") || same(r.id, cells[3]));
    if (!role || !role.worker) { errors.push(`第 ${no} 行的角色「${cells[3]}」不能執行任務。可用：${state.roles.filter((r) => r.worker).map((r) => r.name).join("、")}`); continue; }
    let tool = toolFor(state, role.id, repo.id);
    if (String(cells[4] ?? "").trim()) {
      tool = TOOLS.find((t) => same(TOOL_NAME[t], cells[4]) || same(t, cells[4]));
      if (!tool || !repo.tools.includes(tool)) { errors.push(`第 ${no} 行的 provider「${cells[4]}」在這個 repo 不能用。可用：${repo.tools.map((t) => TOOL_NAME[t]).join("、")}`); continue; }
    }
    const model = String(cells[5] ?? "").trim() || modelFor(state, role.id, tool);
    if (model && !MODELS[tool].includes(model)) { errors.push(`第 ${no} 行：${TOOL_NAME[tool]} 沒有模型「${model}」。可用：${MODELS[tool].join("、")}`); continue; }
    const effort = String(cells[6] ?? "").trim();
    if (effort && !EFFORTS[tool].includes(effort)) { errors.push(`第 ${no} 行：${TOOL_NAME[tool]} 沒有 effort「${effort}」。可用：${EFFORTS[tool].join("、")}`); continue; }
    rows.push({ no, item, what, role: role.id, tool, model, effort, waits: numbers(cells[7]) });
  }
  for (const r of rows) for (const a of r.waits) {
    if (a === r.no || !rows.some((x) => x.no === a)) errors.push(`第 ${r.no} 行的「先後」寫了第 ${a} 行，但表內沒有這一行`);
  }
  return { rows, errors };
}

// A head's verdict on a delivered task: the first line says 驗收：通過 or 驗收：退回, the rest is why.
export function parseVerdict(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim());
  const first = lines.findIndex(Boolean);
  const m = first === -1 ? null : /驗收\s*[：:]\s*(通過|退回)/.exec(lines[first]);
  return { ok: m ? m[1] === "通過" : null, reason: m ? lines.slice(first + 1).join("\n").trim() : "" };
}

// Ids of the tasks this one still waits for: the rows before it in its own department's split, and every task of
// the plan lines its own line comes after, whichever department they belong to. items: the meeting's plan lines.
export function blockers(task, tasks, items) {
  const mine = tasks.filter((t) => t.meeting === task.meeting);
  const line = items.find((i) => i.no === task.item);
  return mine.filter((t) => t.id !== task.id && t.status !== "accepted" && (
    (t.repoId === task.repoId && (task.waits ?? []).includes(t.no)) || (line?.after ?? []).includes(t.item)
  )).map((t) => t.id);
}

const PLAN_HEAD = "| 編號 | 部門 | 要做的事 | 先後 |";
const SPLIT_HEAD = "| 編號 | 來自總表 | 任務 | 角色 | Provider | 模型 | Effort | 先後 |";
const done = "寫好後只需回覆「已寫好」，不用重複檔案的內容。";
// What the chair and the heads must not try to do themselves: reaching the other tools is the office's job.
const DISPATCH = "派工由辦公室負責：辦公室會按指定的 provider 自動開 pane 派出，你不用想怎樣聯絡其他工具。";

// What the office says to the chair and the heads at each step. m: { id, title, agenda, dir }.
export const prompts = {
  report: (m, repo) => [
    `你是「${repo.name}」這個部門（repo：${repo.path}）的主管。現在開會：「${m.title}」。`,
    "", `議題：${m.agenda}`, "",
    "請就這個議題回報你的部門：現況、能做甚麼、需要其他部門提供甚麼、有甚麼阻礙。只看需要看的檔案，簡短即可，十行以內。",
    `把回報寫到 ${m.dir}/${repo.id}.report.md。${done}`,
  ].join("\n"),

  draft: (m, repos, reports) => [
    `你是會議「${m.title}」的主持。`,
    "", `議題：${m.agenda}`, "",
    "各部門主管的回報：", "",
    ...repos.flatMap((r) => [`【${r.name}】`, reports[r.id] ?? "（沒有回報）", ""]),
    "請排出總表：每個部門要做甚麼、誰先誰後。每一項是一個部門可以獨立交付的成果，不要拆到個別任務，那是主管的工作。",
    DISPATCH,
    `寫到 ${m.dir}/plan.md，必須有這張表（「先後」填它要等哪幾項的編號，沒有就填 —）：`, "",
    PLAN_HEAD, "|---|---|---|---|", "",
    "部門名稱要和上面完全一樣。需要使用者決定的事，寫在表格之後的「## 問題」一節；沒有就寫「無」。",
    done,
  ].join("\n"),

  revise: (m, message, vetoed) => [
    `使用者在會議上說：${message}`,
    ...(vetoed.length ? ["", `使用者已否決：${vetoed.map((v) => `第 ${v.no} 項（${v.text}）`).join("、")}。這些不要再放進總表。`] : []),
    "", `請按此修訂 ${m.dir}/plan.md（同一個檔案、同一張表）。${done}`,
  ].join("\n"),

  ask: (m, repo, message) => [
    `使用者在會議上對你說：${message}`,
    "", `請回答，並更新你的回報：${m.dir}/${repo.id}.report.md。${done}`,
  ].join("\n"),

  split: (m, state, repo, items) => [
    `會議「${m.title}」已定案。你的部門「${repo.name}」負責總表內這幾項：`, "",
    ...items.map((i) => `第 ${i.no} 項：${i.text}`), "",
    "請把它們拆成可以各自交給一個人做的任務，並安排人手。你不寫程式：你只安排，之後驗收。",
    "驗收由你自己做：每個任務交回後，辦公室會把結果交給你檢查。不要把驗收或覆核寫成任務；只有需要另一個人審查程式碼時，才安排「審查」角色。",
    DISPATCH,
    `寫到 ${m.dir}/${repo.id}.tasks.md，必須有這張表（「先後」填它要等哪幾行的編號，沒有就填 —）：`, "",
    SPLIT_HEAD, "|---|---|---|---|---|---|---|---|", "",
    `角色：${state.roles.filter((r) => r.worker).map((r) => r.name).join("、")}。`,
    `Provider 和模型（這個 repo 可用的）：${repo.tools.map((t) => `${TOOL_NAME[t]}（${MODELS[t].join("、")}）`).join("；")}。`,
    "Effort：low、medium、high、xhigh。Provider、模型、Effort 可以留空，留空就用該角色的預設。簡單的任務用便宜的模型。",
    done,
  ].join("\n"),

  qa: (m, task, report) => [
    `任務 ${task.id}「${task.title}」已交回。原本的要求：`, "", task.what, "",
    "執行者的回報：", "", report || "（沒有回報）", "",
    "請驗收：自己檢查 repo 內的實際結果，不要只看回報。你不修改程式碼。",
    `把結論寫到 ${m.dir}/qa/${task.id}.md：第一行必須是「驗收：通過」或「驗收：退回」，之後寫你檢查了甚麼；退回的話寫清楚要改甚麼。${done}`,
  ].join("\n"),

  rework: (task, reason) => [`任務 ${task.id} 被主管退回，原因：`, "", reason || "（沒有寫原因）", "", "請修正，完成後簡短回報改了甚麼。"].join("\n"),

  summary: (m, lines) => [
    `會議「${m.title}」安排的工作已全部由各部門主管驗收：`, "", ...lines, "",
    `請向使用者寫一份簡短總結（完成了甚麼、有甚麼要留意），寫到 ${m.dir}/summary.md。${done}`,
  ].join("\n"),

  fix: (file, errors) => [`${file} 讀不到需要的內容：`, "", ...errors.map((e) => `- ${e}`), "", `請修正這個檔案。${done}`].join("\n"),
};
