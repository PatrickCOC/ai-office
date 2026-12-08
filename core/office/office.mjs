// What the office page shows: the office's own state joined with what Herdr reports right now. Pure.
import { blockers } from "./meeting.mjs";
import { paneCloseError } from "./panes.mjs";
import { EFFORTS, MODELS, normPath, TOOL_NAME, TOOLS, canHeadless, runOf } from "./state.mjs";

const HERDR_TOOL = { claude: "Claude", codex: "Codex", grok: "Grok", agy: "Antigravity", gemini: "Gemini", cursor: "Cursor" };
const LABEL = { working: "工作中", blocked: "等你確認", done: "已完成", idle: "閒置", unknown: "狀態不明" };
// Right after a task is sent, its agent still shows the state it had before: not working yet is not finished.
const SETTLE_MS = 20_000;
const key = (p) => normPath(p).toLowerCase();
const inside = (dir, path) => path === dir || path.startsWith(`${dir}/`);
const minutes = (from, now) => Math.max(0, Math.floor((now - from) / 60_000));
const effortChoices = (tool) => [{ value: "", label: "工具預設" }, ...(EFFORTS[tool] ?? []).map((e) => ({ value: e, label: e }))];
const modelChoices = (tool) => [{ value: "", label: "工具預設" }, ...(MODELS[tool] ?? []).map((m) => ({ value: m, label: m }))];

function titleOf(a, folder) {
  const raw = String(a.terminal_title_stripped ?? "").trim();
  const cut = raw.endsWith(` | ${folder}`) ? raw.slice(0, -folder.length - 3).trim() : raw;
  return cut === folder ? "" : cut;
}

// seen: Map<pane, { status, since }> from core/board.mjs `track`, as it was before this poll.
// A blocked pane showing this is Claude asking whether to trust a folder it has not opened before.
const TRUST = /trust (the files in )?this folder|trust this folder/i;

// screens: Map<pane, text on screen>, read for blocked panes only.
// How long each pane has been in its present state: { status, since } by pane id, kept while the status holds.
export function track(seen, agents, now) {
  const next = new Map();
  for (const a of agents) {
    const old = seen.get(a.pane_id);
    next.set(a.pane_id, old && old.status === a.agent_status ? old : { status: a.agent_status, since: now });
  }
  return next;
}

