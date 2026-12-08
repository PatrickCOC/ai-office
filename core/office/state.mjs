// The office's own data: repos, roles and tasks. Pure functions: each takes a state and returns a new one.
// The server keeps the state in data/office.json.
import { HEADLESS_TOOLS } from "./headless.mjs";

export const TOOLS = ["claude", "codex", "grok", "antigravity"];
export const TOOL_NAME = { claude: "Claude", codex: "Codex", grok: "Grok", antigravity: "Antigravity" };
export const AFTER_LABEL = { review: "審查", qa: "測試", accept: "由使用者驗收" };
export const PERMISSIONS = ["commit", "push", "install"];
export const PERMISSION_LABEL = { commit: "commit", push: "push", install: "安裝套件" };

// The models each tool can be started on (its --model value). "" means the tool's own default.
// Claude takes aliases; Grok and Antigravity are as their CLIs list them; Codex as the owner's team profile names them.
export const MODELS = {
  claude: ["fable", "opus", "sonnet", "haiku"],
  codex: ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna"],
  grok: ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"],
  antigravity: [
    "gemini-4-neon-high", "gemini-4-neon-medium", "gemini-4-neon-low",
    "gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-carbon-low",
    "gemini-4-neon-xhigh", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low",
    "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon",
    "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high",
  ],
};
// How heavy a model each kind of work deserves, and which model that is per tool. Planning and review get the
// strong one, testing the cheap one. Antigravity has no entry: which of its models is the cheap one is not known
// here, so it starts on its own default.
const TIER = { host: "strong", head: "workhorse", review: "strong", dev: "workhorse", research: "workhorse", qa: "cheap" };
const BY_TIER = {
  claude: { strong: "opus", workhorse: "sonnet", cheap: "haiku" },
  codex: { strong: "gpt-6-astra", workhorse: "gpt-6.1-sol", cheap: "gpt-6-luna" },
  grok: { strong: "grok-4.7", workhorse: "grok-4.7", cheap: "grok-4.6" },
};
export const defaultModel = (roleId, tool) => BY_TIER[tool]?.[TIER[roleId] ?? "workhorse"] ?? "";
const checkModel = (tool, model) => {
  if (model !== "" && !MODELS[tool]?.includes(model)) throw new Error(`${TOOL_NAME[tool] ?? tool} 沒有模型 ${model}`);
  return model;
};

// The reasoning-effort levels each tool accepts. "" means the tool's own default.
export const EFFORTS = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh", "max", "ultra"],
  grok: ["low", "medium", "high", "xhigh"],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
};
const checkEffort = (tool, effort) => {
  if (effort !== "" && !EFFORTS[tool]?.includes(effort)) throw new Error(`${TOOL_NAME[tool] ?? tool} 沒有 effort ${effort}`);
  return effort;
};

// Skills that suit each built-in role, in the order they are suggested.
const ROLE_SKILLS = {
  host: ["writing-plans", "dispatching-parallel-agents"],
  head: ["verification-before-completion", "code-review", "requesting-code-review"],
  dev: ["test-driven-development", "systematic-debugging", "verification-before-completion", "finishing-a-development-branch", "receiving-code-review"],
  review: ["code-review", "security-review", "requesting-code-review"],
  qa: ["verification-before-completion", "browser-use", "systematic-debugging"],
  research: ["deep-research"],
};

