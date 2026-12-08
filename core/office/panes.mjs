// Closing a pane is explicit user action, separate from accepting its work. Pure rules shared by the UI view and API.
const ended = (t) => ["accepted", "cancelled", "closed"].includes(t.status);

export function paneCloseError(state, pane, agents) {
  if (typeof pane !== "string" || !pane || !agents.some((a) => a.pane_id === pane)) return "這個 pane 已經關閉或不存在，請重新整理。";
  const residents = [state.sessions?.host, ...Object.values(state.sessions?.heads ?? {})];
  if (residents.some((s) => s?.pane === pane)) return "主持或主管的常駐 pane 不能在這裏關閉。";
  if (state.tasks.some((t) => t.pane === pane && t.meeting && !ended(t))) return "這個 pane 還有未完成的會議任務，不能在這裏關閉。";
  return null;
}

export function markPaneClosed(state, pane, now) {
  return { ...state, tasks: state.tasks.map((t) => t.pane === pane && !t.headless && !ended(t)
    ? { ...t, status: "closed", closedAt: now } : t) };
}
