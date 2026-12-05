// Demo mode: the office with everything outside it pretended. It must start, show its sample office, and let a task
// be finished, sent back and accepted without Herdr, any AI tool or any process.
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { startOffice } from "../bin/office.mjs";
import { demoWorld, seedDemo } from "../core/demo.mjs";

test("demo mode starts with two sample departments, pretend sessions and tasks, and says it is a demo", async (t) => {
  const world = demoWorld({ lang: "zh" });
  const server = await startOffice({ ...world.options, port: 0 });
  t.after(() => { world.close(); server.close(); rmSync(world.dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  await seedDemo(base, world);
  const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
  const state = await (await fetch(`${base}/api/state`, { headers: { "X-Office-Token": token } })).json();
  assert.equal(state.demo, true);
  assert.deepEqual(state.rooms.map((r) => r.name), ["遊戲", "網站"]);
  assert.ok(state.rooms.flatMap((r) => r.agents).length >= 4); // three pretend sessions and the new pane task
  assert.deepEqual(state.background.map((b) => [b.task, b.status]), [["t2", "working"]]);
  assert.deepEqual(state.queue.map((q) => q.id), ["t3"]);
  assert.deepEqual(state.needsYou.map((n) => n.kind), ["confirm"]);
  assert.deepEqual(state.assets, {}); // the built-in art, never an asset pack
});

test("the demo's made-up content is in English when asked, and the page's English words are served", async (t) => {
  const world = demoWorld({ lang: "en" });
  const server = await startOffice({ ...world.options, port: 0 });
  t.after(() => { world.close(); server.close(); rmSync(world.dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  await seedDemo(base, world);
  const token = /name="office-token" content="([^"]+)"/.exec(await (await fetch(base)).text())[1];
  const state = await (await fetch(`${base}/api/state`, { headers: { "X-Office-Token": token } })).json();
  assert.deepEqual(state.rooms.map((r) => r.name), ["Game", "Website"]);
  const words = await (await fetch(`${base}/i18n/en.json`)).json();
  assert.equal(words.exact["等你處理"], "Needs you");
  assert.equal((await fetch(`${base}/i18n/xx.json`)).status, 404);
});

test("an asset request for a name every object has, or outside a pack, is not found and never stops the office", async (t) => {
  const world = demoWorld({ lang: "en" });
  const server = await startOffice({ ...world.options, port: 0 });
  t.after(() => { world.close(); server.close(); rmSync(world.dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const p of ["/assets/toString/a.png", "/assets/constructor/a.png", "/assets/__proto__/a.png", "/assets/x/..%2F..%2Fa.png", "/assets/x/%E0%A4%A.png"]) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
  assert.equal((await fetch(base)).status, 200); // still up
});

test("a pretend headless run writes its steps in the tool's own format, and a follow-up resumes its session", async () => {
  const world = demoWorld();
  try {
    const { launch, alive, stop } = world.options;
    const { writeFileSync, readFileSync } = await import("node:fs");
    const input = `${world.dir}/p.md`, log = `${world.dir}/r.ndjson`;
    writeFileSync(input, "這個任務還沒有完成，請在同一個工作上接着做：\n補上測試\n");
    const { pid } = launch("codex", ["exec", "--json", "resume", "th1", "-"], { input, log });
    assert.equal(alive(pid), true);
    await new Promise((r) => setTimeout(r, 1700));
    const first = JSON.parse(readFileSync(log, "utf8").split("\n")[0]);
    assert.deepEqual(first, { type: "thread.started", thread_id: "th1" });
    assert.equal(stop(pid), true);
    assert.equal(alive(pid), false);
  } finally { world.close(); rmSync(world.dir, { recursive: true, force: true }); }
});