export function emptyState() {
  // worker: a role that carries out tasks. The chair and the department heads arrange and check; they never do.
  const role = (id, name, desc, tool, skills, worker = true) => ({ id, name, desc, tool, model: defaultModel(id, tool), effort: "", skills, worker, avatar: AVATAR[id] ?? 1, ...(worker ? { run: "pane", access: ACCESS_DEFAULT[id] ?? "read" } : {}) });
  return {
    version: 1,
    seq: { repo: 0, task: 0, group: 0, meeting: 0 },
    repos: [],
    roles: [
      role("host", "主持", "主持會議：收集各部門的回報，排出總表，最後向使用者總結。全辦公室只有一個。", "claude", ["writing-plans"], false),
      role("head", "部門主管", "每個 repo 一個，常駐。把總表內自己部門的部分拆成任務、安排人手、驗收。不寫程式。", "claude", ["verification-before-completion"], false),
      role("dev", "開發", "在任務的範圍內實作和修正，交回報告。", "codex", ["test-driven-development", "systematic-debugging"]),
      role("review", "審查", "只讀地審查改動，指出問題。不改檔案。", "codex", ["code-review"]),
      role("qa", "測試", "執行檢查，重現問題，核實修正。不改原始碼。", "claude", ["verification-before-completion"]),
      role("research", "研究", "查資料、比較方案，交回附來源的建議。不改 repo。", "claude", []),
    ],
    defaults: { after: ["review", "qa", "accept"], allow: ["commit"] },
    tasks: [],
    meetings: [],
    sessions: { host: null, heads: {} },
  };
}

// Brings data saved by an earlier version up to date.
// Each role's look in the pixel office: one of the 20 premade characters (LimeZu Modern Interiors). Sessions with no
// role (the user's own) are drawn from the others.
export const AVATARS = 20;
// How a worker role's tasks run: in a Herdr pane, or headless (the tool's non-interactive mode, see headless.mjs),
// and what a headless run may do. The chair and the heads always run in a pane.
export const RUNS = ["pane", "headless"];
export const ACCESS_LEVELS = ["read", "edit", "all"];
// Each task has its own way of running, shown and chosen on the task: its role's way when it is opened, then the
// user's. Only some tools can run headless; a task on any other tool runs in a pane. A task saved before tasks had
// their own way (no run) follows its role.
export const canHeadless = (tool) => HEADLESS_TOOLS.includes(tool);
export const runOf = (state, t) => {
  const role = state.roles.find((r) => r.id === t.role);
  const run = t.run ?? role?.run ?? "pane";
  return { run: run === "headless" && canHeadless(t.tool) && !t.meeting ? "headless" : "pane", access: t.access ?? role?.access ?? "read" };
};
function checkRun(run, tool) {
  if (!RUNS.includes(run)) throw new Error(`執行方式要是 ${RUNS.join("、")} 其中之一`);
  if (run === "headless" && !canHeadless(tool)) throw new Error(`${TOOL_NAME[tool] ?? tool} 還不能 headless 執行，請選 Herdr pane`);
  return run;
}
function checkAccess(access) {
  if (!ACCESS_LEVELS.includes(access)) throw new Error(`權限要是 ${ACCESS_LEVELS.join("、")} 其中之一`);
  return access;
}
const ACCESS_DEFAULT = { dev: "edit" };
const AVATAR = { host: 1, head: 2, dev: 3, review: 4, qa: 5, research: 6 };

export function migrate(state) {
  const fresh = emptyState().roles;
  const old = state.roles.map((r) => ({ ...r, model: r.model ?? defaultModel(r.id, r.tool), effort: r.effort ?? "" }));
  // The earlier Team lead becomes the chair, keeping the tool, model and skills chosen for it.
  const lead = old.find((r) => r.id === "lead");
  const roles = fresh.map((f) => {
    const kept = old.find((r) => r.id === f.id) ?? (f.id === "host" ? lead : null);
    return kept ? { ...f, tool: kept.tool, model: kept.model, effort: kept.effort, skills: kept.skills, avatar: kept.avatar ?? f.avatar, ...(f.worker ? { run: kept.run ?? f.run, access: kept.access ?? f.access } : {}) } : f;
  }).concat(old.filter((r) => r.id !== "lead" && !fresh.some((f) => f.id === r.id)).map((r) => ({ ...r, worker: r.worker ?? true, run: r.run ?? "pane", access: r.access ?? "read" })));
  const roleModel = (t) => { const r = roles.find((x) => x.id === t.role); return r && r.tool === t.tool ? r.model : defaultModel(t.role, t.tool); };
  const tasks = state.tasks.map((t) => (t.role === "lead" ? { ...t, role: "dev" } : t)).map((t) => ({ ...t, model: t.model ?? roleModel(t), effort: t.effort ?? "", reuse: t.reuse ?? false, idlePane: t.idlePane ?? null }))
    // From before runs had ids: the run gets one, so the page can name it; a session borrowed then has no reliable
    // starting point for what the task used.
    .map((t) => (t.headless && !t.headless.run ? { ...t, runs: t.runs ?? 1, headless: { ...t.headless, run: `${t.id}-1` } } : t))
    .map((t) => (t.reused && t.status === "dispatched" && t.usedBefore == null && t.usedUnknown === undefined ? { ...t, usedUnknown: true } : t));
  return { ...state, roles, tasks, meetings: state.meetings ?? [], sessions: state.sessions ?? { host: null, heads: {} }, seq: { meeting: 0, ...state.seq } };
}

