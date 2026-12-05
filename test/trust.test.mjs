import test from "node:test";
import assert from "node:assert/strict";
import { readTrust, trustOf } from "../core/office/trust.mjs";

const CLAUDE = JSON.stringify({ projects: {
  "E:/Work/game": { hasTrustDialogAccepted: true },
  "E:/Work/web": { hasTrustDialogAccepted: false },
  "C:\\Users\\me\\Old": { hasTrustDialogAccepted: true },
} });
const CODEX = `model = "x"

[projects.'e:\\work\\game']
trust_level = "trusted"

[projects.'E:\\Work\\tools']
trust_level = "untrusted"

[projects."C:\\\\Users\\\\me\\\\Old"]
trust_level = "trusted"
`;

test("readTrust collects the folders each tool trusts, normalised for comparison", () => {
  const t = readTrust({ claude: CLAUDE, codex: CODEX });
  assert.deepEqual([...t.claude].sort(), ["c:/users/me/old", "e:/work/game"]);
  assert.deepEqual([...t.codex].sort(), ["c:/users/me/old", "e:/work/game"]);
});

test("readTrust survives missing or broken files", () => {
  const t = readTrust({ claude: "not json", codex: null });
  assert.deepEqual([t.claude.size, t.codex.size], [0, 0]);
});

test("trustOf says trusted or untrusted for Claude and Codex, and unknown for tools whose records are not read", () => {
  const t = readTrust({ claude: CLAUDE, codex: CODEX });
  assert.deepEqual(trustOf(t, "E:\\Work\\Game\\", ["claude", "codex", "grok", "antigravity"]),
    { claude: "trusted", codex: "trusted", grok: "unknown", antigravity: "unknown" });
  assert.deepEqual(trustOf(t, "E:/Work/web", ["claude", "codex"]), { claude: "untrusted", codex: "untrusted" });
});

test("Antigravity's trusted folders come from its settings.json trustedWorkspaces", () => {
  const t = readTrust({ claude: null, codex: null, antigravity: JSON.stringify({ model: "x", trustedWorkspaces: [String.raw`E:\Work\Game`, "c:/other"] }) });
  assert.deepEqual([...t.antigravity].sort(), ["c:/other", "e:/work/game"]);
  assert.deepEqual(trustOf(t, "E:/Work/game", ["antigravity", "grok"]), { antigravity: "trusted", grok: "unknown" });
  assert.equal(readTrust({ antigravity: "{}" }).antigravity.size, 0);
});

test("Grok's trusted folders come from ~/.grok/trusted_folders.toml, only those marked trusted = true", () => {
  const toml = String.raw`[folders.'E:\Work\Game']
trusted = true
decided_at = 1796313537

[folders.'E:\Work\Web']
trusted = false
`;
  const t = readTrust({ grok: toml });
  assert.deepEqual([...t.grok], ["e:/work/game"]);
  assert.deepEqual(trustOf(t, "E:/Work/web", ["grok"]), { grok: "untrusted" });
  assert.equal(trustOf(readTrust({}), "E:/x", ["grok"]).grok, "unknown");
});

test("Codex never asks in a folder that is not a project, so such a folder needs no confirmation", () => {
  const t = readTrust({ codex: "" });
  const notProject = () => false, project = () => true;
  assert.deepEqual(trustOf(t, "E:/Work/plain", ["codex"], { codexProject: notProject }), { codex: "none" });
  assert.deepEqual(trustOf(t, "E:/Work/repo", ["codex"], { codexProject: project }), { codex: "untrusted" });
});

test("Codex's trust of a project folder covers the folders inside it", () => {
  const t = readTrust({ codex: String.raw`[projects.'e:\work\game']
trust_level = "trusted"
` });
  assert.deepEqual(trustOf(t, "E:/Work/game/tools/sub", ["codex"], { codexProject: () => true }), { codex: "trusted" });
  assert.deepEqual(trustOf(t, "E:/Work/gamer", ["codex"], { codexProject: () => true }), { codex: "untrusted" });
});
