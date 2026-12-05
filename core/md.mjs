// Small Markdown helpers shared by the schedule and plan parsers. Pure functions, no I/O.

const NONE = new Set(["", "無", "无", "—", "-", "none"]);

export function unquote(s) {
  const t = String(s ?? "").trim();
  return t.startsWith("`") && t.endsWith("`") && t.length >= 2 ? t.slice(1, -1).trim() : t;
}

export function splitList(s) {
  const text = String(s ?? "").trim();
  if (NONE.has(text.toLowerCase())) return [];
  return text.split(/[、，,]/).map(unquote).filter((x) => x && !NONE.has(x.toLowerCase()));
}

// Minutes, or null when the text is not a positive duration.
export function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)\s*(分鐘|分钟|分|min|m|小時|小时|時|hr|h)?$/i.exec(String(s ?? "").trim());
  if (!m) return null;
  const unit = (m[2] ?? "分").toLowerCase();
  const minutes = Number(m[1]) * (/^(小時|小时|時|hr|h)$/.test(unit) ? 60 : 1);
  return minutes > 0 ? minutes : null;
}

// "- 角色：developer" -> { key: "角色", value: "developer" }
export function parseField(line) {
  const m = /^\s*[-*]\s+([^：:]+?)\s*[：:]\s*(.*)$/.exec(line);
  return m ? { key: m[1].trim(), value: m[2].trim() } : null;
}

// "## 標題" -> { level: 2, text: "標題" }. As in Markdown, up to three spaces may come before the #.
export function heading(line) {
  const m = /^ {0,3}(#{1,6})\s+(.+?)\s*$/.exec(line);
  return m ? { level: m[1].length, text: m[2] } : null;
}

// Lines with 1-based numbers. A fenced code block is kept as placeholder lines ({ text: "", fenced: true }): its
// content is never parsed, but callers can still see that something stood there.
export function visibleLines(text) {
  const out = [];
  let fence = null; // the run that opened the current block, e.g. "~~~~"
  String(text).replace(/^\uFEFF/, "").split(/\r?\n/).forEach((raw, i) => {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence === null && m) fence = m[1];
    // Closed only by the same character, at least as long, with nothing after it: a shorter fence inside is content.
    else if (fence !== null && m && m[1][0] === fence[0] && m[1].length >= fence.length && m[2].trim() === "") fence = false;
    if (fence === null) return void out.push({ text: raw, line: i + 1 });
    out.push({ text: "", line: i + 1, fenced: true });
    if (fence === false) fence = null;
  });
  return out;
}

// Data rows of the Markdown tables found in `lines` (header and separator rows removed).
export function tableRows(lines) {
  const rows = [];
  let seen = 0; // table lines seen in the current table
  for (const { text, line } of lines) {
    if (!/^\s*\|.*\|\s*$/.test(text)) { seen = 0; continue; }
    seen += 1;
    if (seen <= 2) continue;
    const cells = text.trim().slice(1, -1).split("|").map(unquote);
    rows.push({ cells, line });
  }
  return rows;
}
