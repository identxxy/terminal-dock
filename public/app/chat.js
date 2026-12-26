// Chat view: the conversation of the Claude Code session in a pane, drawn from
// its session file instead of the terminal's text. It covers the terminal output
// of a view (one ChatPanel per output element) and only reads: typing, keys and
// dialogs still go to the terminal, which stays one button away. The terminal
// output is hidden meanwhile, so nothing resizes the pane. A pane running Claude
// Code opens in Chat by itself; Transcript or Screen in the toolbar returns that
// one pane to its terminal until Chat is pressed again.

const CHAT_COMMAND = /^(claude|node|\d+\.\d+\.\d+\S*)$/;

const CHAT_KEYS = [["up", "↑"], ["down", "↓"], ["left", "←"], ["right", "→"], ["enter", "Enter"], ["escape", "Esc"]];

const CHAT_VIEW_LIMIT = 12;

// How long a pane without a conversation keeps its terminal before asking again.
const CHAT_RETRY_MS = 2500;

// The session file is written a moment after the screen it belongs to.
const CHAT_SETTLE_MS = 1500;

const CHAT_KEEP_ITEMS = 1500;

const CHAT_LONG_TEXT = { chars: 1200, lines: 16 };

// Pane key -> when it last answered that it has no conversation.
const chatUnavailable = new Map();

// Keys of the panes the user switched to their terminal.
const chatTerminalPanes = new Set();

const chatMarkdownCache = new WeakMap();

function chatKey(actor) {
  return paneLiveKey(actor.targetId, actor.socket || defaultSockets.get(actor.targetId) || "", Number(actor.windowId));
}

function chatPossible(actor) {
  if (!actor.targetId || actor.windowId === null) {
    return false;
  }
  const target = state.targets.find((item) => item.id === actor.targetId);
  // Right after a reload the target list may not be here yet; the server knows.
  if (target && !backendFeature("chat", target.backend)) {
    return false;
  }
  const pane = actor.targetId === state.selectedTargetId ? state.flatWindows.find((item) => Number(item.id) === Number(actor.windowId)) : null;
  return !pane || CHAT_COMMAND.test(getWindowProcessLabel(pane));
}

function chatWanted(actor) {
  return chatPossible(actor) && !chatTerminalPanes.has(chatKey(actor));
}

function chatShownFor(actor) {
  return chatWanted(actor) && !chatUnavailable.has(chatKey(actor));
}

function chatPanelFor(output) {
  if (!output.__chat) {
    output.__chat = new ChatPanel(output);
  }
  return output.__chat;
}

function chatClock(time) {
  return time ? formatHistoryTime(time) : "";
}

function chatMarkdown(item) {
  if (!chatMarkdownCache.has(item)) {
    chatMarkdownCache.set(item, CHAT_MARKDOWN.renderMarkdown(item.text));
  }
  return chatMarkdownCache.get(item);
}

class ChatPanel {
  constructor(output) {
    this.output = output;
    this.views = new Map();
    this.view = null;
    this.nodes = new Map();
    this.settleTimer = null;
    this.element = document.createElement("div");
    this.element.className = "chat-view scroll-panel";
    this.element.hidden = true;
    this.element.innerHTML = `<div class="chat-column"><div class="chat-edge"></div><div class="chat-list"></div><div class="chat-foot"></div></div><div class="chat-status" title="Claude Code's status line" hidden></div>`;
    this.status = this.element.lastElementChild;
    [this.edge, this.list, this.foot] = this.element.firstElementChild.children;
    output.after(this.element);
    this.element.addEventListener("click", (event) => this.handleClick(event));
    this.element.addEventListener("scroll", () => this.handleScroll(), { passive: true });
    attachWheelContainmentTo(this.element);
  }

  get active() {
    return this.output === activeOutput;
  }

  show(visible) {
    if (this.element.hidden === !visible) {
      return;
    }
    this.element.hidden = !visible;
    this.output.hidden = visible;
    this.restoreScroll();
  }

