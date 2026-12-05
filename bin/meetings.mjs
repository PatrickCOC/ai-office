// Runs meetings for the office server. The office is the meeting's secretary: it tells the chair and the repo
// heads what to do, waits for the file each one writes, reads it and moves on. One `tick` per page poll.
//
//   starting  open the chair's and the heads' sessions, then ask each head for a report
//   reports   wait for the reports, then ask the chair for the plan
//   draft     wait for the plan (plan.md) and read it
//   open      the user talks, vetoes lines, or finalizes
//   split     wait for each head to split its lines into tasks
//   running   dispatch tasks whose turn has come, hand finished ones to the head, act on its verdict
//   summary   wait for the chair's summary
//   closed    sessions cleared for the next meeting
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { doneLabel, KIND, sessionPlan } from "../core/office/dispatch.mjs";
import { blockers, parsePlan, parseSplit, parseVerdict, prompts } from "../core/office/meeting.mjs";
import { defaultModel, EFFORTS, MODELS, TOOL_NAME, TOOLS } from "../core/office/state.mjs";

// How each tool starts a fresh conversation in the same session.
const CLEAR = { claude: "/clear", codex: "/new", grok: "/clear", antigravity: "/clear" };
const MAX_FIXES = 2;        // times an agent is asked to repair a file the office cannot read
const MAX_REJECTIONS = 2;   // returns by the head before the task goes to the user
const at = (obj, path) => path.split(".").reduce((o, k) => o?.[k], obj);
const tail = (text, n = 3000) => (text.length > n ? `…\n${text.slice(-n)}` : text);
const titleOf = (what) => { const line = what.trim().split(/\r?\n/)[0].trim(); return line.length > 60 ? `${line.slice(0, 59)}…` : line; };
// A file counts as answered when it has changed since the request went out: its time then is kept as a mark.
const stamp = (file) => (existsSync(file) ? statSync(file).mtimeMs : 0);
const changed = (file, mark) => existsSync(file) && statSync(file).mtimeMs !== (mark ?? 0);
const text = (file) => readFileSync(file, "utf8").replace(/^﻿/, "").trim();