export function officeView(state, { agents, workspaces, now, seen, settleMs = SETTLE_MS, screens = new Map() }) {
  const roleName = (id) => state.roles.find((r) => r.id === id)?.name ?? id;
  const repoName = (id) => state.repos.find((r) => r.id === id)?.name ?? "";
  // A session stays tied to its task while the task is out, being checked by the head, or waiting for the user.
  const byPane = new Map(state.tasks.filter((t) => ["dispatched", "delivered", "escalated"].includes(t.status) && t.pane).map((t) => [t.pane, t]));
  const repos = state.repos.map((r) => ({ ...r, key: key(r.path) })).sort((a, b) => b.key.length - a.key.length); // deepest first
  // The resident sessions: the chair, and one head per repo. They arrange and check; they are not on a task.
  const hostPane = state.sessions?.host?.pane ?? null;
  const headOf = new Map(Object.entries(state.sessions?.heads ?? {}).filter(([, s]) => s).map(([repoId, s]) => [s.pane, repoId]));
  const meetingTasks = (state.tasks ?? []).filter((t) => t.meeting);
  const supervising = (repoId) => {
    const mine = meetingTasks.filter((t) => t.repoId === repoId && t.status !== "accepted" && t.status !== "cancelled");
    const checking = mine.filter((t) => t.status === "delivered").map((t) => t.id);
    return mine.length ? `監管 ${mine.length} 個任務${checking.length ? `，正在驗收 ${checking.join("、")}` : ""}` : "沒有進行中的任務";
  };

  const rows = agents.map((a) => {
    const cwd = key(a.cwd ?? "");
    const status = a.agent_status in LABEL ? a.agent_status : "unknown";
    const folder = normPath(a.cwd ?? "").split("/").pop() || "";
    const task = byPane.get(a.pane_id) ?? null;
    const was = seen.get(a.pane_id);
    const isHost = a.pane_id === hostPane, headRepo = headOf.get(a.pane_id) ?? null;
    if (isHost || headRepo) {
      const open = (state.meetings ?? []).find((m) => m.status !== "closed");
      return {
        repoId: headRepo, cwd: normPath(a.cwd ?? ""), folder, pane: a.pane_id, tool: HERDR_TOOL[a.agent] ?? a.agent, name: a.name ?? "",
        status, label: LABEL[status], attention: status === "blocked", resident: true, host: isHost, role: isHost ? "主持" : "主管", task: null,
        closePaneReason: paneCloseError(state, a.pane_id, agents),
        title: isHost ? (open ? `會議「${open.title}」` : "沒有進行中的會議") : supervising(headRepo),
        minutes: was && was.status === a.agent_status ? minutes(was.since, now) : null,
      };
    }
    return {
      repoId: repos.find((r) => inside(r.key, cwd))?.id ?? null, cwd: normPath(a.cwd ?? ""), folder,
      pane: a.pane_id, tool: HERDR_TOOL[a.agent] ?? a.agent, name: a.name ?? "", status, label: LABEL[status], attention: status === "blocked",
      closePaneReason: paneCloseError(state, a.pane_id, agents),
      // free: it can take a new small task now (not working, not held by a meeting's task or by one being checked).
      free: (status === "idle" || status === "done") && !(task && (task.meeting || task.status === "delivered")),
      role: task ? roleName(task.role) : "", task: task?.id ?? null, taskStatus: task?.status ?? null, taskUsed: task?.used ?? null, title: task ? task.title : titleOf(a, folder),
      minutes: task ? minutes(task.dispatchedAt, now) : was && was.status === a.agent_status ? minutes(was.since, now) : null,
    };
  });
  // Headless runs have no pane and no session: they are kept apart from the rooms (which hold Herdr sessions), in a
  // list of background runs of their own, each with its repo and what it may do.
  const RUN_STATUS = { working: "working", done: "done", failed: "blocked" };
  const RUN_LABEL = { working: "工作中", done: "已完成", failed: "失敗了" };
  for (const t of state.tasks.filter((x) => x.headless && x.status === "dispatched")) {
    const st = t.headless.state?.status ?? "working";
    rows.push({
      repoId: t.repoId, repo: repoName(t.repoId), access: t.headless.access ?? "read", takenOver: t.headless.takenOver?.pane ?? null, cwd: "", folder: "", pane: `headless:${t.id}`, tool: TOOL_NAME[t.tool] ?? t.tool, name: "", headless: true, run: t.headless.run ?? null,
      status: RUN_STATUS[st], label: RUN_LABEL[st], attention: st === "failed", role: roleName(t.role), task: t.id, taskStatus: t.status,
      taskUsed: t.used ?? null, title: t.title, minutes: minutes(t.dispatchedAt, now),
    });
  }
  // A head first, then whoever needs attention, then the rest.
  const order = (list) => [...list.filter((x) => x.resident), ...list.filter((x) => !x.resident && x.attention), ...list.filter((x) => !x.resident && !x.attention)];

  const rooms = state.repos.map((r) => ({ id: r.id, name: r.name, tags: r.tags, path: r.path, tools: r.tools, agents: order(rows.filter((x) => x.repoId === r.id && !x.host && !x.headless)) }));
  const background = order(rows.filter((x) => x.headless));
  const outsideBy = new Map();
  for (const x of rows.filter((r) => r.repoId === null && !r.host && !r.headless)) {
    if (!outsideBy.has(key(x.cwd))) outsideBy.set(key(x.cwd), { path: x.cwd, folder: x.folder, workspace: workspaces.find((w) => w.workspace_id === x.pane.split(":")[0])?.label ?? "", agents: [] });
    outsideBy.get(key(x.cwd)).agents.push(x);
  }

  const needsYou = [];
  for (const x of rows.filter((r) => r.status === "blocked" && !r.headless)) {
    // The office never answers this for the user: it is Claude's own safety check. It only says what it is.
    if (TRUST.test(screens.get(x.pane) ?? "")) { needsYou.push({ kind: "trust", pane: x.pane, title: x.cwd, who: `${x.role || "agent"}（${x.tool}）`, repo: repoName(x.repoId) || x.folder, minutes: x.minutes }); continue; }
    needsYou.push({ kind: "confirm", pane: x.pane, task: x.task, title: x.title || "（沒有標題）", who: `${x.role || "agent"}（${x.tool}）`, repo: repoName(x.repoId) || x.folder, minutes: x.minutes });
  }
  const finished = [], lost = [], gone = [], appeared = [];
  for (const t of state.tasks.filter((x) => x.status === "dispatched")) {
    // A headless run is over when its output says so; it is never "lost" for lack of a pane.
    if (t.headless) {
      const st = t.headless.state?.status ?? "working";
      if (st === "working") continue;
      finished.push(t.id);
      const who = `${roleName(t.role)}（${TOOL_NAME[t.tool] ?? t.tool}，headless）`;
      const run = t.headless.run ?? null;
      if (st === "failed") needsYou.push({ kind: "failed", task: t.id, run, headless: true, title: t.title, who, repo: repoName(t.repoId), reason: t.headless.state?.error ?? "" });
      else if (t.after.includes("accept")) needsYou.push({ kind: "accept", task: t.id, run, headless: true, reply: String(t.headless.state?.reply ?? "").slice(-400), rounds: (t.followUps ?? []).length, title: t.title, used: t.used ?? null, who, repo: repoName(t.repoId), minutes: minutes(t.dispatchedAt, now) });
      continue;
    }
    const a = rows.find((r) => r.pane === t.pane);
    if (a && !t.seenAt) appeared.push(t.id);
    // No agent in the task's pane. Seen there before (and not a meeting's task, which its head still has to check):
    // the pane was closed on purpose, so the task is simply over. Never seen: the tool failed to start, the user decides.
    if (!a && (t.seenAt && !t.meeting)) { gone.push(t.id); continue; }
    if (!a && now - t.dispatchedAt >= settleMs) { lost.push(t.id); continue; }
    const done = a && (a.status === "done" || a.status === "idle") && now - t.dispatchedAt >= settleMs;
    if (!done) continue;
    finished.push(t.id);
    if (t.after.includes("accept")) needsYou.push({ kind: "accept", pane: t.pane, task: t.id, rounds: (t.followUps ?? []).length, title: t.title, used: t.used ?? null, who: t.reused ? `${roleName(t.role)}（現有的 ${a.tool}）` : `${roleName(t.role)}（${TOOL_NAME[t.tool] ?? t.tool}${t.model ? `，${t.model}` : ""}${t.effort ? `，${t.effort}` : ""}）`, repo: repoName(t.repoId), minutes: a.minutes });
  }

  // A task held because its tool has almost no quota left: the user sends it anyway or leaves it. A scheduled one
  // is held once its turn has come.
  for (const t of state.tasks.filter((x) => (x.status === "queued" || x.status === "scheduled") && x.quotaHeld && !x.sendAnyway)) {
    needsYou.push({ kind: "quota", task: t.id, headless: runOf(state, t).run === "headless", title: t.title, who: `${roleName(t.role)}（${TOOL_NAME[t.tool] ?? t.tool}）`, repo: repoName(t.repoId), remaining: t.quotaHeld.remaining, window: t.quotaHeld.window, at: t.quotaHeld.at });
  }
  for (const t of state.tasks.filter((x) => x.status === "lost")) {
    needsYou.push({ kind: "lost", task: t.id, pane: t.pane, title: t.title, who: `${roleName(t.role)}（${TOOL_NAME[t.tool] ?? t.tool}）`, repo: repoName(t.repoId) });
  }
  // What a meeting is waiting on from the user.
  for (const m of state.meetings ?? []) {
    if (m.status === "open" && m.question) needsYou.push({ kind: "question", meeting: m.id, title: m.question, who: "主持", repo: `會議「${m.title}」` });
    if (m.note) needsYou.push({ kind: "stuck", meeting: m.id, title: m.note, who: "辦公室", repo: `會議「${m.title}」` });
    if (m.held && m.status === "running") needsYou.push({ kind: "stuck", meeting: m.id, title: `未能派出：${m.held}`, who: "辦公室", repo: `會議「${m.title}」` });
  }
  for (const t of meetingTasks.filter((x) => x.status === "escalated")) {
    needsYou.push({ kind: "escalated", task: t.id, pane: t.pane, title: t.title, who: `${roleName(t.role)}（${TOOL_NAME[t.tool] ?? t.tool}）`, repo: repoName(t.repoId), reason: t.qa?.at(-1)?.reason ?? "" });
  }
  // Tasks that came out of a meeting: dispatched by the office when their turn comes, accepted by the head.
  const work = meetingTasks.map((t) => ({
    id: t.id, meeting: t.meeting, item: t.item, no: t.no, repoId: t.repoId, title: t.title, what: t.what, role: t.role, tool: t.tool, model: t.model ?? "", effort: t.effort ?? "",
    status: t.status, pane: t.pane ?? null, rejections: t.rejections ?? 0, qa: t.qa ?? [], used: t.used ?? null,
    waitingFor: t.status === "queued" ? blockers(t, meetingTasks, (state.meetings ?? []).find((m) => m.id === t.meeting)?.items ?? []) : [],
    modelChoices: modelChoices(t.tool), effortChoices: effortChoices(t.tool),
    toolChoices: (state.repos.find((r) => r.id === t.repoId)?.tools ?? TOOLS).map((x) => ({ value: x, label: TOOL_NAME[x] })),
  }));

  const pending = state.tasks.filter((t) => (t.status === "queued" || t.status === "scheduled") && !t.meeting);
  const open = state.tasks.filter((t) => !["accepted", "cancelled", "closed"].includes(t.status));
  const queue = pending.map((t) => ({
    id: t.id, title: t.title, what: t.what, repoId: t.repoId, role: t.role, tool: t.tool, model: t.model ?? "", modelChoices: modelChoices(t.tool), effort: t.effort ?? "", effortChoices: effortChoices(t.tool), reuse: Boolean(t.reuse), status: t.status,
    ...runOf(state, t), canHeadless: canHeadless(t.tool),
    start: t.start.type === "after" ? t.start.task : "now",
    stepLabel: t.steps > 1 ? `第 ${t.step} 步，共 ${t.steps} 步` : "",
    toolChoices: (state.repos.find((r) => r.id === t.repoId)?.tools ?? TOOLS).map((x) => ({ value: x, label: TOOL_NAME[x] })),
    startChoices: [{ value: "now", label: "立即" }, ...open.filter((o) => o.id !== t.id).map((o) => ({ value: o.id, label: `等「${o.title}${o.steps > 1 ? ` 第 ${o.step} 步` : ""}」完成` }))],
  }));

  const count = (s) => rows.filter((r) => r.status === s).length;
  return {
    at: new Date(now).toISOString(),
    counts: { repos: state.repos.length, agents: rows.length, working: count("working"), blocked: count("blocked"), idle: count("idle") + count("done"), needsYou: needsYou.length, queued: pending.length },
    needsYou, rooms, background, outside: [...outsideBy.values()], queue, finished, lost, gone, appeared, work,
    host: rows.find((r) => r.host) ?? null, meetings: state.meetings ?? [],
    repos: state.repos, roles: state.roles, defaults: state.defaults,
    tools: TOOLS.map((x) => ({ value: x, label: TOOL_NAME[x] })),
    models: Object.fromEntries(TOOLS.map((x) => [x, modelChoices(x)])),
    efforts: Object.fromEntries(TOOLS.map((x) => [x, effortChoices(x)])),
  };
}
