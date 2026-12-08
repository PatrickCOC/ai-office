import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../web/office.html", import.meta.url), "utf8");
function controls({ confirm = true, fail = false } = {}) {
  const calls = [], notices = [];
  let closed = false;
  const context = vm.createContext({
    h: (tag, props, ...kids) => ({ tag, ...props, kids: kids.flat().filter((x) => x != null) }),
    confirm: (text) => { notices.push(text); return confirm; },
    api: async (...args) => { calls.push(args); if (fail) throw new Error("關閉失敗"); return { ok: true }; },
    $: () => ({ close: () => { closed = true; } }),
    say: () => {}, render: () => {}, S: {},
    // The page's translation; the Chinese is what these tests check.
    tr: (s) => s,
  });
  const source = html.match(/function paneCloseControl\(a\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(source, "the person dialog needs a pane close control");
  vm.runInContext(source, context);
  return { make: (a) => context.paneCloseControl(a), calls, notices, closed: () => closed };
}

test("pane control confirms the exact pane and cancellation sends nothing", async () => {
  const ui = controls({ confirm: false });
  const control = ui.make({ pane: "w1:p1", status: "working" });
  const button = control.kids.find((x) => x.tag === "button");
  await button.onclick();
  assert.match(ui.notices[0], /w1:p1/);
  assert.match(ui.notices[0], /中止/);
  assert.equal(ui.calls.length, 0);
  assert.equal(ui.closed(), false);
});

test("pane control closes only the selected pane and keeps errors visible in the dialog", async () => {
  for (const fail of [false, true]) {
    const ui = controls({ fail });
    const control = ui.make({ pane: "w1:p1" });
    const button = control.kids.find((x) => x.tag === "button");
    await button.onclick();
    assert.equal(JSON.stringify(ui.calls), JSON.stringify([["POST", "/api/panes/close", { pane: "w1:p1" }]]));
    assert.equal(ui.closed(), !fail);
    if (fail) {
      const error = control.kids.find((x) => x.role === "alert");
      assert.equal(error.hidden, false);
      assert.equal(error.textContent, "關閉失敗");
    }
  }
});

test("pane control omits headless runs and disables protected panes", () => {
  const ui = controls();
  assert.equal(ui.make({ pane: "headless:t1", headless: true }), null);
  assert.equal(ui.make({}), null);
  const control = ui.make({ pane: "w1:p1", closePaneReason: "會議使用中" });
  assert.equal(control.kids.find((x) => x.tag === "button").disabled, true);
});

test("the office page script remains valid JavaScript", () => {
  new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
});