export const normPath = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
const samePath = (a, b) => normPath(a).toLowerCase() === normPath(b).toLowerCase();
const folderOf = (p) => normPath(p).split("/").pop() || "";
const cleanList = (xs) => [...new Set((xs ?? []).map((x) => String(x).trim()).filter(Boolean))];
const cleanTools = (xs) => { const t = cleanList(xs).filter((x) => TOOLS.includes(x)); return t.length ? t : [...TOOLS]; };

const find = (list, id, what) => {
  const x = list.find((e) => e.id === id);
  if (!x) throw new Error(`找不到${what} ${id}`);
  return x;
};
const replace = (list, id, fn) => list.map((e) => (e.id === id ? fn(e) : e));

export function addRepo(state, { path, name, tags, tools }) {
  const p = normPath(path);
  if (!p) throw new Error("請填寫 repo 路徑");
  if (state.repos.some((r) => samePath(r.path, p))) throw new Error(`這個 repo 已經加入：${p}`);
  const n = state.seq.repo + 1;
  const repo = { id: `r${n}`, path: p, name: String(name ?? "").trim() || folderOf(p), tags: cleanList(tags), tools: cleanTools(tools) };
  return { ...state, seq: { ...state.seq, repo: n }, repos: [...state.repos, repo] };
}

export function updateRepo(state, id, patch) {
  find(state.repos, id, " repo");
  return {
    ...state,
    repos: replace(state.repos, id, (r) => ({
      ...r,
      name: patch.name !== undefined ? String(patch.name).trim() || r.name : r.name,
      tags: patch.tags !== undefined ? cleanList(patch.tags) : r.tags,
      tools: patch.tools !== undefined ? cleanTools(patch.tools) : r.tools,
    })),
  };
}

// A repo with work still out (a session or a headless run on it, or a delivery waiting to be checked) stays: its room
// is where that work is seen and stopped.
export function removeRepo(state, id) {
  find(state.repos, id, " repo");
  const busy = state.tasks.filter((t) => t.repoId === id && ["dispatched", "delivered", "escalated"].includes(t.status));
  if (busy.length) throw new Error(`這個部門還有進行中的任務：${busy.map((t) => t.id).join("、")}，先完成、驗收或停止它們`);
  return { ...state, repos: state.repos.filter((r) => r.id !== id) };
}

// A worker role of the user's own. It gets a character no other role uses, and can be removed again.
export function addRole(state, { name, desc = "", tool = "claude" } = {}) {
  const n = String(name ?? "").trim();
  if (!n) throw new Error("請填寫角色名稱");
  if (state.roles.some((r) => r.name === n)) throw new Error(`已經有「${n}」這個角色`);
  if (!TOOLS.includes(tool)) throw new Error(`不認識的工具 ${tool}`);
  let k = 1;
  while (state.roles.some((r) => r.id === `custom-${k}`)) k++;
  const used = new Set(state.roles.map((r) => r.avatar));
  const avatar = Array.from({ length: AVATARS }, (_, i) => i + 1).find((x) => !used.has(x)) ?? 1;
  const role = { id: `custom-${k}`, name: n, desc: String(desc).trim(), tool, model: defaultModel("dev", tool), effort: "", skills: [], worker: true, avatar, custom: true, run: "pane", access: "read" };
  return { ...state, roles: [...state.roles, role] };
}