  // Points the panel at a pane; one it has shown before appears at once.
  bind(actor) {
    const key = chatKey(actor);
    if (this.view?.key === key) {
      return;
    }
    let view = this.views.get(key);
    if (!view) {
      view = {
        key, actor: { ...actor }, conversation: CONVERSATION.createConversation(), followTail: true, scrollTop: 0,
        open: new Set(), details: new Map(), error: "", running: null, loadingOlder: false, prompts: null, promptsLoading: false
      };
    }
    this.views.delete(key);
    this.views.set(key, view);
    if (this.views.size > CHAT_VIEW_LIMIT) {
      this.views.delete(this.views.keys().next().value);
    }
    this.view = view;
    this.nodes.clear();
    this.list.replaceChildren();
    this.render();
    this.restoreScroll();
  }

  restoreScroll() {
    if (this.view && this.element.clientHeight) {
      this.element.scrollTop = this.view.followTail ? this.element.scrollHeight : this.view.scrollTop;
    }
  }

  nearBottom(margin = 48) {
    return this.element.scrollHeight - this.element.scrollTop - this.element.clientHeight < margin;
  }

  async fetchPage(view, range) {
    const query = paneQuery(view.actor);
    if (view.conversation.loaded) {
      query.set("session", view.conversation.session);
    }
    Object.entries(range).forEach(([name, offset]) => query.set(name, String(offset)));
    if (state.liveKeys && this.active) {
      // Live keys land in the terminal's input box, so its screen is shown too.
      query.set("screen", "1");
    }
    return apiFetch(`/api/conversation?${query}`);
  }

  // Brings the shown pane up to date. False when it has no conversation. Calls
  // during a request ask for one more round after it.
  refresh() {
    const view = this.view;
    if (view.running) {
      view.again = true;
      return view.running;
    }
    view.running = this.update(view).finally(() => {
      view.running = null;
      if (view.again) {
        view.again = false;
        if (this.view === view) {
          this.refresh().catch(() => {});
        }
      }
    });
    return view.running;
  }

  async update(view) {
    const conversation = view.conversation;
    const hadTail = conversation.tail;
    // Reading an older stretch: newer rows load when the reader gets to its end.
    if (conversation.loaded && !hadTail && !(this.view === view && this.nearBottom())) {
      return true;
    }
    let changed = !conversation.loaded;
    try {
      for (let round = 0; round < 3; round += 1) {
        const page = await this.fetchPage(view, conversation.loaded ? { after: conversation.end } : {});
        if (!page.available) {
          chatUnavailable.set(view.key, { at: Date.now(), reason: page.reason || "" });
          this.views.delete(view.key);
          return false;
        }
        changed = CONVERSATION.mergePage(conversation, page) || changed;
        if (conversation.tail || !hadTail) {
          break;
        }
      }
      if (hadTail && !conversation.tail && view.followTail) {
        // Far behind, after a long time in the background: start over at the end.
        changed = CONVERSATION.mergePage(conversation, await this.fetchPage(view, {})) || changed;
      }
    } catch (error) {
      view.error = error.message;
      if (this.view === view) {
        this.renderFoot();
      }
      throw error;
    }
    changed = changed || Boolean(view.error);
    view.error = "";
    if (view.followTail) {
      CONVERSATION.trimOldest(conversation, CHAT_KEEP_ITEMS);
    }
    if (this.view === view) {
      if (changed) {
        this.render();
      }
      if (view.followTail) {
        this.restoreScroll();
      }
      this.fillView();
    }
    return true;
  }

