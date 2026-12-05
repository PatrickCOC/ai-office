// Which folders each tool already trusts, read from the tools' own records. Read only: the office never writes
// them. A folder that is not trusted makes the tool stop at a prompt the first time it opens there, which only the
// user may answer, so the office asks for it up front instead of in the middle of a meeting.
//   Claude: ~/.claude.json, projects.<path>.hasTrustDialogAccepted
//   Codex:  ~/.codex/config.toml, [projects.'<path>'] trust_level = "trusted"
//   Antigravity: ~/.gemini/antigravity-cli/settings.json, trustedWorkspaces (string[])
//   Grok:   ~/.grok/trusted_folders.toml, [folders.'<path>'] trusted = true
// These locations were found by each tool itself (data/research/<tool>.md).

const norm = (p) => String(p ?? "").trim().replace(/\\+/g, "/").replace(/\/+$/, "").toLowerCase();

// Folders in a TOML file whose tables are [<table>.'<path>'] and that carry the given line.
function tomlFolders(text, table, accepted) {
  const found = new Set();
  const head = new RegExp(`^\\s*\\[${table}\\.(['"])(.+)\\1\\]\\s*$`);
  let folder = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = head.exec(line);
    if (m) { folder = m[2]; continue; }
    if (/^\s*\[/.test(line)) { folder = null; continue; }
    if (folder && accepted.test(line)) found.add(norm(folder));
  }
  return found;
}

// A tool whose record was not given at all stays "unknown"; one given but unreadable trusts nothing.
export function readTrust({ claude, codex, antigravity, grok }) {
  const out = { claude: new Set(), codex: tomlFolders(codex, "projects", /^\s*trust_level\s*=\s*"trusted"\s*$/) };
  try {
    for (const [path, v] of Object.entries(JSON.parse(claude ?? "{}").projects ?? {})) if (v?.hasTrustDialogAccepted) out.claude.add(norm(path));
  } catch { /* unreadable: nothing is known to be trusted */ }
  if (antigravity !== undefined) {
    out.antigravity = new Set();
    try { for (const p of JSON.parse(antigravity ?? "{}").trustedWorkspaces ?? []) out.antigravity.add(norm(p)); } catch { /* unreadable */ }
  }
  if (grok !== undefined) out.grok = tomlFolders(grok, "folders", /^\s*trusted\s*=\s*true\s*$/);
  return out;
}

// The folder and every folder above it.
const ancestors = (path) => {
  const parts = norm(path).split("/");
  return parts.map((_, i) => parts.slice(0, parts.length - i).join("/")).filter(Boolean);
};

// { tool: "trusted" | "untrusted" | "unknown" | "none" } for the given tools at this folder.
// "none": the tool will not ask here at all. Codex reported (data/research/codex.md) that it only asks inside a project
// (a folder under git, or with its own .codex settings) and that a project's trust covers the folders inside it.
// codexProject(path): whether Codex treats the folder as a project; without it, every folder counts as one.
export function trustOf(trust, path, tools, { codexProject = () => true } = {}) {
  return Object.fromEntries(tools.map((t) => {
    if (!trust[t]) return [t, "unknown"];
    // "*" in a set stands for every folder (used by tests).
    if (trust[t].has("*") || trust[t].has(norm(path))) return [t, "trusted"];
    if (t === "codex") {
      if (ancestors(path).some((p) => trust.codex.has(p))) return [t, "trusted"];
      if (!codexProject(path)) return [t, "none"];
    }
    return [t, "untrusted"];
  }));
}