export function removeRole(state, id) {
  const r = find(state.roles, id, "角色");
  if (!r.custom) throw new Error("內置的角色不能刪除");
  const busy = state.tasks.filter((t) => t.role === id && !["accepted", "cancelled", "closed"].includes(t.status));
  if (busy.length) throw new Error(`還有任務用這個角色：${busy.map((t) => t.id).join("、")}`);
  return { ...state, roles: state.roles.filter((x) => x.id !== id) };
}

// patch: { tool, model, effort, skills }. A new tool brings its own model for this kind of work unless one is
// given, and keeps the effort only if it has that level.
export function updateRole(state, id, patch) {
  const r = find(state.roles, id, "角色");
  if (patch.tool !== undefined && !TOOLS.includes(patch.tool)) throw new Error(`不認識的工具 ${patch.tool}`);
  const tool = patch.tool ?? r.tool;
  const model = patch.model !== undefined ? checkModel(tool, patch.model) : tool !== r.tool ? defaultModel(id, tool) : r.model;
  const effort = patch.effort !== undefined ? checkEffort(tool, patch.effort) : EFFORTS[tool]?.includes(r.effort) ? r.effort : "";
  if (patch.avatar !== undefined && !(Number.isInteger(patch.avatar) && patch.avatar >= 1 && patch.avatar <= AVATARS)) throw new Error(`角色造型要在 1 到 ${AVATARS} 之間`);
  const avatar = patch.avatar ?? r.avatar;
  if (patch.run !== undefined && (!r.worker || !RUNS.includes(patch.run))) throw new Error(`執行方式要是 ${RUNS.join(" 或 ")}，而且只有人手角色可以改`);
  if (patch.access !== undefined && (!r.worker || !ACCESS_LEVELS.includes(patch.access))) throw new Error(`權限要是 ${ACCESS_LEVELS.join("、")} 其中之一`);
  const run = patch.run ?? r.run, access = patch.access ?? r.access;
  return { ...state, roles: replace(state.roles, id, () => ({ ...r, tool, model, effort, avatar, ...(r.worker ? { run, access } : {}), skills: patch.skills !== undefined ? cleanList(patch.skills) : r.skills })) };
}

// The role's default tool, or the first tool the repo allows when that one is not allowed there.
export function toolFor(state, roleId, repoId) {
  const role = find(state.roles, roleId, "角色");
  const repo = repoId ? find(state.repos, repoId, " repo") : null;
  return !repo || repo.tools.includes(role.tool) ? role.tool : repo.tools[0];
}

// The role's own model when the task runs on the role's tool; otherwise that tool's model for this kind of work.
export function modelFor(state, roleId, tool) {
  const role = find(state.roles, roleId, "角色");
  return role.tool === tool ? role.model : defaultModel(roleId, tool);
}

// The role's own effort when the task runs on the role's tool; otherwise the tool's default.
export function effortFor(state, roleId, tool) {
  const role = find(state.roles, roleId, "角色");
  return role.tool === tool ? role.effort ?? "" : "";
}

const titleOf = (what) => { const line = what.trim().split(/\r?\n/)[0].trim(); return line.length > 60 ? `${line.slice(0, 59)}…` : line; };

