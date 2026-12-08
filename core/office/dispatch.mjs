// How a task reaches an agent: a list of Herdr commands. Pure; the server runs them in order.
import { normPath } from "./state.mjs";
import { sessionId } from "./headless.mjs";

export const KIND = { claude: "claude", codex: "codex", grok: "grok", antigravity: "agy" };
const inside = (dir, path) => { const d = normPath(dir).toLowerCase(), p = normPath(path).toLowerCase(); return p === d || p.startsWith(`${d}/`); };
const safe = (s) => String(s).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "") || "agent";

// The tool's own command-line arguments for the task's model and effort. Empty when both are the tool's default.
export function toolArgs(task) {
  const args = task.model ? ["--model", task.model] : [];
  if (!task.effort) return args;
  // Codex takes effort as a config override; the other three have an --effort option.
  return [...args, ...(task.tool === "codex" ? ["-c", `model_reasoning_effort=${task.effort}`] : ["--effort", task.effort])];
}

// What a session is labelled with in Herdr while it is on a task, so sessions can be told apart at a glance:
// the task's number (the same one the office shows), the role, and the start of what was asked.
const cut = (s, n = 24) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const paneLabel = (task, role) => `${task.id} ${role.name}｜${cut(task.title)}`;
// The label left on a session the office opened, once its task is accepted.
export const doneLabel = (task) => `已驗收 ${task.id}｜${cut(task.title)}`;

// A session that is free to take a small task: in the repo, not working, not already on another task of ours.
// Only a session of the task's own provider: the user chose the provider, so another tool must never take it.
// The session the user picked (task.idlePane) comes first while it is still free; otherwise any free one of that provider.
// Returns its pane id, or null (the caller then opens a new pane with the right tool).
export function pickIdle(task, repo, agents, taken) {
  const free = agents.filter((a) => (a.agent_status === "idle" || a.agent_status === "done") && inside(repo.path, a.cwd ?? "") && !taken.includes(a.pane_id) && a.agent === (KIND[task.tool] ?? task.tool));
  return (free.find((a) => a.pane_id === task.idlePane) ?? free[0])?.pane_id ?? null;
}

// The steps that open a resident session (the chair, or a repo's head) and start its tool there.
// path: where it works. workspace: the Herdr workspace to put it in, by label, made if missing.
export function sessionPlan({ name, label, path, workspace, tool, model, effort, workspaces, agents }) {
  const busy = agents.find((a) => inside(path, a.cwd ?? "") && workspaces.some((w) => w.workspace_id === a.workspace_id));
  const ws = busy ? busy.workspace_id : workspaces.find((w) => w.label === workspace || w.label === path.split("/").pop())?.workspace_id;
  const extra = toolArgs({ tool, model, effort });
  return [
    ws ? { args: ["tab", "create", "--workspace", ws, "--cwd", path, "--label", label, "--no-focus"], pane: "result.root_pane.pane_id" }
      : { args: ["workspace", "create", "--cwd", path, "--label", workspace, "--no-focus"], pane: "result.root_pane.pane_id" },
    { args: ["agent", "start", name, "--kind", KIND[tool] ?? tool, "--pane", "{pane}", ...(extra.length ? ["--", ...extra] : [])] },
    { args: ["pane", "rename", "{pane}", label] },
  ];
}

// Each step: { args: [herdr arguments], pane?: where in the JSON reply the new pane's id is }.
// "{pane}" in later steps stands for that id. With `pane` given, the task goes to that existing session.
export function dispatchPlan(task, { repo, role, message, workspaces, agents, pane }) {
  if (pane) return [{ args: ["agent", "prompt", pane, message] }];
  const name = `${safe(role.id)}-${task.id}`.slice(0, 32);
  // Prefer the workspace that already has someone working in this repo, then one named after it.
  const busy = agents.find((a) => inside(repo.path, a.cwd ?? "") && workspaces.some((w) => w.workspace_id === a.workspace_id));
  const folder = repo.path.split("/").pop();
  const ws = busy ? busy.workspace_id : workspaces.find((w) => w.label === repo.name || w.label === folder)?.workspace_id;
  const open = ws
    ? { args: ["tab", "create", "--workspace", ws, "--cwd", repo.path, "--label", paneLabel(task, role), "--no-focus"], pane: "result.root_pane.pane_id" }
    : { args: ["workspace", "create", "--cwd", repo.path, "--label", repo.name, "--no-focus"], pane: "result.root_pane.pane_id" };
  return [
    open,
    // Everything after "--" goes to the tool itself.
    { args: ["agent", "start", name, "--kind", KIND[task.tool] ?? task.tool, "--pane", "{pane}", ...(toolArgs(task).length ? ["--", ...toolArgs(task)] : [])] },
    { args: ["agent", "prompt", name, message] },
  ];
}

// Taking over a finished headless run in a Herdr pane: the tool opened in the repo on the run's own session, with
// nothing sent, so the user carries on from where the run stopped. Claude resumes with --resume; Codex with its
// resume command.
export function resumePlan(task, { repo, role, session, workspaces, agents }) {
  if (!sessionId(session)) throw new Error("這個 session 編號不像工具寫的，不能接手");
  const name = `take-${safe(task.id)}`.slice(0, 32);
  const busy = agents.find((a) => inside(repo.path, a.cwd ?? "") && workspaces.some((w) => w.workspace_id === a.workspace_id));
  const folder = repo.path.split("/").pop();
  const ws = busy ? busy.workspace_id : workspaces.find((w) => w.label === repo.name || w.label === folder)?.workspace_id;
  const label = takeLabel(task, role);
  const open = ws
    ? { args: ["tab", "create", "--workspace", ws, "--cwd", repo.path, "--label", label, "--no-focus"], pane: "result.root_pane.pane_id" }
    : { args: ["workspace", "create", "--cwd", repo.path, "--label", repo.name, "--no-focus"], pane: "result.root_pane.pane_id" };
  const args = task.tool === "codex" ? ["resume", session, ...toolArgs(task)] : [...toolArgs(task), "--resume", session];
  return [open, { args: ["agent", "start", name, "--kind", KIND[task.tool] ?? task.tool, "--pane", "{pane}", "--", ...args] }];
}
export const takeLabel = (task, role) => `接手 ${task.id} ${role?.name ?? ""}｜${cut(task.title)}`;
