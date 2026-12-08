#!/usr/bin/env node
// The office: one local page to see every agent, add repos, open tasks and dispatch them. Start it inside Herdr:
//   node bin/office.mjs [--port 8787] [--data <file>]
// It never calls a model. A dispatched task is the user's own words, sent through Herdr to an agent: one started
// in a new pane, or one that is already open and idle. Nothing is written into the repos.
// Binds 127.0.0.1 only; every API call needs the page's token.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMeetings } from "./meetings.mjs";
import { dispatchPlan, doneLabel, paneLabel, pickIdle, resumePlan, takeLabel } from "../core/office/dispatch.mjs";
import { skillInfo } from "../core/office/skills.mjs";
import { HEADLESS_TOOLS, freshRun, headlessArgs, runStep, runSteps } from "../core/office/headless.mjs";
import { renderFollowUp, renderMessage, tidyOutput } from "../core/office/message.mjs";
import { readTrust, trustOf } from "../core/office/trust.mjs";
import { agyContext, agyQuota, claudeContext, claudeQuota, codexRecord, grokContext, grokQuota, sessionTotals, transcriptPath, usedBetween } from "../core/office/usage.mjs";
import { SCRIPT as STATUSLINE_SCRIPT, installStatusLine, isOurs, restoreStatusLine } from "../core/office/statusline.mjs";
import { officeView, track } from "../core/office/office.mjs";
import { paneCloseError, markPaneClosed } from "../core/office/panes.mjs";
import { TOOL_NAME, TOOLS, runOf, acceptTask, addRepo, addRole, dueTasks, emptyState, markDispatched, migrate, normPath, openTasks, recommendSkills, removeRepo, removeRole, removeTask, scheduleTask, updateRepo, updateRole, updateTask } from "../core/office/state.mjs";

const REPO = normPath(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const isDir = (p) => existsSync(p) && statSync(p).isDirectory();
const isFile = (p) => existsSync(p) && statSync(p).isFile();

// Runs one Herdr command and returns its JSON reply.
export function herdr(args) {
  const r = spawnSync("herdr", args, { encoding: "utf8" });
  if (r.error) throw new Error("找不到 herdr 指令。office 要在 Herdr 的 pane 內啟動。");
  if (r.status !== 0) {
    let message = (r.stderr || r.stdout || "").trim();
    try { message = JSON.parse(message).error?.message ?? message; } catch { /* not JSON: keep the text */ }
    throw new Error(message || `herdr ${args.slice(0, 2).join(" ")} 失敗`);
  }
  return r.stdout.trim() ? JSON.parse(r.stdout) : { result: {} };
}

// What an agent's pane shows at the moment: its last answer, as plain text.
function herdrRead(pane) {
  const r = spawnSync("herdr", ["agent", "read", pane, "--source", "recent-unwrapped", "--lines", "200"], { encoding: "utf8" });
  if (r.error || r.status !== 0) throw new Error("讀不到這個 pane 的內容，它可能已經關閉。");
  return tidyOutput(r.stdout);
}

// The tools' own records of trusted folders, read fresh each time (the user may confirm one at any moment).
function trustRecords() {
  const file = (p) => (isFile(p) ? readFileSync(p, "utf8") : null);
  const agy = `${normPath(homedir())}/.gemini/antigravity-cli/settings.json`;
  const grok = `${normPath(homedir())}/.grok/trusted_folders.toml`;
  return readTrust({ claude: file(`${normPath(homedir())}/.claude.json`), codex: file(`${normPath(homedir())}/.codex/config.toml`), ...(isFile(agy) ? { antigravity: file(agy) } : {}), ...(isFile(grok) ? { grok: file(grok) } : {}) });
}


// Grok's quota from its own agent: `grok agent stdio`, then initialize, authenticate with Grok's cached sign-in, and
// the extension method _x.ai/billing. No session is opened and no model is called. The sign-in reply names the
// account; it is not kept. Resolves [] on any trouble.
export function readGrokQuota() {
  return new Promise((done) => {
    let child;
    try { child = spawn("grok", ["agent", "stdio"], { stdio: ["pipe", "pipe", "ignore"] }); } catch { return done([]); }
    let buf = "", finished = false;
    const finish = (rows) => { if (finished) return; finished = true; clearTimeout(timer); try { child.kill(); } catch { /* gone */ } done(rows); };
    const timer = setTimeout(() => finish([]), 30_000);
    child.on("error", () => finish([]));
    const send = (id, method, params) => { try { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); } catch { finish([]); } };
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) !== -1;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) send(2, "authenticate", { methodId: "cached_token" });
        else if (msg.id === 2) send(3, "_x.ai/billing", {});
        else if (msg.id === 3) finish(grokQuota(msg.result));
      }
    });
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "ai_office", version: "0.1.0" } });
  });
}

// Antigravity's quota from `agy usage --json` (no conversation, uses no quota). Resolves [] on any trouble.
// agy prints its answer as one JSON line but does not exit afterwards, so the answer is taken as soon as it parses.
export function readAgyQuota() {
  return new Promise((done) => {
    let out = "", finished = false;
    let child;
    try { child = spawn("agy", ["usage", "--json"], { stdio: ["ignore", "pipe", "ignore"] }); } catch { return done([]); }
    const finish = (rows) => { if (finished) return; finished = true; clearTimeout(timer); try { child.kill(); } catch { /* gone */ } done(rows); };
    const timer = setTimeout(() => finish([]), 30_000);
    child.on("error", () => finish([]));
    child.stdout.on("data", (d) => {
      out += d;
      try { finish(agyQuota(JSON.parse(out))); } catch { /* not complete yet */ }
    });
    child.on("close", () => finish([]));
  });
}

// Claude Code's own folder: CLAUDE_CONFIG_DIR when set, as Claude itself uses it.
const CLAUDE_DIR = normPath(process.env.CLAUDE_CONFIG_DIR || `${homedir()}/.claude`);
// Claude's quota as its status line saved it (see "Claude 的額度" in the README). Nothing if the file is not there.
function readClaudeQuota() {
  const file = `${CLAUDE_DIR}/office-quota.json`;
  return isFile(file) ? claudeQuota(readFileSync(file, "utf8"), statSync(file).mtimeMs) : [];
}

// Whether a tool can take a task on this machine: its program is on PATH and it is signed in. Claude and Codex are
// asked through their own status commands (claude auth status, codex login status), which read the sign-in the tool
// itself uses wherever it keeps it (a file, the system's credential store, another CODEX_HOME). Grok keeps its sign-in
// in a known file: that file has to be there and not empty (its content is never read). Antigravity keeps its
// sign-in where the office cannot see, so only its program is checked. When a status command cannot answer, the
// office does not guess "signed out": it lets the task go. Returns null when ready, else what to do.
const PROGRAM = { claude: "claude", codex: "codex", grok: "grok", antigravity: "agy" };
const SIGN_IN_FILE = { grok: ".grok/auth.json" };
const LOGIN_HINT = { claude: "claude，再輸入 /login", codex: "codex login", grok: "grok login" };
const readiness = new Map();
function signedIn(tool) {
  const ask = (args) => {
    let program;
    try { program = headlessProgram(PROGRAM[tool]); } catch { return { error: true, status: null, stdout: "", stderr: "" }; }
    return spawnSync(program, args, { encoding: "utf8", timeout: 20_000, windowsHide: true });
  };
  if (tool === "claude") {
    const r = ask(["auth", "status", "--json"]);
    try { return JSON.parse(r.stdout).loggedIn === true; } catch { return null; }
  }
  if (tool === "codex") {
    const r = ask(["login", "status"]);
    if (r.error || r.status === null) return null;
    return r.status === 0 ? true : /not logged in/i.test(`${r.stdout}${r.stderr}`) ? false : null;
  }
  if (SIGN_IN_FILE[tool]) {
    const file = `${normPath(homedir())}/${SIGN_IN_FILE[tool]}`;
    return isFile(file) && statSync(file).size > 0;
  }
  return null;
}
export function toolReady(tool) {
  const hit = readiness.get(tool);
  if (hit && Date.now() - hit.at < 60_000) return hit.reason;
  const program = PROGRAM[tool] ?? tool;
  const found = spawnSync(process.platform === "win32" ? "where" : "which", [program], { encoding: "utf8" }).status === 0;
  let reason = null;
  if (!found) reason = `${TOOL_NAME[tool] ?? tool} 沒有安裝：找不到 ${program}`;
  else if (signedIn(tool) === false) reason = `${TOOL_NAME[tool] ?? tool} 未登入：在終端機執行 ${LOGIN_HINT[tool]}`;
  readiness.set(tool, { at: Date.now(), reason });
  return reason;
}

// The program file a headless run starts. Without a shell, Windows can start an .exe but not a .cmd or .bat, so
// only an .exe or .com on PATH will do there.
export function headlessProgram(program) {
  const found = spawnSync(process.platform === "win32" ? "where" : "which", [program], { encoding: "utf8" });
  const paths = found.status === 0 ? found.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) : [];
  if (process.platform !== "win32") {
    if (!paths.length) throw new Error(`找不到 ${program}`);
    return paths[0];
  }
  const exe = paths.find((p) => /\.(exe|com)$/i.test(p));
  if (exe) return exe;
  throw new Error(paths.length ? `${program} 在 PATH 上只有 ${paths[0]}：headless 要直接啟動 .exe，批次檔不行。請改用有 .exe 的安裝方式，或把這個角色改回 pane。` : `找不到 ${program}`);
}

// Starts a headless run: the tool's program in the repo, detached from the office so a restart of the office does
// not stop it. The prompt is read from a file on its standard input; everything it prints goes to the run's log
// file. Returns its process id. Throws, starting nothing, when the program cannot be started that way.
function launchHeadless(program, args, { cwd, log, input }) {
  const path = headlessProgram(program);
  const out = openSync(log, "a");
  const stdin = openSync(input, "r");
  try {
    const child = spawn(path, args, { cwd, detached: true, stdio: [stdin, out, out], windowsHide: true });
    child.on("error", () => { /* the run shows as failed: nothing in its log and no process */ });
    child.unref();
    return { pid: child.pid ?? null };
  } finally { closeSync(out); closeSync(stdin); }
}
// Whether a pid is in use. Only "no such process" (ESRCH) counts as gone: a process this office may not look at
// (EPERM, as for another user's or an elevated program on Windows) or any other answer counts as still there, so
// nothing it holds is ever taken for abandoned.
const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; } };

