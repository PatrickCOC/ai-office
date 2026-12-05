import test from "node:test";
import assert from "node:assert/strict";
import { skillInfo } from "../core/office/skills.mjs";

test("a skill's name and description come from its SKILL.md front matter, folded lines and quotes included", () => {
  assert.deepEqual(skillInfo("---\nname: tdd\ndescription: Use when writing code\n---\n# body"), { name: "tdd", description: "Use when writing code" });
  assert.deepEqual(skillInfo("---\nname: x\ndescription: >\n  first line\n  second line\nother: 1\n---"), { name: "x", description: "first line second line" });
  assert.deepEqual(skillInfo("---\ndescription: \"quoted: text\"\n---"), { name: "", description: "quoted: text" });
  assert.deepEqual(skillInfo("# no front matter"), { name: "", description: "" });
});