  // A live event: refresh now, and once more when the file has caught up.
  refreshLive() {
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      if (!this.element.hidden && this.element.isConnected && !document.hidden) {
        this.refresh().catch(() => {});
      }
    }, CHAT_SETTLE_MS);
    return this.refresh();
  }

  // A page of tool calls folds into a few lines; keep loading until it scrolls.
  fillView() {
    if (this.element.clientHeight && this.element.scrollTop < 400) {
      this.loadOlder().catch(() => {});
    }
  }

  async loadOlder() {
    const view = this.view;
    const conversation = view?.conversation;
    if (!conversation?.loaded || conversation.start <= 0 || view.loadingOlder) {
      return;
    }
    view.loadingOlder = true;
    this.renderEdge();
    try {
      const page = await this.fetchPage(view, { before: conversation.start });
      if (page.available) {
        CONVERSATION.mergePage(conversation, page);
      }
    } finally {
      view.loadingOlder = false;
      if (this.view === view) {
        const fromBottom = this.element.scrollHeight - this.element.scrollTop;
        this.render();
        this.element.scrollTop = view.followTail ? this.element.scrollHeight : this.element.scrollHeight - fromBottom;
        this.fillView();
      }
    }
  }

  follow() {
    const view = this.view;
    view.followTail = true;
    if (!view.conversation.tail && view.conversation.loaded) {
      view.conversation.loaded = false;
    }
    this.restoreScroll();
  }

  handleScroll() {
    const view = this.view;
    if (!view?.conversation.loaded || !this.element.clientHeight) {
      return;
    }
    view.scrollTop = this.element.scrollTop;
    const wasFollowing = view.followTail;
    view.followTail = this.nearBottom() && view.conversation.tail;
    if (this.element.scrollTop < 400) {
      this.loadOlder().catch((error) => setStatus(error.message, "warning"));
    }
    if (!view.conversation.tail && this.nearBottom(400)) {
      this.refresh().catch((error) => setStatus(error.message, "warning"));
    }
    if (this.active) {
      if (wasFollowing !== view.followTail) {
        updateLatestOutputButton();
      }
      updateHistoryRailCurrent();
    }
  }

  // ---- drawing ----

  render() {
    const view = this.view;
    const blocks = CONVERSATION.buildBlocks(view.conversation.items);
    const working = CONVERSATION.agentState(view.conversation) === "busy";
    const wanted = blocks.map((block, index) => ({
      id: block.id,
      at: block.at,
      html: this.blockMarkup(block, working && index === blocks.length - 1)
    }));
    const kept = new Set();
    const nodes = wanted.map(({ id, at, html }) => {
      let entry = this.nodes.get(id);
      if (!entry || entry.html !== html) {
        entry = { html, node: document.createElement("div") };
        entry.node.className = "chat-block";
        entry.node.dataset.at = String(at);
        entry.node.innerHTML = html;
      }
      kept.add(entry.node);
      return [id, entry];
    });
    this.nodes = new Map(nodes);
    // Unchanged blocks stay in place, so a selection or a scrolled table survives.
    [...this.list.children].forEach((node) => kept.has(node) || node.remove());
    let cursor = this.list.firstChild;
    nodes.forEach(([, { node }]) => {
      if (node === cursor) {
        cursor = cursor.nextSibling;
      } else {
        this.list.insertBefore(node, cursor);
      }
    });
    this.renderEdge();
    this.renderFoot();
    this.renderStatus();
    if (this.active) {
      scheduleHistoryRail();
    }
  }

  renderEdge() {
    const { conversation, loadingOlder } = this.view;
    const html = !conversation.loaded ? "" : conversation.start > 0
      ? `<button class="chat-link" type="button" data-chat-older>${loadingOlder ? "Loading…" : "Load earlier"}</button>`
      : "Start of the session";
    if (this.edge.innerHTML !== html) {
      this.edge.innerHTML = html;
    }
  }

  renderFoot() {
    const { conversation, error } = this.view;
    const parts = [];
    if (error) {
      parts.push(`<p class="chat-state danger">${escapeHtml(error)}</p>`);
    } else if (!conversation.loaded) {
      parts.push(`<p class="chat-state">Loading the conversation…</p>`);
    } else if (conversation.tail) {
      CONVERSATION.queuedPrompts(conversation.items).forEach((item) => {
        parts.push(`<div class="chat-prompt queued"><div class="chat-meta">Queued · ${escapeHtml(chatClock(item.time))}</div><div class="chat-plain">${escapeHtml(item.text)}</div></div>`);
      });
      const agent = CONVERSATION.agentState(conversation);
      if (conversation.screen) {
        const keys = CHAT_KEYS.map(([key, label]) => `<button class="ghost-button" type="button" data-chat-key="${key}">${label}</button>`).join("");
        parts.push(`<div class="chat-terminal${agent === "waiting" ? " waiting" : ""}"><div class="chat-meta">${agent === "waiting" ? "Waiting for your answer in the terminal" : "Terminal"}</div><pre>${escapeHtml(conversation.screen.replace(/([─╌━▔])\1{39,}/g, (rule) => rule.slice(0, 40)))}</pre><div class="chat-keys">${keys}<button class="chat-link" type="button" data-chat-terminal>Open terminal</button></div></div>`);
      }
      if (agent === "busy") {
        parts.push(`<p class="chat-state busy"><span class="chat-pulse" aria-hidden="true"></span>Working</p>`);
      }
    }
    if (this.active) {
      renderQuickKeys();
      renderComposerHint();
    }
    const html = parts.join("");
    if (this.foot.__html !== html) {
      this.foot.__html = html;
      this.foot.innerHTML = html;
    }
  }

  // Claude Code's own status line, in its colours, under the conversation.
  renderStatus() {
    const html = CONVERSATION.statusRows(this.view.conversation.statusline)
      .map((row) => `<span>${ANSI_UTILS.renderAnsiTerminalText(row.trim())}</span>`).join("");
    if (this.status.__html !== html) {
      this.status.__html = html;
      this.status.innerHTML = html;
      this.status.hidden = !html;
    }
  }

  // Long text folds to its first lines; text the server clipped is fetched whole.
  longText(item, html) {
    const view = this.view;
    const long = item.text.length > CHAT_LONG_TEXT.chars || item.text.split("\n").length > CHAT_LONG_TEXT.lines;
    if (!long) {
      return html;
    }
    const open = view.open.has(item.id);
    return `<div class="chat-long${open ? "" : " folded"}">${html}</div><button class="chat-link" type="button" data-chat-toggle="${item.id}">${open ? "Show less" : "Show all"}</button>`;
  }

  plainText(item) {
    const whole = this.view.details.get(item.at)?.find((block) => block.type === "text")?.text;
    const body = this.longText(item, `<div class="chat-plain">${escapeHtml(whole || item.text)}</div>`);
    return item.more && !whole ? `${body} <button class="chat-link" type="button" data-chat-full="${item.at}">Load the full text</button>` : body;
  }

  blockMarkup(block, running) {
    const time = `<time>${escapeHtml(chatClock(block.time))}</time>`;
    const images = block.images ? `<div class="chat-meta">${block.images} image${block.images > 1 ? "s" : ""}, shown in the terminal</div>` : "";
    switch (block.kind) {
      case "prompt":
        return `<div class="chat-prompt"><div class="chat-meta">You · ${time}</div>${this.plainText(block)}${images}</div>`;
      case "message":
        return `<div class="chat-prompt peer"><div class="chat-meta">${escapeHtml(block.from)} · ${time}</div>${this.longText(block, `<div class="chat-markdown">${chatMarkdown(block)}</div>`)}</div>`;
      case "text":
        return `<div class="chat-markdown">${chatMarkdown(block)}</div>${block.more ? `<p class="chat-meta">This message is cut here; the terminal has all of it.</p>` : ""}`;
      case "tools":
        return this.toolsMarkup(block, running);
      case "thinking":
        return this.foldMarkup(block.id, "Thinking", block.text);
      case "summary":
        return this.foldMarkup(block.id, "Summary of the earlier conversation", block.text);
      case "command":
        return `<div class="chat-command"><code>${escapeHtml(block.text)}</code> ${time}</div>`;
      default:
        return `<div class="chat-note ${block.kind}">${escapeHtml(block.text)}</div>`;
    }
  }

  foldMarkup(id, label, text) {
    const open = this.view.open.has(id);
    return `<button class="chat-fold" type="button" data-chat-toggle="${id}" aria-expanded="${open}">${label}</button>${open ? `<div class="chat-plain chat-aside">${escapeHtml(text)}</div>` : ""}`;
  }

  // One line for a run of tool calls; opening it lists them, and opening a call
  // shows its input and output.
  toolsMarkup(block, running) {
    const calls = block.tools.filter((tool) => tool.kind === "tool");
    if (block.tools.length === 1) {
      return this.toolMarkup(calls[0], running);
    }
    const group = `group ${block.id}`;
    const open = this.view.open.has(group);
    const last = calls.at(-1);
    // The end of a path says more than its start.
    const text = /^\/\S+$/.test(last.text) ? last.text.split("/").slice(-2).join("/") : last.text;
    const latest = `<span class="chat-tool-summary">${escapeHtml(text || last.name)}</span>`;
    const failed = block.errors ? `<span class="chat-failed">${block.errors} failed</span>` : "";
    const rows = open
      ? `<div class="chat-tools">${block.tools.map((tool) => (tool.kind === "tool" ? this.toolMarkup(tool, running && tool === last) : this.foldMarkup(tool.id, "Thinking", tool.text))).join("")}</div>`
      : "";
    return `<button class="chat-fold" type="button" data-chat-toggle="${group}" aria-expanded="${open}"><span>${escapeHtml(block.label)}</span>${failed}${latest}</button>${rows}`;
  }

  toolMarkup(tool, running) {
    const open = this.view.open.has(tool.id);
    const status = tool.result ? (tool.result.error ? "error" : "done") : running ? "running" : "open";
    const label = { error: "failed", done: "done", running: "running", open: "no result yet" }[status];
    return `<button class="chat-fold chat-tool ${status}" type="button" data-chat-toggle="${tool.id}" aria-expanded="${open}"><b>${escapeHtml(tool.name)}</b><span class="chat-tool-summary">${escapeHtml(tool.text)}</span><span class="chat-tool-status" title="${label}" aria-label="${label}"></span></button>${open ? this.toolDetail(tool) : ""}`;
  }

  toolDetail(tool) {
    const details = this.view.details;
    const input = details.get(tool.at)?.find((block) => block.type === "input" && block.tool === tool.tool);
    const parts = input
      ? CONVERSATION.describeInput(tool.name, input.text).map((part) => `<div class="chat-meta">${escapeHtml(part.label)}</div><pre class="${part.style}">${escapeHtml(part.text)}</pre>`)
      : [`<div class="chat-meta">Loading…</div>`];
    if (tool.result) {
      const whole = details.get(tool.result.at)?.find((block) => block.type === "result" && block.tool === tool.tool);
      const text = whole ? whole.text : tool.result.text;
      parts.push(`<div class="chat-meta">output</div>`);
      parts.push(text ? `<pre>${escapeHtml(text)}</pre>` : `<div class="chat-meta">${tool.result.images ? "image" : "empty"}</div>`);
      if (tool.result.more && !whole) {
        parts.push(`<button class="chat-link" type="button" data-chat-full="${tool.result.at}">Show all ${tool.result.lines} lines</button>`);
      }
    }
    return `<div class="chat-tool-detail">${parts.join("")}</div>`;
  }

  // ---- actions ----

  async loadDetail(at) {
    const view = this.view;
    if (view.details.has(at)) {
      return;
    }
    const query = paneQuery(view.actor);
    query.set("session", view.conversation.session);
    query.set("at", String(at));
    const data = await apiFetch(`/api/conversation/item?${query}`);
    view.details.set(at, data.blocks || []);
    if (this.view === view) {
      this.render();
    }
  }

  async handleClick(event) {
    const link = event.target.closest?.("[data-preview-url]");
    if (link) {
      // Links open on the selected target, so another view is activated first.
      event.preventDefault();
      if (this.active) {
        handleScreenLinkClick(event);
      }
      return;
    }
    const button = event.target.closest?.("button");
    if (!button || !this.view) {
      return;
    }
    try {
      if (button.dataset.chatToggle) {
        await this.toggle(button.dataset.chatToggle);
      } else if (button.dataset.chatFull) {
        await this.loadDetail(Number(button.dataset.chatFull));
      } else if ("chatOlder" in button.dataset) {
        await this.loadOlder();
      } else if (button.dataset.chatKey && this.active) {
        await sendKey(button.dataset.chatKey);
      } else if ("chatTerminal" in button.dataset && this.active) {
        await showPaneTerminal();
      }
    } catch (error) {
      setStatus(error.message, "danger");
    }
  }

  async toggle(id) {
    const { open, conversation } = this.view;
    if (!open.delete(id)) {
      open.add(id);
    }
    this.render();
    const item = conversation.items.find((entry) => entry.id === id);
    if (open.has(id) && item?.kind === "tool") {
      await this.loadDetail(item.at);
    }
  }

  // Scrolls to the row at an offset, loading the stretch it is in if needed.
  async jumpTo(at) {
    const view = this.view;
    const conversation = view.conversation;
    if (at < conversation.start || at >= conversation.end) {
      const page = await this.fetchPage(view, { after: at });
      if (!page.available || this.view !== view) {
        return;
      }
      CONVERSATION.mergePage(conversation, page);
    }
    view.followTail = false;
    this.render();
    const node = [...this.list.children].find((item) => Number(item.dataset.at) === at);
    if (!node) {
      return;
    }
    this.element.scrollTop += node.getBoundingClientRect().top - this.element.getBoundingClientRect().top - 12;
    view.scrollTop = this.element.scrollTop;
    node.classList.add("history-hit");
    setTimeout(() => node.classList.remove("history-hit"), 1800);
    updateLatestOutputButton();
    updateHistoryRailCurrent();
  }

  // The prompts of the whole session, for History: the file's list, then those
  // that arrived with later rows.
  promptList() {
    const view = this.view;
    const conversation = view?.conversation;
    if (!conversation?.loaded) {
      return [];
    }
    if (view.prompts?.session !== conversation.session && !view.promptsLoading) {
      view.promptsLoading = true;
      apiFetch(`/api/conversation/prompts?${paneQuery(view.actor)}`).then((data) => {
        view.prompts = { session: data.session, list: data.prompts || [] };
        scheduleHistoryRail();
      }).catch(() => {}).finally(() => {
        view.promptsLoading = false;
      });
    }
    const list = view.prompts?.session === conversation.session ? view.prompts.list : [];
    const newest = list.at(-1)?.at ?? -1;
    return [...list, ...conversation.items.filter((item) => item.kind === "prompt" && item.at > newest)];
  }

  // Offset of the last prompt that has passed the top of the view.
  currentPrompt(prompts) {
    const top = this.element.getBoundingClientRect().top + 24;
    const offsets = new Set(prompts.map((prompt) => prompt.at));
    let current = this.view.followTail ? prompts.at(-1)?.at ?? -1 : -1;
    if (current < 0) {
      for (const node of this.list.children) {
        if (node.getBoundingClientRect().top > top) {
          break;
        }
        const at = Number(node.dataset.at);
        current = offsets.has(at) ? at : current;
      }
    }
    return current;
  }
}