// Which process a pid is: its start time, as the system reports it. A pid alone can be given to another program
// once the first one ends, so a run is only taken to be still going, or is stopped, when this matches what was
// noted at launch. null when it cannot be read (no such process, or no way to ask). Every office on the machine
// must read the same value for the same process, whatever its time zone or language: Windows gives UTC ticks;
// Linux, the start in clock ticks since boot from /proc; elsewhere ps is asked in UTC and the C locale.
// A Linux /proc/<pid>/stat line's field 22 (starttime), counted after the command name, which is in parentheses and
// may itself hold spaces and parentheses.
export const statStart = (stat) => String(stat).slice(String(stat).lastIndexOf(")") + 2).split(" ")[19] || null;
function processStart(pid) {
  if (!pid) return null;
  if (process.platform === "linux") {
    try { return statStart(readFileSync(`/proc/${Number(pid)}/stat`, "utf8")); } catch { return null; }
  }
  const r = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", timeout: 20_000, windowsHide: true })
    : spawnSync("ps", ["-o", "lstart=", "-p", String(Number(pid))], { encoding: "utf8", timeout: 20_000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } });
  const out = r.status === 0 ? String(r.stdout).trim() : "";
  return out || null;
}

// Whether this machine has an enterprise-managed MCP configuration for Claude: with one, Claude refuses to start
// with --strict-mcp-config, which the office uses to limit a headless run's tools.
function managedMcp() {
  const file = process.platform === "win32" ? "C:/Program Files/ClaudeCode/managed-mcp.json"
    : process.platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-mcp.json" : "/etc/claude-code/managed-mcp.json";
  return isFile(file);
}

// Ends a run's process and everything it started. Returns whether the system says it did.
function stopProcess(pid) {
  if (!pid) return false;
  if (process.platform === "win32") return spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }).status === 0;
  try { process.kill(-pid); return true; } catch { try { process.kill(pid); return true; } catch { return false; } }
}

// The end of a file, enough for the last few events of a session's record.
function tail(file, bytes = 400_000) {
  const size = statSync(file).size, from = Math.max(0, size - bytes);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    return buf.toString("utf8");
  } finally { closeSync(fd); }
}

// Codex session records, newest first: ~/.codex/sessions/<year>/<month>/<day>/rollout-<time>-<session id>.jsonl.
function codexRecords(days = 3) {
  const root = `${normPath(homedir())}/.codex/sessions`;
  const dirs = [];
  const down = (dir, depth) => {
    if (!isDir(dir)) return [];
    return readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse().map((n) => `${dir}/${n}`);
  };
  for (const y of down(root)) for (const m of down(y)) for (const d of down(m)) { dirs.push(d); if (dirs.length >= days) break; }
  return dirs.flatMap((d) => readdirSync(d).filter((n) => n.endsWith(".jsonl")).map((n) => `${d}/${n}`))
    .map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t).map((x) => x.f);
}

// Plan limits that the sessions leave on disk: nothing is run to get them.
//   Claude: what the user's status line script saved (it runs while a Claude session runs).
//   Codex:  the newest session record that holds rate limits (written after each reply).
function readPlanQuota() {
  const out = [...readClaudeQuota()];
  for (const f of codexRecords().slice(0, 10)) {
    let rows = [];
    try { rows = codexRecord(tail(f, 200_000)).quota; } catch { continue; }
    if (rows.length) { out.push(...rows); break; }
  }
  return out;
}

// A running session's context in use, read from the record the session itself keeps; nothing is run.
//   Claude:      ~/.claude/projects/<folder>/<session>.jsonl, the last reply's input
//   Codex:       ~/.codex/sessions/…/rollout-…-<session>.jsonl, the last token_count
//   Grok:        ~/.grok/sessions/<folder>/<session>/signals.json
//   Antigravity: ~/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript_full.jsonl
// The session id is the one Herdr reports for the pane.
const recordPaths = new Map();
function sessionRecord(agent) {
  const id = agent.agent_session?.value;
  if (!id) return null;
  const key = `${agent.agent}:${id}`;
  if (recordPaths.has(key) && isFile(recordPaths.get(key))) return recordPaths.get(key);
  const home = normPath(homedir());
  let file = null;
  if (agent.agent === "claude") file = transcriptPath(home, agent.cwd ?? "", id);
  else if (agent.agent === "codex") file = codexRecords(30).find((f) => f.endsWith(`-${id}.jsonl`)) ?? null;
  else if (agent.agent === "grok") {
    const root = `${home}/.grok/sessions`;
    file = isDir(root) ? readdirSync(root).map((d) => `${root}/${d}/${id}/signals.json`).find(isFile) ?? null : null;
  } else if (agent.agent === "agy") file = `${home}/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl`;
  if (!file || !isFile(file)) return null;
  recordPaths.set(key, file);
  return file;
}
// A session's tokens so far ({ input, cached, output }), read from its record only when that file has changed.
const totalsCache = new Map();
function readTotals(agent) {
  let file = sessionRecord(agent);
  if (!file) return null;
  if (agent.agent === "grok") file = file.replace(/signals\.json$/, "usage.json");
  if (!isFile(file)) return null;
  const mtime = statSync(file).mtimeMs;
  const hit = totalsCache.get(file);
  if (hit && hit.mtime === mtime) return hit.totals;
  const text = agent.agent === "codex" ? tail(file) : readFileSync(file, "utf8");
  const totals = sessionTotals(agent.agent, text);
  totalsCache.set(file, { mtime, totals });
  return totals;
}

function readContext(agent) {
  const file = sessionRecord(agent);
  if (!file) return null;
  const text = tail(file);
  if (agent.agent === "claude") return claudeContext(text);
  if (agent.agent === "codex") return codexRecord(text).context;
  if (agent.agent === "grok") return grokContext(text);
  if (agent.agent === "agy") return agyContext(text);
  return null;
}

// Whether Codex treats a folder as a project, and so asks for trust there: it or a folder above it holds .git or
// .codex (Codex's own report, data/research/codex.md). Elsewhere Codex starts without asking.
function codexProject(path) {
  for (let p = normPath(path); p; p = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") {
    if (existsSync(`${p}/.git`) || existsSync(`${p}/.codex`)) return true;
    if (!p.includes("/")) break;
  }
  return false;
}

// The user's asset packs, by name: data/assets.json, e.g. { "limezu": "D:/Assets/LimeZu" }. The
// files stay where the user keeps them; the repo holds none of them (their licences forbid redistribution).
function assetFolders() {
  try { return JSON.parse(readFileSync(`${REPO}/data/assets.json`, "utf8")); } catch { return {}; }
}

const herdrSource = () => ({ agents: herdr(["agent", "list"]).result.agents, workspaces: herdr(["workspace", "list"]).result.workspaces });

