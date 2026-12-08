import test from "node:test";
import assert from "node:assert/strict";
import { paneCloseError, markPaneClosed } from "../core/office/panes.mjs";

const pane = "w1:p1";
const agents = [{ pane_id: pane, agent_status: "working" }];
const state = () => ({ tasks: [], sessions: { host: null, heads: {} } });

test("pane close requires a live pane and protects resident sessions", () => {
  const s = state();
  assert.equal(paneCloseError(s, pane, agents), null);
  for (const invalid of [undefined, null, {}, "", "w1:p2", "--all", "headless:t1"]) {
    assert.ok(paneCloseError(s, invalid, agents));
  }
  assert.match(paneCloseError({ ...s, sessions: { host: { pane }, heads: {} } }, pane, agents), /主持|主管/);
  assert.match(paneCloseError({ ...s, sessions: { host: null, heads: { r1: { pane } } } }, pane, agents), /主持|主管/);
});

test("pane close protects unfinished meeting work, even when the pane looks idle", () => {
  for (const status of ["dispatched", "delivered", "escalated", "lost"]) {
    const s = { ...state(), tasks: [{ pane, status, meeting: "m1" }] };
    assert.match(paneCloseError(s, pane, agents), /會議任務/);
  }
  for (const status of ["accepted", "cancelled", "closed"]) {
    assert.equal(paneCloseError({ ...state(), tasks: [{ pane, status, meeting: "m1" }] }, pane, agents), null);
  }
});

test("closing a pane ends only its unfinished pane tasks without accepting them", () => {
  const s = { ...state(), tasks: [
    { id: "t1", pane, status: "dispatched", reused: true },
    { id: "t2", pane, status: "lost" },
    { id: "t3", pane, status: "accepted" },
    { id: "t4", pane: "w2:p1", status: "dispatched" },
    { id: "t5", pane: null, status: "dispatched", headless: { takenOver: { pane } } },
  ] };
  const snapshot = structuredClone(s);
  const closed = markPaneClosed(s, pane, 123);
  assert.deepEqual(closed.tasks.map((t) => t.status), ["closed", "closed", "accepted", "dispatched", "dispatched"]);
  assert.equal(closed.tasks[0].closedAt, 123);
  assert.equal(closed.tasks[1].closedAt, 123);
  assert.deepEqual(s, snapshot);
});