// io: { get, save, source, run, read, base, dispatch, label, now }
export function createMeetings(io) {
  const now = () => (io.now ? io.now() : Date.now());
  const meetingOf = (id) => { const m = io.get().meetings.find((x) => x.id === id); if (!m) throw new Error(`找不到會議 ${id}`); return m; };
  const patch = (id, change) => io.save({ ...io.get(), meetings: io.get().meetings.map((m) => (m.id === id ? { ...m, ...(typeof change === "function" ? change(m) : change) } : m)) });
  const patchTask = (id, change) => io.save({ ...io.get(), tasks: io.get().tasks.map((t) => (t.id === id ? { ...t, ...change } : t)) });
  const log = (id, who, words) => patch(id, (m) => ({ log: [...m.log, { who, text: words, at: now() }] }));
  const repoOf = (id) => io.get().repos.find((r) => r.id === id);
  const files = (m) => ({ plan: `${m.dir}/plan.md`, summary: `${m.dir}/summary.md`, report: (rid) => `${m.dir}/${rid}.report.md`, tasks: (rid) => `${m.dir}/${rid}.tasks.md`, qa: (tid) => `${m.dir}/qa/${tid}.md` });

  // ---- resident sessions ----
  // The AI a seat uses in this meeting: what the user picked when starting it, else the role's default.
  const seatOf = (kind, repo) => {
    const m = io.get().meetings.findLast((x) => x.status !== "closed" && x.status !== "gathering");
    const picked = m?.seats?.[kind === "host" ? "host" : repo?.id];
    return picked?.tool ? picked : settingsFor(kind, repo);
  };
  const settingsFor = (kind, repo) => {
    const role = io.get().roles.find((r) => r.id === kind);
    const tool = !repo || repo.tools.includes(role.tool) ? role.tool : repo.tools[0];
    return tool === role.tool ? { tool, model: role.model, effort: role.effort } : { tool, model: defaultModel(kind, tool), effort: "" };
  };
  const sessionOf = (kind, repo) => (kind === "host" ? io.get().sessions.host : io.get().sessions.heads[repo.id]) ?? null;
  const alive = (s, live) => Boolean(s && live.agents.some((a) => a.pane_id === s.pane));
  const free = (s, live) => { const a = s && live.agents.find((x) => x.pane_id === s.pane); return Boolean(a) && (a.agent_status === "idle" || a.agent_status === "done"); };

  function remember(kind, repo, session) {
    const s = io.get().sessions;
    io.save({ ...io.get(), sessions: kind === "host" ? { ...s, host: session } : { ...s, heads: { ...s.heads, [repo.id]: session } } });
  }

  // Opens the session if it is not there. Returns true when one had to be opened (it takes a while).
  function ensure(kind, repo, live) {
    const cfg = seatOf(kind, repo);
    const same = (s) => s && s.tool === cfg.tool && (s.model ?? "") === (cfg.model ?? "") && (s.effort ?? "") === (cfg.effort ?? "");
    const had = sessionOf(kind, repo);
    if (alive(had, live)) {
      if (same(had) || had.model === undefined && had.tool === cfg.tool) return false;
      // The user picked another AI for this seat: close the old resident if it is not busy, and open the new one.
      const a = live.agents.find((x) => x.pane_id === had.pane);
      if (a && (a.agent_status === "idle" || a.agent_status === "done")) { try { io.run(["pane", "close", had.pane]); } catch { /* already gone */ } }
    }
    const name = kind === "host" ? "host" : `head-${repo.id}`;
    const known = !alive(had, live) && live.agents.find((a) => a.name === name && a.agent === (KIND[cfg.tool] ?? cfg.tool)); // still open from before, only our record was lost
    if (known) { remember(kind, repo, { pane: known.pane_id, name, tool: cfg.tool, model: cfg.model ?? "", effort: cfg.effort ?? "" }); return false; }
    const plan = sessionPlan({
      name, ...cfg, ...live,
      label: kind === "host" ? "主持" : `主管｜${repo.name}`,
      path: kind === "host" ? io.home : repo.path,
      workspace: kind === "host" ? "AI 辦公室" : repo.name,
    });
    let pane = null;
    for (const one of plan) {
      try {
        const reply = io.run(one.args.map((a) => (a === "{pane}" ? pane : a)));
        if (one.pane) pane = at(reply, one.pane);
      } catch (e) {
        if (one.args[0] === "pane") continue; // a label is only a convenience
        // Started, but held at a prompt (the folder-trust question, for one): keep it and wait for the user.
        if (one.args[1] === "start" && pane && /not ready|blocked/i.test(e.message)) break;
        throw e;
      }
    }
    remember(kind, repo, { pane, name, tool: cfg.tool, model: cfg.model ?? "", effort: cfg.effort ?? "" });
    return true;
  }
  const tell = (session, message) => {
    if (!session) throw new Error("這個 session 還沒有開好");
    io.run(["agent", "prompt", session.pane, message]);
  };

  // ---- what the user does ----
  // Calls the meeting: it waits in 召集, opening and sending nothing, until the user asks the chair to start (begin).
  // seats: each seat's AI as picked in the call-meeting form.
  function start({ title, agenda, repoIds, seats }) {
    const state = io.get();
    if (!String(agenda ?? "").trim()) throw new Error("請填寫議題");
    const ids = [...new Set(repoIds ?? [])];
    if (!ids.length) throw new Error("請選擇至少一個參加的部門");
    for (const id of ids) if (!state.repos.some((r) => r.id === id)) throw new Error(`找不到 repo ${id}`);
    if (state.meetings.some((x) => x.status !== "closed")) throw new Error("已經有一個會議在進行，先結束或取消它");
    const n = (state.seq.meeting ?? 0) + 1;
    const id = `m${n}`;
    const dir = `${io.base}/${id}`;
    const m = {
      id, title: String(title ?? "").trim() || titleOf(agenda), agenda: agenda.trim(), repoIds: ids, dir, status: "gathering",
      // Each seat's AI, the role's default until the user changes it; nothing opens until the user starts the meeting.
      seats: Object.fromEntries([["host", settingsFor("host", null)], ...ids.map((rid) => [rid, settingsFor("head", repoOf(rid))])]),
      round: 0, log: [{ who: "you", text: agenda.trim(), at: now() }], items: [], question: "", reports: {},
      waiting: [], mark: 0, marks: {}, fixes: {}, note: "", createdAt: now(),
    };
    if (seats) m.seats = pickSeats(m, seats); // throws before anything is saved
    io.save({ ...state, seq: { ...state.seq, meeting: n }, meetings: [...state.meetings, m] });
    return id;
  }

  // Before the start the user may change who takes part and each seat's AI. A department added gets its role's
  // default; one removed drops its seat.
  function setup(id, { repoIds, seats } = {}) {
    const m = meetingOf(id);
    if (m.status !== "gathering") throw new Error("會議已經開始，不能再改參加者");
    let ids = m.repoIds;
    if (repoIds !== undefined) {
      ids = [...new Set(repoIds)];
      if (!ids.length) throw new Error("請選擇至少一個參加的部門");
      for (const rid of ids) if (!repoOf(rid)) throw new Error(`找不到 repo ${rid}`);
    }
    const base = Object.fromEntries([["host", m.seats.host], ...ids.map((rid) => [rid, m.seats[rid] ?? settingsFor("head", repoOf(rid))])]);
    patch(id, { repoIds: ids, seats: pickSeats({ ...m, seats: base }, seats) });
  }

  // The user asks the chair to start: only now are sessions opened and prompts sent.
  function begin(id, seats = {}) {
    const m = meetingOf(id);
    if (m.status !== "gathering") throw new Error("會議已經開始了");
    const chosen = pickSeats(m, seats);
    // Every session the meeting opens must be able to start without a trust prompt; ask for it now, not midway.
    const need = Object.entries(chosen).map(([k, v]) => (k === "host" ? { name: "主持（辦公室資料夾）", path: io.home, tool: v.tool } : { name: `${repoOf(k).name}主管`, path: repoOf(k).path, tool: v.tool }));
    const missing = need.filter((x) => io.trustAt(x.path, x.tool) === "untrusted");
    if (missing.length) throw new Error(`開會前要先信任這些資料夾：${missing.map((x) => `${x.name} 用 ${TOOL_NAME[x.tool]}`).join("、")}。在辦公室按「全部確認」，每個資料夾只需一次。`);
    mkdirSync(`${m.dir}/qa`, { recursive: true });
    log(id, "you", "請主持開始會議。");
    patch(id, { seats: chosen, status: "starting" });
  }

  // Each seat's AI from the user's picks over what the meeting has, checked against what each repo allows.
  function pickSeats(m, seats) {
    const chosen = { ...m.seats };
    for (const [k, v] of Object.entries(seats ?? {})) {
      if (!Object.hasOwn(chosen, k) || !v?.tool) continue;
      // Only known tools, models and efforts, as for tasks and roles: they become a tool's command-line options.
      if (!TOOLS.includes(v.tool)) throw new Error(`不認識的工具 ${v.tool}`);
      const model = v.model ?? "", effort = v.effort ?? "";
      if (model !== "" && !MODELS[v.tool]?.includes(model)) throw new Error(`${TOOL_NAME[v.tool]} 沒有模型 ${model}`);
      if (effort !== "" && !EFFORTS[v.tool]?.includes(effort)) throw new Error(`${TOOL_NAME[v.tool]} 沒有 effort ${effort}`);
      const repo = k === "host" ? null : repoOf(k);
      if (repo && !repo.tools.includes(v.tool)) throw new Error(`「${repo.name}」不允許用 ${TOOL_NAME[v.tool] ?? v.tool}`);
      chosen[k] = { tool: v.tool, model, effort };
    }
    return chosen;
  }

  function say(id, to, message) {
    const m = meetingOf(id);
    const f = files(m);
    const words = String(message ?? "").trim();
    if (!words) throw new Error("請輸入要說的話");
    if (m.status !== "open") throw new Error("現在不能插話：會議正在等其他人回覆，或已經定案");
    if (to === "host") {
      tell(io.get().sessions.host, prompts.revise(m, words, m.items.filter((i) => i.vetoed)));
      log(id, "you", words);
      patch(id, { status: "draft", mark: stamp(f.plan), question: "" });
    } else {
      const repo = repoOf(to);
      if (!repo || !m.repoIds.includes(to)) throw new Error("這個部門沒有參加會議");
      tell(io.get().sessions.heads[to], prompts.ask(m, repo, words));
      log(id, "you", `（對${repo.name}主管）${words}`);
      patch(id, { status: "reports", waiting: [to], marks: { ...m.marks, [to]: stamp(f.report(to)) } });
    }
  }

  function veto(id, no, vetoed) {
    const m = meetingOf(id);
    if (m.status !== "open") throw new Error("總表已經定案，或正在修訂");
    if (!m.items.some((i) => i.no === Number(no))) throw new Error(`總表沒有第 ${no} 項`);
    patch(id, { items: m.items.map((i) => (i.no === Number(no) ? { ...i, vetoed: Boolean(vetoed) } : i)) });
  }

  function finalize(id) {
    const m = meetingOf(id);
    const f = files(m);
    if (m.status !== "open") throw new Error("現在不能定案：會議正在等其他人回覆");
    const active = m.items.filter((i) => !i.vetoed);
    if (!active.length) throw new Error("總表內沒有要做的事");
    const state = io.get();
    const name = (rid) => repoOf(rid).name;
    // The plan as agreed, in one file: the chair's lines minus what the user vetoed.
    writeFileSync(`${m.dir}/plan.final.md`, [
      `# ${m.title}：總表`, "", `議題：${m.agenda}`, "", "| 編號 | 部門 | 要做的事 | 先後 |", "|---|---|---|---|",
      ...active.map((i) => `| ${i.no} | ${name(i.repoId)} | ${i.text} | ${i.after.filter((a) => active.some((x) => x.no === a)).join("、") || "—"} |`), "",
    ].join("\n"));
    const involved = [...new Set(active.map((i) => i.repoId))];
    const marks = { ...m.marks };
    for (const rid of involved) {
      marks[rid] = stamp(f.tasks(rid));
      tell(state.sessions.heads[rid], prompts.split(m, state, repoOf(rid), active.filter((i) => i.repoId === rid)));
    }
    log(id, "you", `定案：${active.length} 項，交給 ${involved.map(name).join("、")}。`);
    patch(id, { status: "split", waiting: involved, marks, question: "", fixes: {} });
  }

  // The user sends a task the head could not settle back to its worker, with their own instruction.
  function rework(taskId, note) {
    const task = io.get().tasks.find((t) => t.id === taskId);
    if (!task || task.status !== "escalated") throw new Error("這個任務不在等你決定");
    io.run(["agent", "prompt", task.pane, prompts.rework(task, String(note ?? "").trim() || task.qa?.at(-1)?.reason)]);
    patchTask(taskId, { status: "dispatched", dispatchedAt: now(), rejections: 0, qaFixed: false });
  }

  // Codex, asked for a new conversation inside a git repo, asks whether to open a new worktree. The resident session
  // stays where it is: the first choice, the current folder, is picked. Nothing else on its screen is ever answered.
  const WORKTREE = /Where should the new conversation run\?/;
  function keepFolder(live) {
    const s = io.get().sessions;
    for (const one of [s.host, ...Object.values(s.heads ?? {})]) {
      const a = one && live.agents.find((x) => x.pane_id === one.pane);
      if (!a || a.agent_status !== "blocked") continue;
      let screen = "";
      try { screen = io.read(one.pane); } catch { continue; }
      if (WORKTREE.test(screen)) { try { io.run(["agent", "send-keys", one.pane, "enter"]); } catch { /* try again next time */ } }
    }
  }

  // ---- one step forward ----
  // live: what Herdr reports now. finished: ids of dispatched tasks whose agent has stopped working.
  function tick(live, finished) {
    keepFolder(live);
    for (const { id } of io.get().meetings.filter((m) => !["closed", "open", "gathering"].includes(m.status))) {
      try {
        step(id, live, finished);
        if (meetingOf(id).note) patch(id, { note: "" });
      } catch (e) {
        patch(id, { note: e.message });
      }
    }
  }

  function step(id, live, finished) {
    let m = meetingOf(id);
    const f = files(m);
    const repos = m.repoIds.map(repoOf).filter(Boolean);
    const host = () => io.get().sessions.host;
    const head = (rid) => io.get().sessions.heads[rid];

    if (m.status === "starting") {
      if (ensure("host", null, live)) return; // one new session per tick keeps each page poll short
      for (const r of repos) if (ensure("head", r, live)) return;
      // Everyone must be ready for input; one held at a prompt waits for the user (it shows under 等你處理).
      if (![host(), ...repos.map((r) => head(r.id))].every((s) => free(s, live))) return;
      const marks = {};
      for (const r of repos) {
        marks[r.id] = stamp(f.report(r.id));
        tell(head(r.id), prompts.report(m, r));
      }
      return patch(id, { status: "reports", waiting: repos.map((r) => r.id), marks });
    }

    if (m.status === "reports") {
      for (const rid of m.waiting) {
        if (!changed(f.report(rid), m.marks[rid]) || !free(head(rid), live)) continue;
        const report = text(f.report(rid));
        log(id, rid, report);
        patch(id, (x) => ({ reports: { ...x.reports, [rid]: report }, waiting: x.waiting.filter((w) => w !== rid) }));
      }
      m = meetingOf(id);
      if (m.waiting.length || !free(host(), live)) return;
      const added = m.round > 0 ? m.log.at(-1) : null; // a head answered the user mid-meeting
      const mark = stamp(f.plan);
      tell(host(), added ? prompts.revise(m, `「${repoOf(added.who)?.name}」主管補充：${added.text}`, m.items.filter((i) => i.vetoed)) : prompts.draft(m, repos, m.reports));
      return patch(id, { status: "draft", mark });
    }

    if (m.status === "draft") {
      if (!changed(f.plan, m.mark) || !free(host(), live)) return;
      const plan = parsePlan(text(f.plan), repos);
      if (plan.errors.length) {
        if ((m.fixes.plan ?? 0) >= MAX_FIXES) throw new Error(`主持寫的總表讀不到：${plan.errors.join("；")}`);
        const mark = stamp(f.plan);
        tell(host(), prompts.fix(f.plan, plan.errors));
        return patch(id, { mark, fixes: { ...m.fixes, plan: (m.fixes.plan ?? 0) + 1 } });
      }
      patch(id, { items: plan.items.map((i) => ({ ...i, vetoed: false })), question: plan.question, round: m.round + 1, status: "open", fixes: {} });
      return log(id, "host", `總表第 ${m.round + 1} 版，共 ${plan.items.length} 項。${plan.question ? `\n想問你：${plan.question}` : ""}`);
    }

    if (m.status === "split") {
      for (const rid of m.waiting) {
        const file = f.tasks(rid);
        if (!changed(file, m.marks[rid]) || !free(head(rid), live)) continue;
        const split = parseSplit(text(file), { state: io.get(), repo: repoOf(rid), items: m.items });
        if (split.errors.length) {
          if ((m.fixes[rid] ?? 0) >= MAX_FIXES) throw new Error(`「${repoOf(rid).name}」主管寫的任務表讀不到：${split.errors.join("；")}`);
          const mark = stamp(file);
          tell(head(rid), prompts.fix(file, split.errors));
          patch(id, (x) => ({ marks: { ...x.marks, [rid]: mark }, fixes: { ...x.fixes, [rid]: (x.fixes[rid] ?? 0) + 1 } }));
          continue;
        }
        const state = io.get();
        let n = state.seq.task;
        const tasks = split.rows.map((r) => ({
          id: `t${++n}`, what: r.what, title: titleOf(r.what), repoId: rid, role: r.role, tool: r.tool, model: r.model, effort: r.effort, reuse: true,
          status: "queued", start: { type: "now" }, group: null, step: 1, steps: 1, createdAt: now(), after: [], allow: [...state.defaults.allow],
          meeting: id, item: r.item, no: r.no, waits: r.waits, rejections: 0, qa: [],
        }));
        io.save({ ...state, seq: { ...state.seq, task: n }, tasks: [...state.tasks, ...tasks] });
        patch(id, (x) => ({ waiting: x.waiting.filter((w) => w !== rid) }));
        log(id, rid, `已拆成 ${tasks.length} 個任務：${tasks.map((t) => `${t.id} ${t.title}`).join("；")}`);
      }
      if (!meetingOf(id).waiting.length) patch(id, { status: "running" });
      return;
    }

    if (m.status === "running") {
      const mine = () => io.get().tasks.filter((t) => t.meeting === id);
      // A task that cannot go out yet (its tool's quota is held, or the tool is not ready) waits on its own; the other
      // tasks still go out and deliveries are still checked. What held it is shown on the meeting.
      const held = [];
      for (const t of mine().filter((x) => x.status === "queued")) {
        if (blockers(t, mine(), m.items).length) continue;
        try { io.dispatch(t.id); } catch (e) {
          // A quota hold has its own entry under 等你處理, with the button to send it anyway.
          if (!io.get().tasks.find((x) => x.id === t.id)?.quotaHeld) held.push(`${t.id}：${e.message}`);
        }
      }
      const heldText = held.join("；");
      if (heldText !== (meetingOf(id).held ?? "")) patch(id, { held: heldText });
      for (const { id: tid } of mine()) {
        const t = io.get().tasks.find((x) => x.id === tid);
        const boss = head(t.repoId);
        if (t.status === "dispatched" && finished.includes(t.id)) {
          // The head checks one delivery at a time.
          if (!free(boss, live) || mine().some((x) => x.repoId === t.repoId && x.status === "delivered")) continue;
          const qaMark = stamp(f.qa(t.id));
          tell(boss, prompts.qa(m, t, tail(io.read(t.pane))));
          patchTask(t.id, { status: "delivered", qaMark });
        } else if (t.status === "delivered" && changed(f.qa(t.id), t.qaMark) && free(boss, live)) {
          const verdict = parseVerdict(text(f.qa(t.id)));
          const record = [...(t.qa ?? []), { ok: verdict.ok, reason: verdict.reason, at: now() }];
          if (verdict.ok === true) {
            patchTask(t.id, { status: "accepted", acceptedAt: now(), qa: record });
            io.label(t.pane, doneLabel(t));
          } else if (verdict.ok === null) {
            if (t.qaFixed) { patchTask(t.id, { status: "escalated", qa: record }); continue; }
            const qaMark = stamp(f.qa(t.id));
            tell(boss, prompts.fix(f.qa(t.id), ["第一行必須是「驗收：通過」或「驗收：退回」"]));
            patchTask(t.id, { qaFixed: true, qaMark });
          } else if (t.rejections + 1 >= MAX_REJECTIONS) {
            patchTask(t.id, { status: "escalated", rejections: t.rejections + 1, qa: record });
          } else {
            io.run(["agent", "prompt", t.pane, prompts.rework(t, verdict.reason)]);
            patchTask(t.id, { status: "dispatched", dispatchedAt: now(), rejections: t.rejections + 1, qa: record });
          }
        }
      }
      const all = mine();
      if (!all.length || !all.every((t) => t.status === "accepted") || !free(host(), live)) return;
      const lines = all.map((t) => `- ${repoOf(t.repoId)?.name}：${t.id} ${t.title}（${TOOL_NAME[t.tool] ?? t.tool}）已驗收。${(t.qa.at(-1)?.reason ?? "").split("\n")[0]}`);
      const mark = stamp(f.summary);
      tell(host(), prompts.summary(m, lines));
      return patch(id, { status: "summary", mark });
    }

    if (m.status === "summary") {
      if (!changed(f.summary, m.mark) || !free(host(), live)) return;
      log(id, "host", text(f.summary));
      patch(id, { status: "closed", closedAt: now() });
      // The heads stay, but start the next meeting with an empty conversation.
      clearSessions(m, live);
    }
  }

  // The user calls the meeting off at any stage: tasks not yet accepted are cancelled, an agent still working on one
  // is interrupted (Escape), and the chair and heads start the next meeting with an empty conversation.
  function cancel(id) {
    const m = meetingOf(id);
    if (m.status === "closed") throw new Error("會議已經結束");
    const live = io.source();
    for (const t of io.get().tasks.filter((x) => x.meeting === id && x.status !== "accepted")) {
      const a = t.pane && live.agents.find((x) => x.pane_id === t.pane);
      if (t.status === "dispatched" && a && ["working", "blocked"].includes(a.agent_status)) {
        try { io.run(["agent", "send-keys", t.pane, "escape"]); } catch { /* it may have just stopped */ }
      }
      patchTask(t.id, { status: "cancelled" });
    }
    log(id, "you", "取消會議。");
    patch(id, { status: "closed", cancelled: true, closedAt: now(), question: "", note: "" });
    if (m.status !== "gathering") clearSessions(m, live);
  }

  function clearSessions(m, live) {
    for (const s of [io.get().sessions.host, ...m.repoIds.map((rid) => io.get().sessions.heads[rid])]) {
      if (!s || !alive(s, live)) continue;
      try { io.run(["agent", "prompt", s.pane, CLEAR[s.tool] ?? "/clear"]); } catch { /* it will simply carry its history */ }
    }
  }

  return { start, setup, begin, say, veto, finalize, rework, tick, cancel };
}
