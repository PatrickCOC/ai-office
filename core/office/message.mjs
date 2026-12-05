// The message a task is sent as: the user's own words, then one short note. No file, no format to read first.
import { PERMISSION_LABEL, PERMISSIONS } from "./state.mjs";

// A pane's text as read from Herdr, without the empty rows a terminal pads its screen with: trailing spaces off,
// runs of blank lines down to one, none at the start or end.
export function tidyOutput(text) {
  return String(text).split(/\r?\n/).map((l) => l.replace(/\s+$/, "")).join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
}

// A session started for the task is also told its role, what the role does (the user's description on the roles
// page) and its skills in one line; an existing session keeps working the way it already was.
export function renderMessage(task, { role }) {
  const skills = role.skills.length ? `可用的 skill：${role.skills.join("、")}` : "";
  const does = String(role.desc ?? "").trim().replace(/[。.]$/, "");
  const who = `（你的角色：${[`${role.name}${does ? `，負責${does}` : ""}`, skills].filter(Boolean).join("。")}）`;
  return [task.what, "", ...(task.reuse ? [] : [who]), reportLine(task)].join("\n");
}

// The note that ends every message: report briefly, and ask before what the task does not allow.
function reportLine(task) {
  const ask = PERMISSIONS.filter((p) => !task.allow.includes(p)).map((p) => PERMISSION_LABEL[p]);
  return `完成後簡短回報：做了甚麼、改了哪些檔案、跑了甚麼檢查、有沒有未解決的問題。${ask.length ? `${ask.join("、")}要先問我。` : ""}`;
}

// A task the user found not finished, sent back to the same session: it already has the task and what it did, so
// only what is still missing, in the user's own words.
export function renderFollowUp(task, note) {
  return ["這個任務還沒有完成，請在同一個工作上接着做：", String(note).trim(), "", reportLine(task)].join("\n");
}
