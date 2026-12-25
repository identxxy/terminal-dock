// Markdown to HTML for the Chat view. The input is agent and tool output, so it
// is untrusted: all text is escaped, only the tags written here come out, and a
// link needs an http(s), file or absolute-path target. Covers what agents write
// (headings, lists, tables, fences, quotes, inline marks), not all of CommonMark.
(function attachMarkdown(global) {
  const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
  const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  const RULE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
  const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
  const QUOTE = /^\s{0,3}>\s?/;
  const MAX_DEPTH = 8;

  function escapeHtml(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // Where a link may go: web and file URLs, and absolute paths (with an optional
  // :line, which agents append) as file URLs of the target. "" for anything else.
  function linkTarget(raw) {
    const target = String(raw || "").trim();
    if (/^(?:https?|file):\/\/[^\s]+$/i.test(target)) {
      return target;
    }
    const path = /^(\/[^\s:]*[^\s:/])(?::\d+(?:[:-]\d+)*)?$/.exec(target);
    return path && !target.startsWith("//") ? `file://${path[1]}` : "";
  }

  function link(url, labelHtml) {
    const href = escapeHtml(url);
    return `<a class="terminal-link" target="_blank" rel="noopener noreferrer" href="${href}" data-preview-url="${href}">${labelHtml}</a>`;
  }

  // Inline marks. Finished pieces (code, links) are parked behind \u0000n\u0000
  // so the later rules cannot reach into them.
  function renderInline(text) {
    const parked = [];
    const park = (html) => `\u0000${parked.push(html) - 1}\u0000`;
    let source = String(text).replace(/\u0000/g, "");
    source = source.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (match, ticks, code) =>
      park(`<code>${escapeHtml(code.replace(/^ (.*) $/s, "$1"))}</code>`));
    source = source.replace(/!?\[([^\[\]]*)\]\(\s*<?([^()\s<>]*(?:\([^()\s]*\)[^()\s<>]*)*)>?(?:\s+"[^"]*")?\s*\)/g, (match, label, target) => {
      const url = linkTarget(target);
      const html = marks(escapeHtml(label || target));
      return park(url ? link(url, html) : `<span title="${escapeHtml(target)}">${html}</span>`);
    });
    source = source.replace(/\b(?:https?|file):\/\/[^\s<>"'`\u0000，。；：）】」、]+/gi, (match) => {
      let url = match.replace(/[.,;:!?*_]+$/, "");
      if (url.endsWith(")") && !url.includes("(")) {
        url = url.slice(0, -1);
      }
      return park(link(url, escapeHtml(url))) + match.slice(url.length);
    });
    let html = marks(escapeHtml(source));
    // A parked label can itself hold parked code.
    for (let pass = 0; pass < 3 && html.includes("\u0000"); pass += 1) {
      html = html.replace(/\u0000(\d+)\u0000/g, (match, index) => parked[Number(index)] ?? "");
    }
    return html;
  }

  function marks(html) {
    return html
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\w/.])__(?=\S)([\s\S]*?\S)__(?!\w|\.\w)/g, "$1<strong>$2</strong>")
      .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, "$1<em>$2</em>")
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, "$1<em>$2</em>")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  }

  function indentOf(line) {
    return /^\s*/.exec(line)[0].replace(/\t/g, "    ").length;
  }

  function splitRow(line) {
    const cells = [];
    let cell = "";
    let inCode = false;
    const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    for (let index = 0; index < body.length; index += 1) {
      if (body[index] === "\\" && body[index + 1] === "|") {
        cell += "|";
        index += 1;
      } else if (body[index] === "|" && !inCode) {
        cells.push(cell.trim());
        cell = "";
      } else {
        inCode = body[index] === "`" ? !inCode : inCode;
        cell += body[index];
      }
    }
    cells.push(cell.trim());
    return cells;
  }

  function startsBlock(lines, index) {
    const line = lines[index];
    return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) || isTable(lines, index);
  }

  function isTable(lines, index) {
    return lines[index].includes("|") && index + 1 < lines.length && lines[index + 1].includes("-") && TABLE_RULE.test(lines[index + 1])
      && splitRow(lines[index]).length === splitRow(lines[index + 1]).length;
  }

  function renderList(lines, start, depth) {
    const base = indentOf(lines[start]);
    const ordered = /\d/.test(ITEM.exec(lines[start])[2]);
    const items = [];
    let index = start;
    let loose = false;
    while (index < lines.length) {
      const match = ITEM.exec(lines[index]);
      if (!match || indentOf(lines[index]) > base + 1 || indentOf(lines[index]) < base || /\d/.test(match[2]) !== ordered) {
        break;
      }
      const body = [match[3]];
      const inner = base + match[2].length + 1;
      index += 1;
      while (index < lines.length) {
        const line = lines[index];
        if (!line.trim()) {
          // A blank line stays in the item only when indented text follows.
          const next = lines.slice(index).findIndex((item) => item.trim());
          if (next < 0 || indentOf(lines[index + next]) < inner) {
            break;
          }
          body.push("");
        } else if (indentOf(line) > base + 1) {
          body.push(line.replace(new RegExp(`^\\s{0,${inner}}`), ""));
        } else if (startsBlock(lines, index) || !lines[index - 1].trim()) {
          break;
        } else {
          body.push(line.trim());
        }
        index += 1;
      }
      items.push(body);
      let next = index;
      while (next < lines.length && !lines[next].trim()) {
        next += 1;
      }
      const following = next < lines.length ? ITEM.exec(lines[next]) : null;
      if (next > index && following && indentOf(lines[next]) === base && /\d/.test(following[2]) === ordered) {
        loose = true;
        index = next;
      }
    }
    const number = ordered ? Number.parseInt(ITEM.exec(lines[start])[2], 10) : 1;
    const html = items.map((body) => {
      const task = /^\[([ xX])\]\s+/.exec(body[0]);
      const rest = task ? [body[0].slice(task[0].length), ...body.slice(1)] : body;
      let inner = renderBlocks(rest, depth + 1);
      if (!loose) {
        inner = inner.replace(/^<p>([\s\S]*?)<\/p>/, "$1");
      }
      return `<li>${task ? `<span class="md-task">${task[1] === " " ? "☐" : "☑"}</span> ` : ""}${inner}</li>`;
    }).join("");
    return { html: ordered ? `<ol${number !== 1 ? ` start="${number}"` : ""}>${html}</ol>` : `<ul>${html}</ul>`, next: index };
  }

  function renderBlocks(lines, depth) {
    if (depth > MAX_DEPTH) {
      return `<p>${escapeHtml(lines.join("\n"))}</p>`;
    }
    const out = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      const fence = FENCE.exec(line);
      const heading = HEADING.exec(line);
      if (!line.trim()) {
        index += 1;
      } else if (fence) {
        const close = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
        let end = index + 1;
        while (end < lines.length && !close.test(lines[end])) {
          end += 1;
        }
        const indent = indentOf(line);
        const code = lines.slice(index + 1, end).map((item) => item.replace(new RegExp(`^\\s{0,${indent}}`), "")).join("\n");
        out.push(`<pre class="md-code"${fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : ""}><code>${escapeHtml(code)}</code></pre>`);
        index = end + 1;
      } else if (heading) {
        const level = Math.min(6, heading[1].length + 1);
        out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
        index += 1;
      } else if (RULE.test(line)) {
        out.push("<hr>");
        index += 1;
      } else if (QUOTE.test(line)) {
        const body = [];
        while (index < lines.length && QUOTE.test(lines[index])) {
          body.push(lines[index].replace(QUOTE, ""));
          index += 1;
        }
        out.push(`<blockquote>${renderBlocks(body, depth + 1)}</blockquote>`);
      } else if (isTable(lines, index)) {
        const align = splitRow(lines[index + 1]).map((cell) => (/^:-+:$/.test(cell) ? "center" : /-:$/.test(cell) ? "right" : ""));
        const row = (cells, tag) => `<tr>${align.map((side, column) =>
          `<${tag}${side ? ` style="text-align:${side}"` : ""}>${renderInline(cells[column] || "")}</${tag}>`).join("")}</tr>`;
        const head = row(splitRow(line), "th");
        const body = [];
        index += 2;
        while (index < lines.length && lines[index].trim() && lines[index].includes("|")) {
          body.push(row(splitRow(lines[index]), "td"));
          index += 1;
        }
        out.push(`<div class="md-table"><table><thead>${head}</thead><tbody>${body.join("")}</tbody></table></div>`);
      } else if (ITEM.test(line)) {
        const list = renderList(lines, index, depth);
        out.push(list.html);
        index = list.next;
      } else {
        const body = [line.trim()];
        index += 1;
        while (index < lines.length && lines[index].trim() && !startsBlock(lines, index)) {
          body.push(lines[index].trim());
          index += 1;
        }
        // A newline the agent wrote is kept, as its own terminal view does.
        out.push(`<p>${renderInline(body.join("\n")).replace(/\n/g, "<br>")}</p>`);
      }
    }
    return out.join("");
  }

  function renderMarkdown(text) {
    return renderBlocks(String(text || "").replace(/\r\n?/g, "\n").split("\n"), 0);
  }

  const api = { escapeHtml, linkTarget, renderInline, renderMarkdown };

  global.KRDMarkdown = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