// inputs: [{ what, repos: [repo id], role, tool, model, effort, reuse, idlePane, immediate }]. A task for several repos becomes one step per
// repo. reuse: send it to a session that is already open and idle instead of starting a new one; idlePane: which one
// (only for a task for one repo).
// tool (the provider), model, effort: omitted to follow the role. Returns { state, created: [{ id, immediate }] }; the caller dispatches the
// immediate ones.
export function openTasks(state, inputs, { now }) {
  const seq = { ...state.seq };
  const tasks = [], created = [];
  for (const input of inputs) {
    const what = String(input.what ?? "").trim();
    if (!what) throw new Error("每個任務都要填「要做甚麼」");
    const picked = find(state.roles, input.role || "dev", "角色");
    if (!picked.worker) throw new Error(`「${picked.name}」不執行任務，請選開發、審查、測試或研究`);
    const role = picked.id;
    const repoIds = cleanList(input.repos);
    for (const id of repoIds) find(state.repos, id, " repo");
    // A session the user picked lives in one repo: a task for several cannot name one.
    const idlePane = input.reuse && input.idlePane ? String(input.idlePane) : null;
    if (idlePane && repoIds.length !== 1) throw new Error("選了某個閒置 session 的任務只能派給一個部門");
    const targets = repoIds.length ? repoIds : [null];
    const group = targets.length > 1 ? `g${++seq.group}` : null;
    targets.forEach((repoId, i) => {
      const id = `t${++seq.task}`;
      let tool = toolFor(state, role, repoId);
      if (input.tool) {
        const repo = repoId ? find(state.repos, repoId, " repo") : null;
        if (!TOOLS.includes(input.tool) || (repo && !repo.tools.includes(input.tool))) throw new Error(`${repo ? `「${repo.name}」` : ""}不能用 ${TOOL_NAME[input.tool] ?? input.tool}`);
        tool = input.tool;
      }
      const model = input.model == null ? modelFor(state, role, tool) : checkModel(tool, input.model);
      const effort = input.effort == null ? effortFor(state, role, tool) : checkEffort(tool, input.effort);
      // Its way of running: as asked, else its role's (headless only where the tool can).
      const run = input.run == null ? (picked.run === "headless" && canHeadless(tool) ? "headless" : "pane") : checkRun(input.run, tool);
      const access = input.access == null ? picked.access ?? "read" : checkAccess(input.access);
      tasks.push({
        id, what, title: titleOf(what), repoId, role, tool, model, effort, run, access, reuse: run === "pane" && Boolean(input.reuse), idlePane: run === "pane" ? idlePane : null, status: "queued", start: { type: "now" },
        group, step: i + 1, steps: targets.length, createdAt: now, after: [...state.defaults.after], allow: [...state.defaults.allow],
      });
      created.push({ id, immediate: Boolean(input.immediate) && repoId !== null });
    });
  }
  return { state: { ...state, seq, tasks: [...state.tasks, ...tasks] }, created };
}

