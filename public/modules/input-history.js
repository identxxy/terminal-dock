// Input history: where each prompt sent to a pane shows up in the pane's
// transcript. The entries themselves live on the server (server/input_history.js).
(function attachInputHistory(global) {
  const NEEDLE_MAX = 40;
  // What stands before an echoed input: an agent's or a shell's prompt sign,
  // or IPython's "In [3]:". It is near the start of the row.
  const PROMPT_SIGN = /[❯›>$%#]|\]:/g;
  const PROMPT_SIGN_MAX_COLUMN = 80;
  // Captures carry colours (CSI) and hyperlinks (OSC) between the characters.
  const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-B])/g;

  function collapse(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  // The first non-empty line, whitespace collapsed, cut to what fits on one
  // terminal row beside the prompt marker.
  function inputNeedle(text, max = NEEDLE_MAX) {
    const first = String(text || "").split("\n").map(collapse).find(Boolean) || "";
    return first.slice(0, max);
  }

  function squash(value) {
    return String(value || "").replace(/\s+/g, "");
  }

  // Whether the needle is what was typed at rows[row] after column. Whitespace
  // is ignored and following rows are joined, so it does not matter at which
  // width the terminal or the program wrapped it. A whole input (not cut to
  // NEEDLE_MAX) must also end its row: "y" is not an echo of "yarn test".
  function isEcho(rows, row, column, needle, whole) {
    let typed = squash(rows[row].slice(column));
    if (!typed) {
      return false;
    }
    for (let next = row + 1; typed.length < needle.length && next < rows.length && needle.startsWith(typed); next += 1) {
      typed += squash(rows[next]);
    }
    return whole ? typed === needle : typed.startsWith(needle);
  }

  // The row each entry was echoed at, or -1 when the text no longer holds it.
  // Newest to oldest, each above the one after it: repeated prompts resolve in
  // order, and when a resize made the program print its transcript again the
  // last copy counts. An entry that is gone does not affect the others.
  function locateInputs(lines, entries) {
    const rows = (lines || []).map((line) => (line.includes("\x1b") ? line.replace(ESCAPES, "") : line));
    const prompts = [];
    rows.forEach((line, row) => {
      for (const sign of line.slice(0, PROMPT_SIGN_MAX_COLUMN).matchAll(PROMPT_SIGN)) {
        prompts.push({ row, column: sign.index + sign[0].length });
      }
    });
    const list = entries || [];
    const hits = list.map(() => -1);
    let end = prompts.length;
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const text = squash(inputNeedle(list[index]?.text, Infinity));
      const needle = text.slice(0, NEEDLE_MAX);
      if (!needle) {
        continue;
      }
      for (let at = end - 1; at >= 0; at -= 1) {
        const { row, column } = prompts[at];
        if (isEcho(rows, row, column, needle, needle === text)) {
          hits[index] = row;
          end = at;
          while (end > 0 && prompts[end - 1].row === row) {
            end -= 1;
          }
          break;
        }
      }
    }
    return hits;
  }

  const api = { inputNeedle, locateInputs };

  global.KRDInputHistory = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