// Names of the skills installed for the user's tools: every folder that holds a SKILL.md, up to three levels down.
function installedSkills() {
  const found = new Set();
  const walk = (dir, depth) => {
    if (depth > 3 || !isDir(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = `${dir}/${name}`;
      if (!isDir(p)) continue;
      if (isFile(`${p}/SKILL.md`)) found.add(name);
      else walk(p, depth + 1);
    }
  };
  for (const root of [".claude/skills", ".codex/skills", ".agents/skills"]) walk(`${normPath(homedir())}/${root}`, 0);
  return [...found].sort();
}

// Each installed skill with what it says about itself and where it comes from: Claude (~/.claude/skills), Codex
// (~/.codex/skills; its own .system folder holds the skills Codex ships with), every tool that reads ~/.agents/skills,
// and the Claude plugins the user installed (~/.claude/plugins/installed_plugins.json), named plugin:skill as Claude
// names them. A plugin's marketplace copy is a catalogue, not an install, so it is not read.
function skillCatalog() {
  const home = normPath(homedir());
  const found = new Map();
  const add = (key, file, where, extra = {}) => {
    let info = { name: "", description: "" };
    try { info = skillInfo(readFileSync(file, "utf8")); } catch { /* unreadable: name only */ }
    const one = found.get(key) ?? { name: key, description: info.description, tools: [], ...extra };
    if (!one.tools.includes(where)) one.tools.push(where);
    found.set(key, one);
  };
  const walk = (dir, depth, where, skip = []) => {
    if (depth > 3 || !isDir(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = `${dir}/${name}`;
      if (!isDir(p) || skip.includes(name)) continue;
      if (isFile(`${p}/SKILL.md`)) add(name, `${p}/SKILL.md`, where);
      else walk(p, depth + 1, where);
    }
  };
  walk(`${home}/.claude/skills`, 0, "Claude");
  walk(`${home}/.codex/skills`, 0, "Codex", [".system"]);
  walk(`${home}/.agents/skills`, 0, "共用");
  const system = `${home}/.codex/skills/.system`;
  if (isDir(system)) for (const name of readdirSync(system)) if (isFile(`${system}/${name}/SKILL.md`)) add(name, `${system}/${name}/SKILL.md`, "Codex 內建", { builtin: true });
  let plugins = {};
  try { plugins = JSON.parse(readFileSync(`${home}/.claude/plugins/installed_plugins.json`, "utf8")).plugins ?? {}; } catch { /* no plugins */ }
  for (const [id, installs] of Object.entries(plugins)) {
    const plugin = id.split("@")[0];
    for (const one of [].concat(installs)) {
      const dir = one?.installPath ? `${normPath(one.installPath)}/skills` : "";
      if (!isDir(dir)) continue;
      for (const name of readdirSync(dir)) if (isFile(`${dir}/${name}/SKILL.md`)) add(`${plugin}:${name}`, `${dir}/${name}/SKILL.md`, "Claude 插件", { plugin });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function inspect(path) {
  const p = normPath(path);
  if (!p || !isDir(p)) return { path: p, exists: false, folder: p.split("/").pop() || "", branch: null, rules: [] };
  let branch = null;
  if (isFile(`${p}/.git/HEAD`)) branch = /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(`${p}/.git/HEAD`, "utf8"))?.[1] ?? "（detached）";
  else if (existsSync(`${p}/.git`)) branch = "（worktree）";
  return { path: p, exists: true, folder: p.split("/").pop(), branch, rules: ["AGENTS.md", "CLAUDE.md", "GEMINI.md"].filter((f) => isFile(`${p}/${f}`)) };
}

const at = (obj, path) => path.split(".").reduce((o, k) => o?.[k], obj);

export function startOffice({ port = 8787, dataFile = `${REPO}/data/office.json`, source = herdrSource, run = herdr, read = herdrRead, skills = installedSkills, settleMs, home = REPO, trust = trustRecords, context = readContext, assets = assetFolders, catalog = skillCatalog, plan = readPlanQuota, ready = toolReady, totals = readTotals, launch = launchHeadless, alive = pidAlive, stop = stopProcess, identify = processStart, grok = readGrokQuota, agy = readAgyQuota, demo = false, claudeDir = CLAUDE_DIR } = {}) {
  // The skill list changes rarely and reading every SKILL.md on each page poll is wasteful: once a minute is enough.
  let skillList = { at: 0, list: [] };
  const skillsNow = () => { if (Date.now() - skillList.at > 60_000) { try { skillList = { at: Date.now(), list: catalog() }; } catch { /* keep the last */ } } return skillList.list; };
  // Quota is slow to read and changes slowly: read it in the background once a minute, not on every page poll.
  let usage = { quota: [], checkedAt: 0 };
  // reason: why it was read (shown on the page). Reads never overlap; one asked for during another waits for it.
  // Usage monitoring follows the sessions. Plan limits that the sessions write down (Claude, Codex) are read from
  // disk at most every 15 seconds. Grok's and Antigravity's can only be asked of their own programs on this machine
  // (Grok's agent, _x.ai/billing; agy usage --json), so they are asked only while a session of that tool is running:
  // when one first shows up and when one finishes a turn, at most every 5 minutes per tool. Without a session of
  // theirs, nothing is asked. Only the share left, the reset time and when it was read are kept; no sign-in data.
  let planRows = [], planAt = 0;
  const asked = { grok: { rows: [], at: 0, busy: false, read: grok }, agy: { rows: [], at: 0, busy: false, read: agy } };
  const wasWorking = new Map(); // pane -> working at the last look
  const ASK_EVERY = 5 * 60_000;
  const planNow = () => { const now = Date.now(); if (now - planAt > 15_000) { try { planRows = plan(); } catch { /* keep the last */ } planAt = now; } return planRows; };
  // Before a task goes out: the lowest share left among the tool's windows. A tool at QUOTA_HOLD % or less gets no
  // new task unless the user sends it anyway; like Paperclip's hard stop, but the user decides.
  const QUOTA_HOLD = 5;
  // A window whose reset time has passed has been refilled since it was read: its old share says nothing now.
  const lowest = (tool) => { const now = Date.now(); return [...planNow(), ...asked.grok.rows, ...asked.agy.rows].filter((r) => r.tool === tool && !(r.resetsAt && r.resetsAt <= now)).sort((a, b) => a.remaining - b.remaining)[0] ?? null; };
  const watchUsage = (agents) => {
    const now = Date.now();
    planNow();
    for (const [kind, a] of Object.entries(asked)) {
      const mine = agents.filter((x) => x.agent === kind);
      const turned = mine.some((x) => wasWorking.get(x.pane_id) && x.agent_status !== "working");
      if (mine.length && !a.busy && (a.at === 0 || turned) && now - a.at >= (a.at === 0 ? 0 : ASK_EVERY)) {
        a.busy = true;
        a.read().then((rows) => { if (rows?.length) a.rows = rows.map((r) => ({ tool: r.tool, group: r.group, window: r.window, remaining: r.remaining, resetsAt: r.resetsAt ?? null, savedAt: Date.now() })); },
          () => {}).finally(() => { a.busy = false; a.at = Date.now(); });
      }
    }
    for (const x of agents) wasWorking.set(x.pane_id, x.agent_status === "working");
    usage = { quota: [...planRows, ...asked.grok.rows, ...asked.agy.rows], checkedAt: now };
  };
  const trustAt = (path, tool) => trustOf(trust(), path, [tool], { codexProject })[tool];
  // Panes the office opened only so the user can answer a tool's trust prompt: { repoId, tool, path, pane }.
  let trusting = [];
  const token = randomBytes(24).toString("hex");
  let state = emptyState();
  let stamp = null; // the data file's time and size as this server last read or wrote it
  let seen = new Map();

  // The data file is the truth. If another office (a second window, a restart elsewhere) has written it since,
  // take its contents before doing anything, so one server never overwrites what the other saved. force: read it
  // even when its time and size look unchanged (two quick writes can share a time on Windows).
  const fileKey = () => { const st = statSync(dataFile); return `${st.mtimeMs}:${st.size}`; };
  const sync = (force = false) => {
    if (!isFile(dataFile)) return;
    const key = fileKey();
    if (!force && key === stamp) return;
    state = migrate({ ...emptyState(), ...JSON.parse(readFileSync(dataFile, "utf8")) });
    stamp = key;
  };
  sync();

  // A save replaces the whole file, and two offices are separate programs: comparing the file's revision and then
  // replacing it is not enough, as both could compare before either replaces. So each revision is claimed first:
  // to write revision N, an office creates revs/N, which only one office can create. It then checks that the file
  // is still at the revision its own picture is based on, and replaces it. Otherwise this office's picture is stale
  // and writing it would undo another office's work: the request fails and the office reads the file afresh.
  // A revision claimed by an office that has since stopped (or this office's own, left by a save that failed) is
  // passed by, never taken over: the next number is claimed instead. A slow office keeps its claim.
  const revs = () => `${normPath(dirname(dataFile))}/revs/${basename(dataFile)}`;
  let me = null; // this office's process and start time, to tell its claims from another's
  const self = () => (me ??= { pid: process.pid, started: (() => { try { return identify(process.pid); } catch { return null; } })() });
  // A claim's office is gone when the system says its process does not exist. A different start time on that pid
  // (the pid given to another program since) is taken as gone only for a claim over 10 minutes old: start times are
  // not read the same way by every office (Linux time namespaces, older versions of the office), and a save holds
  // its claim for milliseconds, so a younger claim with a running pid is always treated as held.
  const STALE_REV_MS = 10 * 60_000;
  const claimGone = (owner) => !owner?.pid || owner.pid === process.pid || !pidAlive(owner.pid)
    || (Date.now() - (owner.at ?? 0) > STALE_REV_MS && Boolean(owner.started && (() => { try { const now = identify(owner.pid); return now && now !== owner.started; } catch { return false; } })()));
  const diskRev = () => { try { return JSON.parse(readFileSync(dataFile, "utf8")).rev ?? 0; } catch { return isFile(dataFile) ? -1 : 0; } };
  const clash = () => { sync(true); return new Error("另一個辦公室剛更改了資料，這次操作沒有儲存。請再試一次。"); };
  const save = (next) => {
    mkdirSync(revs(), { recursive: true });
    const base = state.rev ?? 0;
    let rev = base + 1;
    for (let tries = 0; ; tries++, rev++) {
      try { writeFileSync(`${revs()}/${rev}`, JSON.stringify({ ...self(), at: Date.now() }), { flag: "wx" }); break; } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      let owner = null;
      try { owner = JSON.parse(readFileSync(`${revs()}/${rev}`, "utf8")); } catch { /* unreadable: treat as held */ }
      // A claim written without its time (by an earlier version of the office) is as old as its file.
      if (owner && owner.at == null) { try { owner.at = statSync(`${revs()}/${rev}`).mtimeMs; } catch { owner.at = Date.now(); } }
      if (!owner || !claimGone(owner) || tries >= 50) throw clash();
    }
    if (diskRev() !== base) throw clash();
    const out = { ...next, rev };
    const tmp = `${dataFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n");
    renameSync(tmp, dataFile);
    state = out;
    stamp = fileKey();
    try { unlinkSync(`${revs()}/${rev - 100}`); } catch { /* long gone */ }
  };

  // Labels a pane in Herdr. A label is a convenience: failing to set one never fails what was being done.
  const label = (pane, text) => { try { run(["pane", "rename", pane, ...(text ? [text] : ["--clear"])]); } catch { /* the pane may be gone */ } };

  // Claude's quota reaches the office only through Claude Code's status line. Setting it up puts the office's own
  // command (bin/claude-statusline.mjs) there, which saves the quota and passes on to the status line the user had;
  // restoring gives that one back. Claude Code's settings.json is copied aside before each change, and a file the
  // office cannot read is never written.
  const claudeSettings = `${claudeDir}/settings.json`;
  const claudeKept = `${claudeDir}/office-statusline.json`;
  const readClaudeSettings = () => {
    if (!isFile(claudeSettings)) return null;
    try { return JSON.parse(readFileSync(claudeSettings, "utf8").replace(/^﻿/, "")); }
    catch { throw new Error(`讀不懂 Claude 的 settings.json（${claudeSettings}），沒有改動；請先自己檢查那個檔案`); }
  };
  // "office": the office's command is the status line; "other": the user's own; "none": no status line; "unreadable".
  const claudeStatusLine = () => { let s; try { s = readClaudeSettings(); } catch { return "unreadable"; } return isOurs(s) ? "office" : s?.statusLine ? "other" : "none"; };
  const writeAside = (file, text) => { writeFileSync(`${file}.tmp`, text); renameSync(`${file}.tmp`, file); };
  const backupClaudeSettings = () => { if (isFile(claudeSettings)) writeFileSync(`${claudeSettings}.office-backup-${Date.now()}`, readFileSync(claudeSettings)); };
  function setupClaudeQuota() {
    const { settings, previous } = installStatusLine(readClaudeSettings() ?? {}, `"${normPath(process.execPath)}" "${REPO}/bin/${STATUSLINE_SCRIPT}"`);
    mkdirSync(claudeDir, { recursive: true });
    backupClaudeSettings();
    // What to pass on to and give back is kept first: settings pointing at the office's command never go without it.
    writeAside(claudeKept, JSON.stringify({ previous, installedAt: Date.now() }, null, 2) + "\n");
    writeAside(claudeSettings, JSON.stringify(settings, null, 2) + "\n");
  }
  function restoreClaudeQuota() {
    let kept;
    try { kept = JSON.parse(readFileSync(claudeKept, "utf8")); } catch { throw new Error("找不到設定前的 status line 紀錄，沒有還原"); }
    const settings = restoreStatusLine(readClaudeSettings() ?? {}, kept.previous ?? null);
    backupClaudeSettings();
    writeAside(claudeSettings, JSON.stringify(settings, null, 2) + "\n");
    try { unlinkSync(claudeKept); } catch { /* already gone */ }
  }

  // Sends the task to an agent through Herdr: an existing idle session when the task asks for one and one is
  // free, otherwise a new pane with the task's tool and model. Returns a note when it had to fall back.
  function dispatch(id) {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`找不到任務 ${id}`);
    if (task.status === "dispatched" || task.status === "accepted") throw new Error("已經派出");
    const repo = state.repos.find((r) => r.id === task.repoId);
    if (!repo) throw new Error("還沒有選 repo");
    if (!isDir(repo.path)) throw new Error(`repo 的資料夾不存在：${repo.path}`);
    const role = state.roles.find((r) => r.id === task.role);
    // A worker role set to run headless sends its one-off tasks to the tool's own non-interactive mode. A meeting's
    // task stays in a pane: its head checks the work by reading that pane.
    const headless = runOf(state, task).run === "headless";
    // A new session, and every headless run, starts the tool in the folder: the folder has to be trusted first.
    if ((headless || !task.reuse) && trustAt(repo.path, task.tool) === "untrusted") throw new Error(`「${repo.name}」還沒有信任 ${TOOL_NAME[task.tool]}，先在辦公室按「現在確認」`);
    const low = lowest(task.tool);
    if (low && low.remaining <= QUOTA_HOLD && !task.sendAnyway) {
      // The same hold seen again keeps its time, so a release the user is about to give for it still fits.
      const same = task.quotaHeld && task.quotaHeld.remaining === low.remaining && task.quotaHeld.window === low.window && task.quotaHeld.tool === task.tool;
      if (!same) save({ ...state, tasks: state.tasks.map((t) => (t.id === id ? { ...t, quotaHeld: { remaining: low.remaining, window: low.window, tool: task.tool, at: Date.now() } } : t)) });
      throw new Error(`${TOOL_NAME[task.tool]} 的${low.window}額度只剩 ${low.remaining}%，先不派出。要照樣派出，在「等你處理」按「照樣派出」。`);
    }
    // Held before, but the quota has come back since: the hold no longer applies, and whatever stops the task now
    // is told as itself.
    if (task.quotaHeld && !(low && low.remaining <= QUOTA_HOLD)) save({ ...state, tasks: state.tasks.map((t) => (t.id === id ? { ...t, quotaHeld: null } : t)) });
    if (headless) return dispatchHeadless(task, repo, role);
    const live = source();
    // A session is taken while it works on a task or waits for a confirmation, while a meeting's head has not yet
    // checked its delivery, or when it is the chair or a head. A small task that is finished and only waits for the
    // user's acceptance no longer holds its session.
    const busy = (pane) => ["working", "blocked"].includes(live.agents.find((a) => a.pane_id === pane)?.agent_status);
    const residents = [state.sessions?.host, ...Object.values(state.sessions?.heads ?? {})].filter(Boolean).map((s) => s.pane);
    const taken = [...residents, ...state.tasks.filter((t) => t.pane && ((t.status === "dispatched" && (t.meeting || busy(t.pane))) || t.status === "delivered")).map((t) => t.pane)];
    const idle = task.reuse ? pickIdle(task, repo, live.agents, taken) : null;
    // A tool that is missing or signed out would only fail after a new pane opens: say so now. A session being
    // reused is already running, so it is ready.
    const notReady = idle ? null : ready(task.tool);
    if (notReady) throw new Error(notReady);
    // What the reused session has used so far, read before the prompt goes in, so the task's own use can be told
    // apart. Unreadable: the task's use stays unknown rather than being counted from zero. A new pane starts at 0.
    let usedBefore = null, usedUnknown = false;
    if (idle) { try { usedBefore = totals(live.agents.find((a) => a.pane_id === idle)); } catch { usedBefore = null; } usedUnknown = !usedBefore; }
    const going = { ...task, reuse: Boolean(idle) };
    const plan = dispatchPlan(going, { repo, role, message: renderMessage(going, { role }), ...live, pane: idle });
    // An existing session's own label is kept, to give it back when the task is accepted.
    let prevLabel = null;
    if (idle) { try { prevLabel = run(["pane", "get", idle]).result?.pane?.label ?? null; } catch { /* it simply has none */ } }
    let pane = idle;
    for (const step of plan) {
      const reply = run(step.args.map((a) => (a === "{pane}" ? pane : a)));
      if (step.pane) pane = at(reply, step.pane);
      if (step.pane && !pane) throw new Error("Herdr 沒有回覆新 pane 的編號");
    }
    label(pane, paneLabel(task, role));
    save(markDispatched(state, id, { pane, agent: idle ? "" : plan[1].args[2], at: Date.now(), reused: Boolean(idle), prevLabel }));
    // An earlier task still open on the same session keeps what it had used: the session's later use is this task's.
    // Its use is settled now, from the session's totals at the hand-over, then kept.
    save({ ...state, tasks: state.tasks.map((t) => (t.id === id ? { ...t, usedBefore, usedUnknown, used: null, usedFrozen: false }
      : idle && t.pane === idle && t.status === "dispatched" && !t.usedFrozen ? { ...t, usedFrozen: true, used: t.usedUnknown || !usedBefore ? t.used ?? null : usedBetween(t.usedBefore ?? null, usedBefore) ?? t.used ?? null } : t)) });
    if (task.reuse && task.idlePane && idle !== task.idlePane) return `${id}：你選的 session（${task.idlePane}）已經不閒置，${idle ? `改派給 ${idle}` : "已改為開新的 pane"}。`;
    return task.reuse && !idle ? `${id}：這個 repo 內沒有閒置的 session，已改為開新的 pane。` : null;
  }

  // Where this office keeps its runs: a folder of its own data file, so offices on other data files never share a
  // run's files or its claim.
  const runsDir = () => `${normPath(dirname(dataFile))}/runs/${basename(dataFile)}`;
  // How long a claim or a run being started is left to the office that made it before another may take it over.
  const CLAIM_MS = 120_000;

  // A headless run is claimed before its program starts: a claim file that only one office can create (two offices
  // sharing one data file cannot both start it), and the task saved as out, so an office that stops halfway leaves a
  // record of the run rather than a program nobody follows. Each run has its own id: requests about a run that has
  // since been replaced are refused. A claim whose run never got saved, and that is older than CLAIM_MS, is left from
  // an office that stopped right after claiming: it is taken back.
  function dispatchHeadless(task, repo, role) {
    const notReady = ready(task.tool);
    if (notReady) throw new Error(notReady);
    const { access } = runOf(state, task);
    if (task.tool === "claude" && access !== "all" && managedMcp()) throw new Error("這部電腦有企業管理的 Claude MCP 設定（managed-mcp.json），Claude 在限制權限下不能 headless 啟動。請把這個角色改成「全部放行」或改回 pane。");
    // Sent back as not finished: the same session carries on, told only what is still missing.
    const follow = task.followUp?.session ? task.followUp : null;
    const args = headlessArgs(task, access, { resume: follow?.session ?? null });
    const runs = runsDir();
    mkdirSync(runs, { recursive: true });
    // A claim is never taken over: a stale one (its run was never saved, so its program never started) is passed by,
    // and the run takes the next id, whose claim is again created exclusively. Of two offices passing the same stale
    // claim, only one creates the next.
    let n = (task.runs ?? 0) + 1, run, claim;
    for (let tries = 0; ; tries++, n++) {
      run = `${task.id}-${n}`;
      claim = `${runs}/${run}.claim`;
      try { writeFileSync(claim, JSON.stringify({ office: process.pid, at: Date.now() }), { flag: "wx" }); break; } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      let at = 0, office = null;
      try { ({ at = 0, office = null } = JSON.parse(readFileSync(claim, "utf8"))); } catch { try { at = statSync(claim).mtimeMs; } catch { at = Date.now(); } }
      // Passed by only when old and its office is no longer running: a slow office keeps its claim.
      if (Date.now() - at < CLAIM_MS || (office && office !== process.pid && pidAlive(office)) || tries >= 20) throw new Error(`另一個辦公室${office ? `（程序 ${office}）` : ""}正在派出這個任務`);
    }
    // The claim is ours. The shared data file may have moved on meanwhile (another office sent this task out on a
    // later run): read it again, and go no further unless the task is still waiting for this run.
    sync(true);
    const now = state.tasks.find((t) => t.id === task.id);
    // Still waiting to go out, and on the same run count as when this dispatch began: anything else means another
    // office has sent it (and it may since have finished or been accepted).
    if (!now || !["queued", "scheduled"].includes(now.status) || (now.runs ?? 0) !== (task.runs ?? 0)) { try { unlinkSync(claim); } catch { /* gone */ } throw new Error("這個任務已經由另一個辦公室派出"); }
    const log = `${runs}/${run}.ndjson`, input = `${runs}/${run}.prompt.md`;
    try { writeFileSync(input, follow ? renderFollowUp(task, follow.note) : renderMessage({ ...task, reuse: false }, { role })); } catch (e) { try { unlinkSync(claim); } catch { /* gone */ } throw e; }
    const at = Date.now();
    const out = { run, pid: null, started: null, launching: true, launchingAt: at, launchedBy: process.pid, log, input, offset: 0, access, state: freshRun() };
    // Not saved (another office wrote meanwhile): nothing has started, so the claim is given back at once.
    try { save({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? { ...t, status: "dispatched", runs: n, pane: null, agent: "", reused: false, prevLabel: null, dispatchedAt: at, used: null, usedBefore: null, usedUnknown: false, quotaHeld: null, sendAnyway: false, followUp: null, headless: out } : t)) }); }
    catch (e) { for (const x of [claim, input]) { try { unlinkSync(x); } catch { /* gone */ } } throw e; }
    let pid;
    try { ({ pid } = launch(PROGRAM[task.tool] ?? task.tool, args, { cwd: repo.path, log, input })); }
    catch (e) {
      // Nothing started: the task is as it was (scheduled stays scheduled, a release stays given), on its next run id.
      const back = () => save({ ...state, tasks: state.tasks.map((t) => (t.id === task.id && t.headless?.run === run ? { ...task, runs: n } : t)) });
      try { back(); } catch { sync(); back(); }
      throw e;
    }
    // The run's own file gets its process first: no other office writes it, so the process is never lost to a busy
    // data file, and any office can take it from there (see followRuns).
    const pidFile = `${runs}/${run}.pid`;
    try { writeFileSync(pidFile, JSON.stringify({ pid, started: null })); } catch { /* noted in the data file below */ }
    let started = null;
    try { started = identify(pid); } catch { /* unknown: the run is followed but cannot be stopped from here */ }
    if (started) { confirmed.set(run, Date.now()); try { writeFileSync(pidFile, JSON.stringify({ pid, started })); } catch { /* as above */ } }
    // The program is running: its process has to be noted even if another office wrote meanwhile, so on a clash the
    // file is read again and the note made on what is there now (only for this run).
    saveRun(task.id, run, (h) => ({ ...h, pid, started, launching: false }));
    return null;
  }

  // Changes one run's record, on the file as it is now: a save that clashes with another office's write has read the
  // file again, so it is tried again, a few times. Another office keeps a claim only for the milliseconds of a save.
  function saveRun(id, run, change) {
    for (let tries = 0; ; tries++) {
      try { save({ ...state, tasks: state.tasks.map((t) => (t.id === id && t.headless?.run === run ? { ...t, headless: change(t.headless) } : t)) }); return; }
      catch (e) { if (tries >= 20) throw e; sync(true); }
    }
  }
  // The process a run's office wrote to the run's own file when it started the program, or null.
  const pidNote = (h) => { try { const x = JSON.parse(readFileSync(String(h.log).replace(/\.ndjson$/, ".pid"), "utf8")); return Number.isInteger(x?.pid) && x.pid > 0 ? { pid: x.pid, started: x.started ?? null } : null; } catch { return null; } };

  // Whether a run's own process is still going. alive: its pid is in use. ours: that pid's start time is the one
  // noted at launch. unknown: alive, but which process it is cannot be read (no start time noted at launch, or none
  // readable now): such a run is followed as still going, but never stopped, and not sent again beside it. The
  // start time is read again at most once a minute while a run goes, and always before a stop or a resend.
  const confirmed = new Map(); // run -> when its pid was last shown to be its own
  const RECHECK_MS = 60_000;
  function runProcess(h, { check = false } = {}) {
    if (!alive(h.pid)) { confirmed.delete(h.run); return { alive: false, ours: false, unknown: false }; }
    if (!check && Date.now() - (confirmed.get(h.run) ?? 0) < RECHECK_MS) return { alive: true, ours: true, unknown: false };
    let now = null;
    try { now = identify(h.pid); } catch { /* unreadable */ }
    if (!h.started || !now) { confirmed.delete(h.run); return { alive: true, ours: false, unknown: true }; }
    const ours = now === h.started;
    if (ours) confirmed.set(h.run, Date.now()); else confirmed.delete(h.run);
    return { alive: true, ours, unknown: false };
  }
  // The run's process may still be going: its own, or one that cannot be told apart from it.
  const mayRun = (p) => p.ours || p.unknown;

  // Each headless run out: read what it has printed since the last read, from where the last read stopped, at most
  // READ_CHUNK at a time and whole lines only, and note where it stands. A run whose program has ended without
  // finishing has failed; so has a run whose pid now belongs to another program. A run another office was starting
  // when it stopped (still marked as starting after CLAIM_MS) has failed too.
  const READ_CHUNK = 4_000_000;
  function followRuns() {
    let changed = false;
    const tasks = state.tasks.map((t) => {
      const h = t.headless;
      if (!h || t.status !== "dispatched" || h.state?.status !== "working") return t;
      if (h.launching) {
        // Its program has started and its office wrote down the process, but not (yet) in the data file: taken from there.
        const noted = !h.pid && pidNote(h);
        if (noted) { changed = true; return { ...t, headless: { ...h, ...noted, launching: false } }; }
        // Its office may be starting it right now: left alone while that office is running, or within CLAIM_MS.
        if (Date.now() - (h.launchingAt ?? 0) < CLAIM_MS || (h.launchedBy && h.launchedBy !== process.pid && pidAlive(h.launchedBy))) return t;
        changed = true;
        return { ...t, headless: { ...h, launching: false, state: { ...h.state, status: "failed", error: "辦公室在啟動程序時中斷了，不知道它有沒有在跑。先看看 repo 有沒有改動，再決定要不要重新派出。" } } };
      }
      const proc = runProcess(h);
      const running = mayRun(proc);
      const size = isFile(h.log) ? statSync(h.log).size : 0;
      let offset = h.offset ?? 0, st = { ...freshRun(), ...h.state, used: t.used ?? null };
      if (size <= offset && running) return t;
      if (size > offset) {
        const fd = openSync(h.log, "r");
        try {
          // A chunk, made larger as needed until it holds at least one whole line: a long reply is one line.
          let length = Math.min(size - offset, READ_CHUNK), buf, end;
          for (;;) {
            buf = Buffer.alloc(length);
            readSync(fd, buf, 0, length, offset);
            const more = size - offset > length;
            // Whole lines only while the program runs or more is left to read; once it has ended, what it left is all.
            end = running || more ? buf.lastIndexOf(0x0a) + 1 : length;
            if (end > 0 || !more) break;
            length = Math.min(size - offset, length * 2);
          }
          if (end > 0) { st = runStep(t.tool, st, buf.subarray(0, end).toString("utf8")); offset += end; }
        } finally { closeSync(fd); }
      }
      // It has ended only once all it printed has been read.
      if (st.status === "working" && !running && offset >= size) {
        st.status = "failed";
        st.error = proc.alive ? "找不到原本的程序（它的編號已被其他程式使用），辦公室不會再理會這個編號" : st.error || "程式結束了，但沒有交出結果";
      }
      const next = { status: st.status, reply: st.reply, session: st.session, error: st.error };
      if (offset === h.offset && JSON.stringify(next) === JSON.stringify(h.state)) return t;
      changed = true;
      return { ...t, headless: { ...h, offset, state: next }, used: st.used ?? t.used ?? null };
    });
    if (changed) save({ ...state, tasks });
  }

  // A request about a headless run names the run it was made for: one that has since been replaced is refused.
  function sameRun(task, run) {
    if (!task?.headless) return;
    if ((run ?? null) !== (task.headless.run ?? null)) throw new Error("這個畫面顯示的是較早的一次執行，請重新整理再操作。");
  }

  // Sends out the given tasks: now, or held until the task they wait for is finished.
  // Returns { errors, notes }: what failed, and what went differently from what was asked.
  function send(ids) {
    const errors = [], notes = [];
    for (const id of ids) {
      try {
        const task = state.tasks.find((t) => t.id === id);
        if (!task) throw new Error("找不到這個任務");
        const dep = task.start?.type === "after" ? state.tasks.find((t) => t.id === task.start.task) : null;
        if (dep && dep.status !== "accepted") {
          if (!task.repoId) throw new Error("還沒有選 repo");
          save(scheduleTask(state, id));
        } else {
          const note = dispatch(id);
          if (note) notes.push(note);
        }
      } catch (e) {
        errors.push(`${id}：${e.message}`);
      }
    }
    return { errors, notes };
  }

  const meetings = createMeetings({
    get: () => state, save, source, run, read, label, base: `${normPath(dirname(dataFile))}/meetings`, home: normPath(home), trustAt,
    dispatch: (id) => dispatch(id),
  });

  const homeRepo = () => ({ id: "home", path: normPath(home), name: "AI 辦公室", tools: [state.roles.find((r) => r.id === "host")?.tool ?? "claude"] });

  // Folder and provider pairs that would stop at a trust prompt: each repo for the providers it allows, and the
  // office's own folder for the chair's provider.
  function untrustedPairs() {
    const t = trust();
    return [homeRepo(), ...state.repos].flatMap((r) => r.tools.filter((tool) => trustOf(t, r.path, [tool], { codexProject })[tool] === "untrusted")
      .map((tool) => ({ repoId: r.id, tool, name: r.name, path: r.path })));
  }

  // Opens the tool in the folder so the user can answer its trust prompt there. The office never answers it.
  // workspace: put it as a tab of that workspace instead of a new one. Returns the workspace it went into.
  function openTrust(repoId, tool, { focus = false, workspace = null } = {}) {
    const repo = repoId === "home" ? homeRepo() : state.repos.find((r) => r.id === repoId);
    if (!repo) throw new Error("找不到這個 repo");
    if (!TOOLS.includes(tool)) throw new Error(`不認識的工具 ${tool}`);
    // Already open for this folder and tool (a second click, or the page asked twice): bring it forward instead.
    const open = trusting.find((x) => x.repoId === repo.id && x.tool === tool && source().agents.some((a) => a.pane_id === x.pane));
    if (open) { if (focus) { try { run(["agent", "focus", open.pane]); } catch { /* it closed meanwhile */ } } return workspace; }
    const kind = { claude: "claude", codex: "codex", grok: "grok", antigravity: "agy" }[tool];
    const label = `信任｜${repo.name}｜${TOOL_NAME[tool]}`;
    const reply = workspace
      ? run(["tab", "create", "--workspace", workspace, "--cwd", repo.path, "--label", label, "--no-focus"])
      : run(["workspace", "create", "--cwd", repo.path, "--label", focus ? label : "信任確認", focus ? "--focus" : "--no-focus"]);
    const pane = at(reply, "result.root_pane.pane_id");
    try { run(["agent", "start", `trust-${tool}-${repo.id}`, "--kind", kind, "--pane", pane]); } catch { /* held at the very prompt we want the user to see */ }
    trusting = [...trusting.filter((x) => !(x.repoId === repo.id && x.tool === tool)), { repoId: repo.id, tool, path: repo.path, pane }];
    return workspace ?? at(reply, "result.workspace.workspace_id") ?? pane.split(":")[0];
  }

  // The page's whole picture. Tasks that were waiting for another one go out here once their turn has come.
  function view() {
    const now = Date.now();
    let live = source();
    let sent = { errors: [], notes: [] };
    followRuns();
    let before = officeView(state, { ...live, now, seen, settleMs });
    if (before.lost.length || before.gone.length || before.appeared.length) {
      // Lost is recorded once; the user decides whether to send it again (a tool that is not logged in would only fail
      // again). A task whose pane was closed after its agent was seen is over. seenAt: its agent showed up.
      save({ ...state, tasks: state.tasks.map((t) => (before.lost.includes(t.id) ? { ...t, status: "lost" }
        : before.gone.includes(t.id) ? { ...t, status: "closed", closedAt: now }
        : before.appeared.includes(t.id) ? { ...t, seenAt: now } : t)) });
      before = officeView(state, { ...live, now, seen, settleMs });
    }
    watchUsage(live.agents);
    // What each finished task used, read again only when its session's record has changed (after a rework too).
    let usedChanged = false;
    const usedNow = state.tasks.map((t) => {
      if (!before.finished.includes(t.id) || t.headless || t.usedFrozen || t.usedUnknown) return t;
      const a = live.agents.find((x) => x.pane_id === t.pane);
      let end = null;
      try { end = a ? totals(a) : null; } catch { /* unreadable record */ }
      const used = usedBetween(t.usedBefore ?? null, end);
      if (!used || JSON.stringify(used) === JSON.stringify(t.used)) return t;
      usedChanged = true;
      return { ...t, used };
    });
    if (usedChanged) save({ ...state, tasks: usedNow });
    // Meetings move one step: sessions opened, files read, tasks handed on. This may open panes and send prompts.
    const moved = JSON.stringify(state.meetings) + state.tasks.length;
    // A task that has just finished: read the quota once, to see what it used.
    meetings.tick(live, before.finished);
    if (moved !== JSON.stringify(state.meetings) + state.tasks.length) live = source();
    const due = dueTasks(state, before.finished);
    if (due.length) {
      sent = send(due);
      live = source();
    }
    // What blocked panes show, so a folder-trust question can be told apart from other prompts.
    const screens = new Map();
    for (const a of live.agents.filter((x) => x.agent_status === "blocked")) { try { screens.set(a.pane_id, read(a.pane_id)); } catch { /* gone */ } }
    const v = officeView(state, { ...live, now, seen, settleMs, screens });
    seen = track(seen, live.agents, now);
    const installed = skills();
    // Close the panes opened for a trust prompt once the tool has recorded the folder as trusted.
    trusting = trusting.filter((x) => {
      if (trustAt(x.path, x.tool) !== "trusted") return true;
      try { run(["pane", "close", x.pane]); } catch { /* already closed */ }
      return false;
    });
    // Each Claude session's context in use, attached to its desk.
    const contexts = new Map();
    for (const a of live.agents) { try { const c = context(a); if (c) contexts.set(a.pane_id, c); } catch { /* unreadable record */ } }
    const withContext = (list) => list.map((a) => (contexts.has(a.pane) ? { ...a, context: contexts.get(a.pane) } : a));
    const rooms = v.rooms.map((r) => ({ ...r, agents: withContext(r.agents), trust: trustOf(trust(), r.path, r.tools, { codexProject }) }));
    const outside = v.outside.map((g) => ({ ...g, agents: withContext(g.agents) }));
    // The page's version: when office.html changes on disk, open pages reload themselves.
    return { ...v, demo, rooms, outside, usage, untrusted: untrustedPairs(), pageVersion: statSync(`${REPO}/web/office.html`).mtimeMs, assets: Object.fromEntries(Object.entries(assets()).filter(([, d]) => isDir(d)).map(([k]) => [k, true])), home: { path: normPath(home), trust: trustOf(trust(), home, TOOLS, { codexProject }) }, trusting, claudeStatusLine: claudeStatusLine(), ...sent, installed, skills: skillsNow(), roles: state.roles.map((r) => ({ ...r, suggest: recommendSkills(r, installed) })) };
  }

  // What a headless run has done so far, step by step, from its log (its last 2 MB: a long run shows its latest steps),
  // with the repo's own path left out of file names.
  const STEPS_BYTES = 2_000_000, STEPS_MAX = 300;
  function stepsOf(task) {
    const log = task.headless?.log;
    if (!log || !isFile(log)) return [];
    const size = statSync(log).size, from = Math.max(0, size - STEPS_BYTES);
    const fd = openSync(log, "r");
    let text;
    try { const buf = Buffer.alloc(size - from); readSync(fd, buf, 0, buf.length, from); text = buf.toString("utf8"); } finally { closeSync(fd); }
    if (from > 0) text = text.slice(text.indexOf("\n") + 1);
    const repo = state.repos.find((r) => r.id === task.repoId)?.path;
    // Inside the repo: its path left out; the repo folder itself: "."; either slash.
    const forms = repo ? [repo, repo.replaceAll("/", "\\")] : [];
    const strip = (t) => forms.reduce((x, p) => x.split(`${p}/`).join("").split(`${p}\\`).join("").replace(new RegExp(`${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|\\s)`, "g"), "."), t);
    return runSteps(task.tool, text).slice(-STEPS_MAX).map((x) => ({ ...x, text: strip(x.text) }));
  }

  // What the task's agent last said, read from its pane: that reply is the report.
  function resultOf(id) {
    const task = state.tasks.find((t) => t.id === id);
    if (task?.headless) {
      const h = task.headless, status = h.state?.status ?? "working";
      const taken = h.takenOver && source().agents.some((a) => a.pane_id === h.takenOver.pane) ? h.takenOver.pane : null;
      return { title: task.title, what: task.what, pane: null, headless: true, run: h.run ?? null, status, result: h.state?.reply || h.state?.error || "（還沒有輸出）", log: h.log,
        steps: stepsOf(task), session: h.state?.session || null, takenOver: taken, canTakeOver: status !== "working" && Boolean(h.state?.session) && !taken };
    }
    if (!task?.pane) throw new Error("這個任務還沒有派出");
    return { title: task.title, what: task.what, pane: task.pane, result: read(task.pane), closable: closable(task) };
  }
  // A pane the office opened for this one-off task, still open and doing no other task: it may be closed on acceptance.
  // A borrowed session, and a meeting's sessions, are never closed by the office.
  function closable(task) {
    if (!task?.pane || task.reused || task.meeting || task.headless) return false;
    if (state.tasks.some((t) => t.id !== task.id && t.pane === task.pane && t.status === "dispatched")) return false;
    return source().agents.some((a) => a.pane_id === task.pane);
  }

  const routes = [
    ["GET", /^\/api\/state$/, () => view()],
    ["POST", /^\/api\/inspect$/, (m, b) => inspect(b.path)],
    ["POST", /^\/api\/repos$/, (m, b) => {
      const info = inspect(b.path);
      if (!info.exists) throw new Error(`找不到這個資料夾：${info.path || "（空白）"}`);
      save(addRepo(state, { ...b, path: info.path }));
      return view();
    }],
    ["POST", /^\/api\/repos\/([^/]+)$/, (m, b) => { save(updateRepo(state, m[1], b)); return view(); }],
    ["DELETE", /^\/api\/repos\/([^/]+)$/, (m) => { save(removeRepo(state, m[1])); return view(); }],
    ["POST", /^\/api\/roles$/, (m, b) => { save(addRole(state, b)); return view(); }],
    ["DELETE", /^\/api\/roles\/([^/]+)$/, (m) => { save(removeRole(state, m[1])); return view(); }],
    ["POST", /^\/api\/roles\/([^/]+)$/, (m, b) => { save(updateRole(state, m[1], b)); return view(); }],
    ["POST", /^\/api\/tasks$/, (m, b) => {
      const { state: next, created } = openTasks(state, b.tasks ?? [], { now: Date.now() });
      save(next);
      const sent = send(created.filter((c) => c.immediate).map((c) => c.id));
      let v = null;
      try { v = view(); } catch { /* as for dispatch: the page keeps what it has */ }
      return { created, ...sent, view: v };
    }],
    ["POST", /^\/api\/dispatch$/, (m, b) => {
      const sent = send(b.ids ?? []);
      // What happened to each task is the answer; a page refresh that clashes with another office is left to the next poll.
      let v = null;
      try { v = view(); } catch { /* the page keeps what it has */ }
      return { ...sent, view: v };
    }],
    ["GET", /^\/api\/tasks\/([^/]+)\/result$/, (m) => {
      // A headless run is read up to now first, so its steps and where it stands are current.
      try { followRuns(); } catch { /* another office wrote meanwhile: shown as last read */ }
      return resultOf(m[1]);
    }],
    ["POST", /^\/api\/tasks\/([^/]+)\/dismiss$/, (m, b) => {
      followRuns();
      const task = state.tasks.find((t) => t.id === m[1]);
      // A lost task, or a headless run that failed and whose process is gone: the user lets it go.
      const failedRun = task?.headless && task.status === "dispatched" && task.headless.state?.status === "failed";
      if (!task || (task.status !== "lost" && !failedRun)) throw new Error("這個任務不能移除");
      if (failedRun) {
        sameRun(task, b.run);
        if (mayRun(runProcess(task.headless, { check: true }))) throw new Error(`這次執行的程序（編號 ${task.headless.pid}）可能仍在跑，先停止它。`);
      }
      save({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? { ...t, status: "cancelled" } : t)) });
      return view();
    }],
    ["POST", /^\/api\/tasks\/([^/]+)\/stop$/, (m, b) => {
      // What the run has printed by now first: one that has just finished is not stopped and its result is kept.
      followRuns();
      const task = state.tasks.find((t) => t.id === m[1]);
      if (!task?.headless || task.status !== "dispatched") throw new Error("這個任務不是 headless 任務");
      sameRun(task, b.run);
      const h = task.headless;
      if (h.state?.status !== "working") throw new Error(h.state?.status === "done" ? "這次執行剛剛完成了，不用停止" : "這次執行已經結束了");
      const proc = runProcess(h, { check: true });
      if (!proc.ours) {
        // Never end a process the office cannot show is this run's own.
        if (proc.unknown) throw new Error(`無法確認編號 ${h.pid} 是不是這次執行的程序，沒有終止它。請在工作管理員自行檢查。`);
        followRuns();
        return view();
      }
      const ok = stop(h.pid);
      // Stopped only when it is shown to be gone: still its own, or no longer identifiable, counts as still going.
      if (mayRun(runProcess(h, { check: true }))) throw new Error(`停不了這次執行的程序（編號 ${h.pid}${ok ? "" : "，系統拒絕了終止"}），它可能仍在跑。`);
      save({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? { ...t, headless: { ...t.headless, state: { ...t.headless.state, status: "failed", error: "你停止了這個任務" } } } : t)) });
      return view();
    }],
    ["POST", /^\/api\/tasks\/([^/]+)\/send-anyway$/, (m, b) => {
      const task = state.tasks.find((t) => t.id === m[1]);
      if (!task?.quotaHeld) throw new Error("這個任務沒有因額度而暫停");
      // The release is for the hold the page showed: a later hold (another tool, another reading) needs its own.
      if (b.at !== task.quotaHeld.at) throw new Error("這個暫停已經更新了，請重新整理再決定。");
      save({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? { ...t, sendAnyway: true, quotaHeld: null } : t)) });
      // A meeting's task goes out on the meeting's next step, a scheduled one when its turn has come; a one-off task now.
      const sent = task.meeting || task.status === "scheduled" ? { errors: [], notes: [] } : send([task.id]);
      return { ...sent, view: view() };
    }],
    ["POST", /^\/api\/tasks\/([^/]+)\/resend$/, (m, b) => {
      followRuns();
      const task = state.tasks.find((t) => t.id === m[1]);
      const failedRun = task?.headless && task.status === "dispatched" && task.headless.state?.status === "failed";
      if (!task || (task.status !== "lost" && !failedRun)) throw new Error("這個任務不需要重新派出");
      if (failedRun) {
        sameRun(task, b.run);
        // A run that was stopped but whose program still goes would then be working twice on the repo.
        if (mayRun(runProcess(task.headless, { check: true }))) throw new Error(`上一次執行的程序（編號 ${task.headless.pid}）可能仍在跑，先停止它。`);
      }
      // A new start: nothing of the last run, its use or its quota decision carries over.
      // as: sent again another way ("pane" or "headless") than the last time.
      const again = { ...state, tasks: state.tasks.map((t) => (t.id === task.id ? { ...t, status: "queued", pane: null, headless: null, followUp: null, used: null, usedBefore: null, usedUnknown: false, usedFrozen: false, quotaHeld: null, sendAnyway: false } : t)) };
      save(b.as && !task.meeting ? updateTask(again, task.id, { run: b.as }) : again);
      // A meeting's task goes out on the meeting's next step; a one-off task goes now.
      const sent = task.meeting ? { errors: [], notes: [] } : send([task.id]);
      return { ...sent, view: view() };
    }],
    // A headless run that has stopped, taken over in a Herdr pane: the tool opened in the repo on the run's own session,
    // nothing sent. The task stays as it is (it can still be accepted, sent again or let go); the pane is the user's.
    ["POST", /^\/api\/tasks\/([^/]+)\/takeover$/, (m, b) => {
      followRuns();
      const task = state.tasks.find((t) => t.id === m[1]);
      if (!task?.headless || task.status !== "dispatched") throw new Error("這個任務不是 headless 任務");
      sameRun(task, b.run);
      const h = task.headless;
      if (h.state?.status === "working") throw new Error("還在執行中，停止或完成後才能接手");
      if (!h.state?.session) throw new Error("這次執行沒有留下 session，不能接手；可以改用 Herdr pane 重新派出");
      const live = source();
      if (h.takenOver && live.agents.some((a) => a.pane_id === h.takenOver.pane)) throw new Error(`已經在 ${h.takenOver.pane} 接手了`);
      // A stopped run whose program still goes would be writing to the same session.
      if (mayRun(runProcess(h, { check: true }))) throw new Error(`這次執行的程序（編號 ${h.pid}）可能仍在跑，先停止它。`);
      const repo = state.repos.find((r) => r.id === task.repoId);
      if (!repo) throw new Error("找不到這個任務的 repo");
      if (trustAt(repo.path, task.tool) === "untrusted") throw new Error(`「${repo.name}」還沒有信任 ${TOOL_NAME[task.tool]}，先在辦公室按「現在確認」`);
      const notReady = ready(task.tool);
      if (notReady) throw new Error(notReady);
      const role = state.roles.find((r) => r.id === task.role);
      let pane = null;
      for (const step of resumePlan(task, { repo, role, session: h.state.session, ...live })) {
        const reply = run(step.args.map((a) => (a === "{pane}" ? pane : a)));
        if (step.pane) pane = at(reply, step.pane);
        if (step.pane && !pane) throw new Error("Herdr 沒有回覆新 pane 的編號");
      }
      label(pane, takeLabel(task, role));
      saveRun(task.id, h.run, (x) => ({ ...x, takenOver: { pane, at: Date.now() } }));
      return { pane, view: view() };
    }],
    // Not finished: what is still missing goes back to the same session, which already has the task and what it did.
    // A pane task gets it in its pane; a headless run's session is carried on by a new run (the tool's own resume).
    // The task stays one task; each note is kept in followUps.
    ["POST", /^\/api\/tasks\/([^/]+)\/followup$/, (m, b) => {
      followRuns();
      const task = state.tasks.find((t) => t.id === m[1]);
      const note = String(b.note ?? "").trim();
      if (!task || task.meeting) throw new Error("只有零散任務可以這樣接着做；會議的任務由主管退回");
      if (task.status !== "dispatched") throw new Error("這個任務現在不能接着做");
      if (!note) throw new Error("先寫下還差甚麼");
      const repo = state.repos.find((r) => r.id === task.repoId);
      const role = state.roles.find((r) => r.id === task.role);
      const followUps = [...(task.followUps ?? []), { at: Date.now(), note }];
      if (task.headless) {
        sameRun(task, b.run);
        const h = task.headless, st = h.state?.status ?? "working";
        if (st === "working") throw new Error("還在執行中，停下後才能接着做");
        if (!h.state?.session) throw new Error("這次執行沒有留下 session，不能接着做；可以重新派出");
        if (h.takenOver && source().agents.some((a) => a.pane_id === h.takenOver.pane)) throw new Error(`已經在 ${h.takenOver.pane} 接手了，請在那個 pane 接着做`);
        if (mayRun(runProcess(h, { check: true }))) throw new Error(`這次執行的程序（編號 ${h.pid}）可能仍在跑，先停止它。`);
        if (!repo || !isDir(repo.path)) throw new Error("找不到這個任務的 repo 資料夾");
        if (trustAt(repo.path, task.tool) === "untrusted") throw new Error(`「${repo.name}」還沒有信任 ${TOOL_NAME[task.tool]}`);
        save({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? { ...t, status: "queued", followUp: { note, session: h.state.session }, followUps } : t)) });
        try { dispatchHeadless(state.tasks.find((t) => t.id === task.id), repo, role); }
        catch (e) {
          // Nothing started: the task is back as it was, still waiting for acceptance.
          save({ ...state, tasks: state.tasks.map((t) => (t.id === task.id && t.status === "queued" ? { ...task, runs: Math.max(task.runs ?? 0, t.runs ?? 0) } : t)) });
          throw e;
        }
        return view();
      }
      const live = source();
      const agent = live.agents.find((a) => a.pane_id === task.pane);
      if (!agent) throw new Error("原本的 pane 已經關閉，不能在同一個 session 接着做；可以開一個新任務");
      if (["working", "blocked"].includes(agent.agent_status)) throw new Error("這個 session 正在忙，等它停下再接着做");
      if (state.tasks.some((t) => t.id !== task.id && t.pane === task.pane && t.status === "dispatched")) throw new Error("這個 session 已經在做另一個任務");
      run(["agent", "prompt", task.pane, renderFollowUp(task, note)]);
      save({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? { ...t, dispatchedAt: Date.now(), followUps } : t)) });
      label(task.pane, paneLabel(task, role));
      return view();
    }],
    ["POST", /^\/api\/tasks\/([^/]+)\/accept$/, (m, b) => {
      followRuns();
      const task = state.tasks.find((t) => t.id === m[1]);
      // A headless run is accepted only once it has finished well, and only the run the page showed.
      if (task?.headless) {
        sameRun(task, b.run);
        if (task.status !== "dispatched" || task.headless.state?.status !== "done") throw new Error(task.headless.state?.status === "working" ? "還在執行中，完成後才能驗收" : "這次執行失敗了，不能驗收；可以重新派出");
      }
      // close: accepted and its pane closed, only for a pane the office opened for this task alone (checked before saving).
      const shut = Boolean(b.close) && closable(task);
      if (b.close && !shut) throw new Error("這個 pane 不是辦公室為這個任務開的，或者已經關閉，或者還有別的任務在用，不能替你關閉");
      save(acceptTask(state, m[1], Date.now()));
      if (shut) {
        try { run(["pane", "close", task.pane]); } catch { return { ...view(), errors: [`已驗收，但關不到 ${task.pane}，請在 Herdr 手動關閉`] }; }
        return view();
      }
      // A session the office opened stays marked with what it finished; a borrowed one gets its own label back.
      if (task?.pane) label(task.pane, task.reused ? task.prevLabel : doneLabel(task));
      return view();
    }],
    ["POST", /^\/api\/tasks\/([^/]+)$/, (m, b) => { save(updateTask(state, m[1], b)); return view(); }],
    ["DELETE", /^\/api\/tasks\/([^/]+)$/, (m) => { save(removeTask(state, m[1])); return view(); }],
    ["POST", /^\/api\/meetings$/, (m, b) => { mkdirSync(`${normPath(dirname(dataFile))}/meetings`, { recursive: true }); meetings.start(b); return view(); }],
    ["POST", /^\/api\/meetings\/([^/]+)\/say$/, (m, b) => { meetings.say(m[1], b.to, b.text); return view(); }],
    ["POST", /^\/api\/meetings\/([^/]+)\/veto$/, (m, b) => { meetings.veto(m[1], b.no, b.vetoed); return view(); }],
    ["POST", /^\/api\/meetings\/([^/]+)\/finalize$/, (m) => { meetings.finalize(m[1]); return view(); }],
    ["POST", /^\/api\/meetings\/([^/]+)\/setup$/, (m, b) => { meetings.setup(m[1], b); return view(); }],
    ["POST", /^\/api\/meetings\/([^/]+)\/begin$/, (m, b) => { meetings.begin(m[1], b.seats); return view(); }],
    ["POST", /^\/api\/meetings\/([^/]+)\/cancel$/, (m) => { meetings.cancel(m[1]); return view(); }],
    ["POST", /^\/api\/tasks\/([^/]+)\/rework$/, (m, b) => { meetings.rework(m[1], b.note); return view(); }],
    ["POST", /^\/api\/trust$/, (m, b) => { openTrust(b.repoId, b.tool, { focus: true }); return view(); }],
    ["POST", /^\/api\/trust\/all$/, () => {
      // Every untrusted folder and provider at once, as tabs of one workspace, so a new user answers them in one go.
      let ws = null;
      for (const x of untrustedPairs()) ws = openTrust(x.repoId, x.tool, { workspace: ws }) ?? ws;
      return view();
    }],
    ["POST", /^\/api\/claude-quota\/setup$/, () => { setupClaudeQuota(); return view(); }],
    ["POST", /^\/api\/claude-quota\/restore$/, () => { restoreClaudeQuota(); return view(); }],
    ["POST", /^\/api\/focus$/, (m, b) => { run(["agent", "focus", String(b.pane)]); return { ok: true }; }],
    ["POST", /^\/api\/panes\/close$/, (m, b) => {
      sync(true);
      const error = paneCloseError(state, b.pane, source().agents);
      if (error) throw new Error(error);
      run(["pane", "close", b.pane]);
      // A successful external close cannot be rolled back if saving or refreshing fails afterwards.
      const errors = [];
      try { save(markPaneClosed(state, b.pane, Date.now())); }
      catch (e) { errors.push(`pane 已關閉，但任務狀態未儲存：${e.message}`); }
      try { return { ok: true, view: view(), errors }; }
      catch (e) { return { ok: true, errors: [...errors, `pane 已關閉，但畫面未更新：${e.message}`] }; }
    }],
  ];

  const server = createServer((req, res) => {
    const reply = (code, type, body) => { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
    const json = (code, value) => reply(code, "application/json; charset=utf-8", JSON.stringify(value));
    const actual = server.address().port;
    const hosts = [`127.0.0.1:${actual}`, `localhost:${actual}`];
    // Only this machine, addressed by name; a page from another site cannot read or drive the office.
    if (!hosts.includes(req.headers.host)) return json(403, { error: "forbidden" });
    const path = new URL(req.url, "http://x").pathname;
    if (req.method === "GET" && path === "/") {
      return reply(200, "text/html; charset=utf-8", readFileSync(`${REPO}/web/office.html`, "utf8").replace("__OFFICE_TOKEN__", token));
    }
    // The page's translations (web/i18n/<language>.json), read by the page when another language is chosen.
    const words = /^\/i18n\/([a-z]{2}(?:-[a-z]+)?)\.json$/i.exec(path);
    if (req.method === "GET" && words) {
      const file = `${REPO}/web/i18n/${words[1]}.json`;
      return isFile(file) ? reply(200, "application/json; charset=utf-8", readFileSync(file, "utf8")) : json(404, { error: "not found" });
    }
    // Pictures from the user's own asset packs (never in the repo; see data/assets.json). PNG only, inside the folder.
    const pic = /^\/assets\/([a-z0-9_-]+)\/(.+\.png)$/i.exec(path);
    if (req.method === "GET" && pic) {
      // Only a pack the user named (not a name every object has, such as toString), and only a file really inside
      // its folder once links are followed. Any trouble is "not found": a request never stops the office.
      try {
        const packs = assets();
        const root = Object.hasOwn(packs, pic[1]) && typeof packs[pic[1]] === "string" ? packs[pic[1]] : null;
        if (!root) return json(404, { error: "not found" });
        const rel = decodeURIComponent(pic[2]);
        const inside = (p, dir) => normPath(p).toLowerCase().startsWith(`${normPath(dir).toLowerCase()}/`);
        const file = resolve(root, rel);
        if (!inside(file, resolve(root)) || !isFile(file) || !inside(realpathSync(file), realpathSync(root))) return json(404, { error: "not found" });
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=3600" });
        return res.end(readFileSync(file));
      } catch { return json(404, { error: "not found" }); }
    }
    if (!path.startsWith("/api/")) return json(404, { error: "not found" });
    if (req.headers["x-office-token"] !== token) return json(403, { error: "這個頁面已過期，請重新整理。" });
    if (req.headers.origin && !hosts.map((h) => `http://${h}`).includes(req.headers.origin)) return json(403, { error: "forbidden" });
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; if (raw.length > 1_000_000) req.destroy(); });
    req.on("end", () => {
      try {
        sync();
        for (const [method, pattern, handler] of routes) {
          const m = method === req.method && pattern.exec(path);
          if (m) return Promise.resolve(handler(m.map(decodeURIComponent), raw ? JSON.parse(raw) : {})).then((out) => json(200, out), (e) => json(400, { error: e.message }));
        }
        return json(404, { error: "not found" });
      } catch (e) {
        return json(400, { error: e.message });
      }
    });
  });
  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => ok(server));
  });
}