export function updateTask(state, id, patch) {
  const t = find(state.tasks, id, "任務");
  if (t.status !== "queued") throw new Error(`任務 ${id} 已經派出，不能再更改`);
  const next = { ...t };
  if (patch.repoId !== undefined) next.repoId = patch.repoId ? find(state.repos, patch.repoId, " repo").id : null;
  if (patch.role !== undefined) next.role = find(state.roles, patch.role, "角色").id;
  if (patch.start !== undefined) {
    if (patch.start.type === "after") { find(state.tasks, patch.start.task, "任務"); next.start = { type: "after", task: patch.start.task }; }
    else next.start = { type: "now" };
  }
  if (patch.tool !== undefined) {
    if (!TOOLS.includes(patch.tool)) throw new Error(`不認識的工具 ${patch.tool}`);
    next.tool = patch.tool;
  } else if (patch.repoId !== undefined || patch.role !== undefined) next.tool = toolFor(state, next.role, next.repoId);
  // Its way of running: as asked; with another role, that role's; on a tool that cannot run headless, a pane.
  const role = state.roles.find((r) => r.id === next.role);
  if (patch.run !== undefined) next.run = checkRun(patch.run, next.tool);
  else if (patch.role !== undefined && next.role !== t.role) next.run = role?.run === "headless" && canHeadless(next.tool) ? "headless" : "pane";
  else if (next.run === "headless" && !canHeadless(next.tool)) next.run = "pane";
  if (patch.access !== undefined) next.access = checkAccess(patch.access);
  else if (patch.role !== undefined && next.role !== t.role) next.access = role?.access ?? "read";
  if (patch.reuse !== undefined) next.reuse = Boolean(patch.reuse);
  // A headless run starts the tool's own program: there is no session to reuse.
  if (next.run === "headless") next.reuse = false;
  // The session picked for it: as asked; forgotten when the task no longer goes to an idle session of that provider in that repo.
  if (patch.idlePane !== undefined) next.idlePane = patch.idlePane ? String(patch.idlePane) : null;
  if (!next.reuse || next.tool !== t.tool || next.repoId !== t.repoId) next.idlePane = null;
  // A quota hold, and the user's word to send anyway, were about the tool it had: another tool is weighed afresh.
  if (next.tool !== t.tool) { next.quotaHeld = null; next.sendAnyway = false; }
  // A chosen model or effort stays while the tool and role stay; otherwise the task follows its role again.
  const moved = next.tool !== t.tool || next.role !== t.role;
  if (patch.model !== undefined) next.model = checkModel(next.tool, patch.model);
  else if (moved) next.model = modelFor(state, next.role, next.tool);
  if (patch.effort !== undefined) next.effort = checkEffort(next.tool, patch.effort);
  else if (moved) next.effort = effortFor(state, next.role, next.tool);
  return { ...state, tasks: replace(state.tasks, id, () => next) };
}

export function removeTask(state, id) {
  const t = find(state.tasks, id, "任務");
  if (t.status !== "queued" && t.status !== "scheduled") throw new Error(`任務 ${id} 已經派出，不能刪除`);
  return { ...state, tasks: state.tasks.filter((x) => x.id !== id) };
}

// The user asked for it to go out, but it starts after another task: held until that one is finished.
export function scheduleTask(state, id) {
  find(state.tasks, id, "任務");
  return { ...state, tasks: replace(state.tasks, id, (t) => ({ ...t, status: "scheduled" })) };
}

// reused: it went to a session that was already open, so the tool and model shown are that session's own.
// prevLabel: the label an existing session had before, to give back when the task is accepted.
// Going out to a pane ends anything left from an earlier headless run, and uses up a quota hold and its release.
export function markDispatched(state, id, { pane, agent, at, reused = false, prevLabel = null }) {
  find(state.tasks, id, "任務");
  return { ...state, tasks: replace(state.tasks, id, (t) => ({ ...t, status: "dispatched", pane, agent, reused, prevLabel, dispatchedAt: at, headless: null, quotaHeld: null, sendAnyway: false })) };
}

export function acceptTask(state, id, at) {
  find(state.tasks, id, "任務");
  return { ...state, tasks: replace(state.tasks, id, (t) => ({ ...t, status: "accepted", acceptedAt: at })) };
}

// Scheduled tasks whose turn has come: the task they wait for is accepted, or has finished and needs no acceptance.
// finished: ids of dispatched tasks whose agent has stopped working.
export function dueTasks(state, finished) {
  return state.tasks.filter((t) => {
    if (t.status !== "scheduled") return false;
    if (t.quotaHeld && !t.sendAnyway) return false; // held for its tool's quota: the user decides
    const dep = state.tasks.find((x) => x.id === t.start?.task);
    if (!dep) return true; // the task it waited for was removed
    return dep.status === "accepted" || (dep.status === "dispatched" && finished.includes(dep.id) && !dep.after.includes("accept"));
  }).map((t) => t.id);
}

// Installed skills that fit the role and are not on it yet. Roles the user added get no suggestions.
export function recommendSkills(role, installed) {
  return (ROLE_SKILLS[role.id] ?? []).filter((s) => installed.includes(s) && !role.skills.includes(s));
}