// ---- the selected pane ----

// Shows the chat or the terminal of the active view, whichever the pane has now.
function syncChatPanel() {
  const chat = activeExtent() === "chat";
  if (chat) {
    chatPanelFor(activeOutput).bind(currentActor());
  }
  activeOutput.__chat?.show(chat);
  renderViewSwitch();
  elements.appShell.classList.toggle("chat-shown", chat);
  updateLatestOutputButton();
}

async function refreshChat(options = {}) {
  const actor = currentActor();
  syncChatPanel();
  const panel = chatPanelFor(activeOutput);
  if (options.scrollToBottom) {
    panel.follow();
  }
  const shown = await (options.live ? panel.refreshLive() : panel.refresh());
  if (!shown && sameActor(actor, currentActor())) {
    const reason = chatUnavailable.get(chatKey(actor))?.reason;
    await showTerminalView();
    if (options.asked) {
      setStatus(`Terminal view: ${reason || "this pane has no conversation."}`, "neutral");
    }
  }
}

async function showTerminalView() {
  applyUiState();
  syncChatPanel();
  if (!restoreCachedScreen(state.selectedWindowId)) {
    renderPaneLoading(state.selectedWindowId);
  }
  await refreshScreen({ force: true, scrollToBottom: true });
  scheduleAutoFit();
}