const runDirectly = process.argv[1] && normPath(resolve(process.argv[1])) === normPath(fileURLToPath(import.meta.url));

// Keeping itself up to date: run as a plain `node bin/office.mjs`, the office starts the real server as a child
// under Node's own file watcher, which restarts it whenever a file in bin/ or core/ changes. Open pages reload
// themselves when that happens (see web/office.html). --no-watch runs the server directly.
if (runDirectly && process.argv.includes("--demo")) {
  // Demo mode: no Herdr, no AI tool, nothing spent; a made-up office in a temporary folder (see core/demo.mjs).
  const { demoWorld, seedDemo } = await import("../core/demo.mjs");
  const i = process.argv.indexOf("--port");
  const l = process.argv.indexOf("--lang"); // the demo's made-up content: zh or en (default: the system's language)
  const world = demoWorld({ lang: l === -1 ? undefined : process.argv[l + 1] });
  try {
    const server = await startOffice({ port: i === -1 ? 8787 : Number(process.argv[i + 1]), ...world.options });
    const base = `http://127.0.0.1:${server.address().port}`;
    await seedDemo(base, world);
    process.stdout.write(`AI Office (demo) / AI 辦公室（示範模式）：${base}/\nNo Herdr, no AI, nothing spent. Data in ${world.dir}, deleted on exit. Ctrl+C to stop.\n不會呼叫 Herdr 或任何 AI，不花任何額度；資料在上面的資料夾，停止時會刪除。Ctrl+C 停止。\n`);
    // Its made-up data goes with it.
    const end = () => { world.close(); server.close(); try { rmSync(world.dir, { recursive: true, force: true }); } catch { /* left in the temp folder */ } process.exit(0); };
    for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, end);
  } catch (e) {
    world.close();
    process.stderr.write(`${e.code === "EADDRINUSE" ? "這個 port 已被佔用，用 --port 換一個。" : e.message}\n`);
    process.exitCode = 1;
  }
} else if (runDirectly && !process.env.OFFICE_SERVER && !process.argv.includes("--no-watch")) {
  const child = spawn(process.execPath, ["--watch-path", `${REPO}/bin`, "--watch-path", `${REPO}/core`, "--watch-preserve-output", fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit", env: { ...process.env, OFFICE_SERVER: "1" },
  });
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill());
  child.on("exit", (code) => process.exit(code ?? 0));
} else if (runDirectly) {
  const i = process.argv.indexOf("--port");
  const d = process.argv.indexOf("--data"); // another data file, for trying things without touching the real office
  try {
    herdrSource(); // fail now, with a clear message, rather than on the page
    const server = await startOffice({ port: i === -1 ? 8787 : Number(process.argv[i + 1]), ...(d === -1 ? {} : { dataFile: normPath(resolve(process.argv[d + 1])) }) });
    process.stdout.write(`AI 辦公室：http://127.0.0.1:${server.address().port}/　（程式更新時會自動重啟；Ctrl+C 停止）\n`);
  } catch (e) {
    process.stderr.write(`${e.code === "EADDRINUSE" ? "這個 port 已被佔用，用 --port 換一個。" : e.message}\n`);
    process.exitCode = 1;
  }
}
