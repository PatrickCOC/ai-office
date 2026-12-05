// What a skill says about itself: the name and description in its SKILL.md front matter (YAML between "---" lines).
// Only these two keys are read, so a small reader is enough: plain, quoted and folded (">" or "|") values.
export function skillInfo(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ""));
  const out = { name: "", description: "" };
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const folded = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) folded.push(lines[++i].trim());
      value = folded.join(" ");
    } else if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    out[kv[1]] = value;
  }
  return out;
}