// A session that has not reported yet does so with its first prompt; then the
// view showing its terminal moves on to the chat.
function retryChat(actor, show) {
  const missing = chatWanted(actor) ? chatUnavailable.get(chatKey(actor)) : null;
  if (!missing || Date.now() - missing.at < CHAT_RETRY_MS) {
    return;
  }
  missing.at = Date.now();
  apiFetch(`/api/conversation?${paneQuery(actor)}`).then((page) => {
    if (page.available) {
      chatUnavailable.delete(chatKey(actor));
      return show();
    }
    return null;
  }).catch(() => {});
}

function retrySelectedChat() {
  const actor = currentActor();
  retryChat(actor, () => {
    if (sameActor(actor, currentActor())) {
      invalidateScreenRequests();
      applyUiState();
      return refreshChat();
    }
    return null;
  });
}

// Chat again for a pane whose terminal was chosen.
async function showPaneChat() {
  if (!hasSelectedWindow()) {
    return;
  }
  const key = chatKey(currentActor());
  chatTerminalPanes.delete(key);
  chatUnavailable.delete(key);
  invalidateScreenRequests();
  applyUiState();
  if (activeExtent() === "chat") {
    setStatus("Chat: the conversation from the session file. Input still goes to the terminal.", "neutral");
    await refreshChat({ asked: true });
  }
}

