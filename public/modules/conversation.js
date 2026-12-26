// The Chat view's data: pages of conversation items (get_conversation in
// server/remote_helper.py) merged into one list, and that list grouped into the
// blocks the view draws. Items carry the byte offset of their row (`at`) and a
// stable `id`; pages may overlap.
(function attachConversation(global) {
  const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
  const KIND_LABELS = [
    ["Bash", "command", "commands"],
    ["edit", "edit", "edits"],
    ["Read", "file read", "files read"],
    ["search", "search", "searches"]
  ];

  function createConversation() {
    return { session: "", start: 0, end: 0, size: 0, items: [], status: "", dialog: false, screen: "", mode: "", statusline: "", suggestion: "", loaded: false, tail: false };
  }

  // Merges a page. A page of another session, or one that does not touch the
  // loaded range, replaces what is there. `tail` says the newest row is loaded.
  // Returns whether anything changed.
  function mergePage(conversation, page) {
    const now = { status: page.status || "", dialog: Boolean(page.dialog), screen: page.screen || "", mode: page.mode || "", suggestion: page.suggestion || "",
      // A dialog covers it; it is back, unchanged, afterwards.
      statusline: page.statusline || conversation.statusline || "" };
    const statusChanged = Object.entries(now).some(([name, value]) => conversation[name] !== value);
    Object.assign(conversation, now);
    conversation.size = page.size;
    const apart = page.start > conversation.end || page.end < conversation.start;
    if (!conversation.loaded || page.reset || page.session !== conversation.session || apart) {
      Object.assign(conversation, { session: page.session, start: page.start, end: page.end, items: page.items.slice(), loaded: true, tail: page.end >= page.size });
      return true;
    }
    const known = new Set(conversation.items.map((item) => item.id));
    const fresh = page.items.filter((item) => !known.has(item.id));
    if (fresh.length) {
      conversation.items = [...conversation.items, ...fresh]
        .map((item, index) => [item, index])
        .sort(([a, i], [b, j]) => a.at - b.at || i - j)
        .map(([item]) => item);
    }
    if (page.end >= conversation.end) {
      conversation.tail = page.end >= page.size;
    }
    conversation.start = Math.min(conversation.start, page.start);
    conversation.end = Math.max(conversation.end, page.end);
    return fresh.length > 0 || statusChanged;
  }

  // Forgets the oldest items of a conversation that has been followed for long.
  function trimOldest(conversation, keep) {
    if (conversation.items.length > keep) {
      conversation.items = conversation.items.slice(-keep);
      conversation.start = conversation.items[0].at;
    }
  }

  function toolKind(name) {
    if (EDIT_TOOLS.has(name)) {
      return "edit";
    }
    return name === "Grep" || name === "Glob" || name === "WebSearch" || name === "ToolSearch" ? "search" : name;
  }

  // "12 commands · 3 edits · Agent ×2", in order of first use.
  function toolsLabel(tools) {
    const counts = new Map();
    for (const tool of tools) {
      const kind = toolKind(tool.name);
      counts.set(kind, (counts.get(kind) || 0) + 1);
    }
    return [...counts].map(([kind, count]) => {
      const label = KIND_LABELS.find(([key]) => key === kind);
      return label ? `${count} ${count === 1 ? label[1] : label[2]}` : `${kind}${count > 1 ? ` ×${count}` : ""}`;
    }).join(" · ");
  }

  // What the view draws, in order: consecutive tool calls (with the thinking
  // between them) become one "tools" block that knows each call's result.
  function buildBlocks(items) {
    const results = new Map(items.filter((item) => item.kind === "result").map((item) => [item.tool, item]));
    const blocks = [];
    for (const item of items) {
      const last = blocks[blocks.length - 1];
      if (item.kind === "result" || item.kind === "queue") {
        continue;
      }
      if (item.kind === "tool") {
        const tool = { ...item, result: results.get(item.tool) || null };
        if (last?.kind === "tools") {
          last.tools.push(tool);
        } else {
          blocks.push({ kind: "tools", id: item.id, at: item.at, time: item.time, tools: [tool] });
        }
      } else if (item.kind === "thinking" && last?.kind === "tools") {
        last.tools.push(item);
      } else {
        blocks.push(item);
      }
    }
    for (const block of blocks) {
      if (block.kind === "tools") {
        const calls = block.tools.filter((tool) => tool.kind === "tool");
        block.label = toolsLabel(calls);
        block.errors = calls.filter((tool) => tool.result?.error).length;
      }
    }
    return blocks;
  }

  // Prompts typed while the agent works, until it takes them.
  function queuedPrompts(items) {
    let queue = [];
    for (const item of items) {
      if (item.kind === "queue") {
        if (item.op === "enqueue") {
          queue.push(item);
        } else if (item.op === "dequeue") {
          queue.shift();
        } else if (item.op === "remove") {
          const index = queue.findIndex((queued) => queued.text === item.text);
          queue.splice(Math.max(0, index), 1);
        } else {
          queue = [];
        }
      } else if (item.kind === "prompt" || item.kind === "message") {
        const index = queue.findIndex((queued) => queued.text === item.text);
        if (index >= 0) {
          queue.splice(index, 1);
        }
      }
    }
    return queue.filter((item) => !item.system && item.text);
  }

  // The hook's status, corrected by what it cannot know: a dialog is seen on the
  // screen, an answered one runs no hook, and neither does an interrupt.
  function agentState(conversation) {
    if (conversation.dialog) {
      return "waiting";
    }
    const last = conversation.items.filter((item) => item.kind !== "queue").at(-1);
    if (last?.kind === "note" && last.text === "Interrupted") {
      return "idle";
    }
    return conversation.status === "waiting" ? "busy" : conversation.status || "unknown";
  }

  // A tool call's input as labelled parts to show: [{ label, text, style }].
  function describeInput(name, json) {
    let input;
    try {
      input = JSON.parse(json);
    } catch (error) {
      return [{ label: "input", text: json, style: "" }];
    }
    if (!input || typeof input !== "object") {
      return [{ label: "input", text: json, style: "" }];
    }
    const parts = [];
    const add = (label, text, style = "") => {
      if (typeof text === "string" && text) {
        parts.push({ label, text, style });
      }
    };
    const used = new Set(["description"]);
    if (typeof input.command === "string") {
      add("command", input.command);
      used.add("command");
    } else if (EDIT_TOOLS.has(name)) {
      add("file", input.file_path || input.notebook_path);
      const edits = Array.isArray(input.edits) ? input.edits : [input];
      for (const edit of edits) {
        add("removed", edit?.old_string, "removed");
        add("added", edit?.new_string, "added");
      }
      add("content", input.content || input.new_source);
      return parts;
    }
    for (const [key, value] of Object.entries(input)) {
      if (!used.has(key)) {
        add(key, typeof value === "string" ? value : JSON.stringify(value, null, 2));
      }
    }
    return parts;
  }

  // Claude Code's rows below its input box without what Chat has buttons for: the
  // permission mode and the keys that change it, stop the agent or open a list.
  function statusRows(statusline) {
    const plain = (text) => text.replace(/\x1b\[[0-9;:]*m/g, "");
    return String(statusline || "").split("\n").map((row) => {
      if (!/^\s*(?:[⏵⏸]|\? for shortcuts)/.test(plain(row))) {
        return row;
      }
      return row.split(" · ").filter((part) => !/[⏵⏸]|\? for shortcuts|\bto (?:interrupt|cycle|manage|expand)\b/.test(plain(part))).join(" · ");
    }).filter((row) => plain(row).trim());
  }

  const api = { agentState, buildBlocks, createConversation, describeInput, mergePage, queuedPrompts, statusRows, toolsLabel, trimOldest };

  global.KRDConversation = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
