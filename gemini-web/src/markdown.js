// Convert a Gemini reply DOM node to Markdown, and small text helpers.
// htmlToMarkdown runs inside the browser (page.evaluate), so it must be self-contained.

export function htmlToMarkdown(root) {
  const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "UL", "OL", "PRE", "TABLE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "HR"]);
  const skip = (el) => {
    if (el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (["SCRIPT", "STYLE", "BUTTON", "SVG", "MAT-ICON", "NOSCRIPT"].includes(tag)) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (el.hasAttribute("hidden")) return true; // e.g. the enterprise UI's "opens in a new tab" hint
    if (el.classList && (el.classList.contains("cdk-visually-hidden") || el.classList.contains("katex-html") || el.classList.contains("code-block-decoration"))) return true;
    return false;
  };
  const kids = (el, ctx) => Array.from(el.childNodes).map((c) => walk(c, ctx)).join("");
  const langOf = (pre) => {
    const code = pre.querySelector("code");
    const cls = (code && code.className) || pre.className || "";
    const m = /language-([\w+-]+)/.exec(cls);
    if (m) return m[1];
    const holder = pre.closest("code-block");
    const label = holder && holder.querySelector(".code-block-decoration span");
    const t = label && label.textContent ? label.textContent.trim().toLowerCase() : "";
    return /^[\w+-]{1,20}$/.test(t) && !/^(code|copy|run)$/.test(t) ? t : "";
  };
  const table = (el) => {
    const rows = Array.from(el.querySelectorAll("tr")).map((tr) =>
      Array.from(tr.querySelectorAll("th,td")).map((c) => kids(c, { inCell: true }).trim().replace(/\|/g, "\\|").replace(/\n+/g, " ")));
    if (!rows.length) return "";
    const width = Math.max.apply(null, rows.map((r) => r.length));
    const pad = (r) => { const x = r.slice(); while (x.length < width) x.push(""); return "| " + x.join(" | ") + " |"; };
    const out = [pad(rows[0]), "| " + Array(width).fill("---").join(" | ") + " |"];
    for (const r of rows.slice(1)) out.push(pad(r));
    return "\n\n" + out.join("\n") + "\n\n";
  };
  const list = (el, ctx, ordered) => {
    const depth = ctx.listDepth || 0;
    let n = Number(el.getAttribute("start") || 1);
    const items = Array.from(el.children).filter((c) => c.tagName === "LI");
    const lines = items.map((li) => {
      const body = kids(li, Object.assign({}, ctx, { listDepth: depth + 1 })).trim().replace(/\n{2,}/g, "\n");
      const marker = ordered ? (n++) + ". " : "- ";
      const indent = "  ".repeat(depth);
      const parts = body.split("\n");
      const first = parts[0];
      const rest = parts.slice(1);
      return indent + marker + first + rest.map((l) => "\n" + indent + "  " + l).join("");
    });
    return (depth === 0 ? "\n\n" : "\n") + lines.join("\n") + (depth === 0 ? "\n\n" : "");
  };
  function walk(node, ctx) {
    if (node.nodeType === 3) {
      return ctx.inPre ? node.nodeValue : node.nodeValue.replace(/\s+/g, " ");
    }
    if (node.nodeType !== 1 || skip(node)) return "";
    const tag = node.tagName;
    if (node.classList && node.classList.contains("katex")) {
      const ann = node.querySelector('annotation[encoding="application/x-tex"]');
      if (ann) return "$" + ann.textContent.trim() + "$";
    }
    switch (tag) {
      case "BR": return ctx.inCell ? " " : "\n";
      case "HR": return "\n\n---\n\n";
      case "STRONG": case "B": { const t = kids(node, ctx); return t.trim() ? "**" + t.trim() + "**" : t; }
      case "EM": case "I": { const t = kids(node, ctx); return t.trim() ? "*" + t.trim() + "*" : t; }
      case "DEL": case "S": { const t = kids(node, ctx); return t.trim() ? "~~" + t.trim() + "~~" : t; }
      case "CODE": {
        if (ctx.inPre) return node.textContent;
        const t = node.textContent;
        const fence = t.indexOf("\u0060") >= 0 ? "\u0060\u0060" : "\u0060";
        return t ? fence + t + fence : "";
      }
      case "PRE": {
        const text = node.textContent.replace(/\n$/, "");
        const f = "\u0060\u0060\u0060";
        return "\n\n" + f + langOf(node) + "\n" + text + "\n" + f + "\n\n";
      }
      case "A": {
        const t = kids(node, ctx).trim();
        const href = node.getAttribute("href") || "";
        if (!href || href.indexOf("javascript:") === 0) return t;
        return "[" + (t || href) + "](" + href + ")";
      }
      case "IMG": { const alt = node.getAttribute("alt") || "image"; const src = node.getAttribute("src") || ""; return src ? "![" + alt + "](" + src + ")" : ""; }
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6":
        return "\n\n" + "#".repeat(Number(tag[1])) + " " + kids(node, ctx).trim() + "\n\n";
      case "UL": return list(node, ctx, false);
      case "OL": return list(node, ctx, true);
      case "BLOCKQUOTE": return "\n\n" + kids(node, ctx).trim().split("\n").map((l) => "> " + l).join("\n") + "\n\n";
      case "TABLE": return table(node);
      default: {
        const t = kids(node, ctx);
        return BLOCK.has(tag) && !ctx.inCell ? "\n\n" + t + "\n\n" : t;
      }
    }
  }
  return walk(root, {});
}

export function cleanMarkdown(md) {
  return String(md || "")
    .replace(/\u00a0/g, " ")
    .split("\n").map((l) => l.replace(/[ \t]+$/g, "")).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\s*Gemini said\s*/i, "")
    .trim();
}

// Pick the reply for this turn: the last response when a new one appeared.
export function pickNewReply(beforeCount, replies) {
  if (!Array.isArray(replies) || replies.length === 0) return null;
  if (replies.length <= beforeCount) return null;
  return replies[replies.length - 1];
}