// The pane's terminal as last viewed; it keeps it until Chat is pressed.
async function showPaneTerminal() {
  chatTerminalPanes.add(chatKey(currentActor()));
  invalidateScreenRequests();
  await showTerminalView();
}

// History while Chat is shown: the session's own prompts, each one reachable.
function renderChatHistory() {
  const prompts = chatPanelFor(activeOutput).promptList();
  elements.historyRailCount.textContent = prompts.length ? String(prompts.length) : "";
  elements.historyRailClearBtn.hidden = true;
  const html = prompts.map((prompt) => `
    <button class="history-entry" type="button" data-chat-at="${prompt.at}" title="${escapeAttribute(prompt.text.slice(0, 300))}">
      <span class="history-entry-text">${escapeHtml(INPUT_HISTORY_UTILS.inputNeedle(prompt.text, 120) || "(image)")}</span>
      <small>${escapeHtml(chatClock(prompt.time))}</small>
    </button>`).join("") || `<p class="history-rail-empty">The prompts of this session are listed here.</p>`;
  if (elements.historyRailList.__chatHtml === html && elements.historyRailList.querySelector("[data-chat-at], .history-rail-empty")) {
    updateChatHistoryCurrent();
    return;
  }
  elements.historyRailList.innerHTML = html;
  elements.historyRailList.__chatHtml = html;
  updateChatHistoryCurrent({ reveal: true });
}

function updateChatHistoryCurrent(options = {}) {
  const panel = chatPanelFor(activeOutput);
  if (!panel.view) {
    return;
  }
  const current = panel.currentPrompt(panel.promptList());
  elements.historyRailList.querySelectorAll("[data-chat-at]").forEach((button) => {
    const isCurrent = Number(button.dataset.chatAt) === current;
    if (isCurrent && (options.reveal || !button.classList.contains("current"))) {
      button.scrollIntoView({ block: "nearest" });
    }
    button.classList.toggle("current", isCurrent);
  });
}

async function jumpToChatPrompt(at) {
  if (isMobileViewport() && state.mobileScreen !== "chat") {
    setMobileScreen("chat");
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  await chatPanelFor(activeOutput).jumpTo(at);
}

function bindChatEvents() {
  elements.chatViewBtn.addEventListener("click", () => {
    if (activeExtent() === "chat") {
      return;
    }
    showPaneChat().catch((error) => setStatus(error.message, "danger"));
  });
}
