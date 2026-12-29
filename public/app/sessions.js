// Session explorer: tree loading, pane cards, pane selection, screen refresh.

function flattenWindows(tree) {
  const flat = [];

  tree.forEach((osWindow) => {
    (osWindow.tabs || []).forEach((tab) => {
      (tab.windows || []).forEach((window) => {
        flat.push({
          ...window,
          osWindowId: osWindow.id,
          osWindowTitle: osWindow.title || "",
          tabId: tab.id,
          tabTitle: tab.title,
          tabLayout: tab.layout,
          osWindowFocused: osWindow.is_focused
        });
      });
    });
  });

  return flat;
}

function getWindowProcessLabel(windowInfo) {
  const rawLabel = (windowInfo.foreground_processes || [])
    .map((item) => (item.cmdline || []).join(" "))
    .filter(Boolean)[0] || (windowInfo.cmdline || []).join(" ");
  const firstCommand = rawLabel.split("|")[0].trim();
  const commandPath = firstCommand.split(/\s+/)[0] || "";
  const basename = commandPath.split(/[\\/]/).filter(Boolean).pop();

  return basename || "process";
}

function syncSessionCreateControl() {
  elements.sessionTree.querySelector("#createWindowBtn").disabled = state.sessionCreating || !state.selectedTargetId;
}

// Sessions are arranged from the terminal; the dock only adds them.
async function createSession() {
  if (state.sessionCreating) {
    setStatus("A create action is already running.", "neutral");
    return;
  }
  state.sessionCreating = true;
  syncSessionCreateControl();
  setStatus("Creating a session...", "neutral");

  try {
    const result = await apiFetch("/api/create-panel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: state.selectedTargetId, socket: state.selectedSocket || "", kind: "window" })
    });

    if (result.socket) {
      state.selectedSocket = result.socket;
    }

    await loadSessions({ forceRefresh: true, refreshPane: false });
    if (result.windowId !== undefined && result.windowId !== null) {
      await selectWindow(result.windowId);
    }
    setStatus(`Created a session with pane #${result.windowId ?? ""}.`, "success");
  } finally {
    state.sessionCreating = false;
    syncSessionCreateControl();
  }
}

async function selectWindow(windowId) {
  const nextWindowId = Number(windowId);
  const selectionChanged = Number(state.selectedWindowId) !== nextWindowId;
  if (selectionChanged) {
    stashRenderedScreen();
  }
  state.selectedWindowId = nextWindowId;
  if (selectionChanged) {
    viewportScrolledBack = false;
  }
  rememberSelectedPane();
  noteScreenActivity();
  if (isMobileViewport()) {
    state.previewVisible = false;
    state.previewPinned = false;
    setMobileScreen("chat");
  }
  invalidateScreenRequests();
  const layoutPane = elements.screenOutput.querySelector(`.tmux-pane[data-layout-pane-id="${nextWindowId}"]`);
  if (selectionChanged && layoutPane) {
    elements.screenOutput.querySelectorAll(".tmux-pane.selected").forEach((node) => node.classList.remove("selected"));
    layoutPane.classList.add("selected");
    state.screenText = paneTextsFor(elements.screenOutput).get(nextWindowId) || "";
  } else if (selectionChanged && !restoreCachedScreen(nextWindowId)) {
    renderPaneLoading(nextWindowId);
  }
  renderSessions();
  renderMobilePaneSwitcher();
  renderViewerMeta();
  applyUiState();
  renderHistoryRail();
  await refreshScreen({
    force: true,
    scrollToBottom: activeExtent() === "screen" || (activeExtent() === "all" && state.allTextFollowTail)
  });
  scheduleAutoFit();
}

// --- tmux pane sizing -------------------------------------------------------
// A tmux pane is as wide as its attached client, or 80x24 when it never had one,
// so lines stop short of the browser. Detached panes are resized to the cells
// that fit this view; attached ones only on request (see fitPaneToScreen).

function renderMobilePaneSwitcher() {
  if (!state.flatWindows.length) {
    elements.mobilePaneSwitcher.hidden = true;
    elements.mobilePaneSwitcher.innerHTML = "";
    return;
  }

  elements.mobilePaneSwitcher.hidden = false;
  elements.mobilePaneSwitcher.innerHTML = orderedPanes(state.flatWindows)
    .map((windowInfo) => {
      const selected = Number(windowInfo.id) === Number(state.selectedWindowId) ? "selected" : "";
      const title = [
        windowInfo.title || `Pane ${windowInfo.id}`,
        windowInfo.tabTitle ? `${state.sessionLabels.tab}: ${windowInfo.tabTitle}` : "",
        windowInfo.cwd || ""
      ].filter(Boolean).join(" · ");
      return `
        <button class="mobile-pane-tab ${selected}" type="button" data-mobile-window-id="${windowInfo.id}" title="${escapeAttribute(title)}">
          ID ${escapeHtml(String(windowInfo.id))}
        </button>
      `;
    })
    .join("");

  elements.mobilePaneSwitcher.querySelectorAll("[data-mobile-window-id]").forEach((button) => {
    button.addEventListener("click", async () => {
      await selectWindow(button.dataset.mobileWindowId);
    });
  });

  const selectedButton = elements.mobilePaneSwitcher.querySelector(".mobile-pane-tab.selected");
  if (selectedButton) {
    const targetLeft = selectedButton.offsetLeft - (elements.mobilePaneSwitcher.clientWidth - selectedButton.clientWidth) / 2;
    elements.mobilePaneSwitcher.scrollLeft = Math.max(0, targetLeft);
  }
}

function bindSessionCreateControl() {
  elements.sessionTree.querySelector("#createWindowBtn").addEventListener("click", async () => {
    try {
      await createSession();
    } catch (error) {
      setTargetHealth("Create failed", "danger");
      setStatus(error.message, "danger");
    }
  });
  syncSessionCreateControl();
}

function renderSessions() {
  if (isPaneDragActive()) {
    paneDragRenderPending = true;
    return;
  }
  const totalWindows = state.flatWindows.length;
  const selectedTarget = getSelectedTarget();
  const labels = state.sessionLabels;
  const newWindowFooter = `
    <section class="os-window-create-block">
      <button
        class="ghost-button session-create-button create-window-card-button"
        id="createWindowBtn"
        type="button"
      >
        <span>${escapeHtml(labels.createWindow)}</span>
        <small>Create ${escapeHtml(labels.osWindow.toLowerCase())} #${state.sessionTree.length + 1}</small>
      </button>
    </section>
  `;

  elements.sessionSummary.textContent = selectedTarget
    ? `${targetLabel(selectedTarget)} · ${plural(totalWindows, "pane")}`
    : "Choose a user in Connect.";

  if (!state.sessionTree.length) {
    elements.sessionTree.innerHTML = `
      ${sessionGroupsMarkup([])}
      <div class="empty-note">No session data yet. Click Connect to load sessions.</div>
      ${newWindowFooter}
    `;
    renderMobilePaneSwitcher();
    bindSessionCreateControl();
    return;
  }

  // Panes are listed by project: the session and window levels carry no
  // information the pane card does not already show.
  elements.sessionTree.innerHTML = `${sessionGroupsMarkup(state.flatWindows)}${newWindowFooter}`;

  elements.sessionTree.querySelectorAll("[data-window-id]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      if (event.target.closest(PANE_CARD_CONTROLS) || Date.now() < suppressSessionClickUntil) {
        return;
      }
      await selectWindow(button.dataset.windowId);
    });
  });

  renderMobilePaneSwitcher();
  bindSessionCreateControl();
}

// The agent in a pane: named by its command, else by td-hook's record.
function paneAgent(pane) {
  const command = pane ? getWindowProcessLabel(pane) : "";
  if (/^(claude|\d+\.\d+\.\d+\S*)$/.test(command)) {
    return "claude";
  }
  return command === "codex" ? "codex" : pane?.agent || "";
}

// Claude Code leads its title with a spinner glyph; the state dot says that better.
function stripAgentGlyph(title) {
  return title.replace(/^[✳✢✶✻✽·⠀-⣿]\s+/u, "") || title;
}

function paneTitle(window) {
  const title = window.title || `Pane ${window.id}`;
  return paneAgent(window) ? stripAgentGlyph(title) : title;
}

// Only what sets a card apart; everything else is in its tooltip.
function paneBadges(window) {
  const badges = [];
  if (window.is_active && Number(window.pane_count) > 1) badges.push("active");
  if (window.is_attached) badges.push("attached");
  if (window.zoomed) badges.push("zoomed");
  if (window.at_prompt) badges.push("prompt");
  return badges;
}

const AGENT_STATUS_TEXT = { busy: "working", waiting: "waiting for an answer", idle: "idle" };

// Two rows: the agent's state, title and number; then its role in the project it
// is listed under and the directory (its end stays visible). The controls take the
// number's place on hover; touch screens have ⋯ only.
function paneCardMarkup(window, { project = null, member = null } = {}) {
  const activeClass = Number(window.id) === Number(state.selectedWindowId) ? "selected" : "";
  const agent = paneAgent(window);
  const process = getWindowProcessLabel(window);
  const title = paneTitle(window);
  const cwd = window.cwd || "";
  const cut = cwd.lastIndexOf("/");
  const cwdHead = cut > 0 ? cwd.slice(0, cut + 1) : "";
  const cwdTail = cut > 0 ? cwd.slice(cut + 1) : cwd;
  const status = agent ? AGENT_STATUS_TEXT[window.agent_status] || "" : "";
  const role = member ? projectRoleLabel(member) : "";
  const tip = [title, member?.role, `#${window.id} · ${process}${status ? ` · ${status}` : ""}`, cwd,
    window.alternate_on ? "full-screen app: no scrollback" : ""].filter(Boolean).join("\n");
  return `
    <button class="pane-item ${activeClass}" type="button" data-window-id="${window.id}" title="${escapeAttribute(tip)}">
      <span class="pane-item-head">
        <span class="agent-dot" data-agent="${escapeAttribute(agent ? window.agent_status || "unknown" : "")}"></span>
        <strong>${escapeHtml(title)}</strong>
        <span class="pane-item-id">#${window.id}</span>
        <span class="pane-item-controls">${paneMenuButtonMarkup(window.id)}${closeButtonMarkup(window.id, title)}</span>
      </span>
      <span class="pane-item-foot">
        ${role ? `<span class="pane-role">${escapeHtml(role)}</span>` : ""}
        ${agent === "claude" ? "" : `<small class="pane-process">${escapeHtml(process)}</small>`}
        <span class="pane-cwd"><span class="pane-cwd-head">${escapeHtml(cwdHead)}</span><span class="pane-cwd-tail">${escapeHtml(cwdTail)}</span></span>
        <span class="badge-list">${projectBadgesMarkup(window, project)}${paneBadges(window).map((badge) => `<span class="mini-badge">${badge}</span>`).join("")}</span>
      </span>
    </button>
  `;
}

// The close control lives inside the pane button, so it is a span, not a button.
function closeButtonMarkup(id, title) {
  return `<span
    class="session-close-button"
    role="button"
    tabindex="0"
    aria-label="Kill ${escapeAttribute(title)}"
    title="Kill ${escapeAttribute(title)}"
    data-close-pane="${escapeAttribute(id)}"
    data-close-title="${escapeAttribute(title)}"
  >×</span>`;
}

async function handleSessionCloseClick(event) {
  const control = event.target.closest?.("[data-close-pane]");
  if (!control) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (!state.selectedTargetId || !window.confirm(`Kill pane "${control.dataset.closeTitle}"? Its process will be closed.`)) {
    return;
  }
  try {
    await apiFetch("/api/close-panel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetId: state.selectedTargetId,
        socket: state.selectedSocket || "",
        kind: "pane",
        id: Number(control.dataset.closePane)
      })
    });
    setStatus(`Pane "${control.dataset.closeTitle}" closed.`, "success");
    await loadSessions();
  } catch (error) {
    setStatus(error.message, "danger");
  }
}

function getSessionPaneFromEvent(event) {
  return event.target.closest?.("[data-window-id]") || null;
}

function handleSessionPointerDown(event) {
  const pane = getSessionPaneFromEvent(event);
  if (!pane || event.target.closest?.(PANE_CARD_CONTROLS) || !["touch", "pen"].includes(event.pointerType)) {
    sessionPointerStart = null;
    return;
  }

  sessionPointerStart = {
    pointerId: event.pointerId,
    windowId: pane.dataset.windowId,
    x: event.clientX,
    y: event.clientY,
    time: Date.now()
  };
}

async function handleSessionPointerUp(event) {
  if (!sessionPointerStart || sessionPointerStart.pointerId !== event.pointerId) {
    return;
  }

  const start = sessionPointerStart;
  sessionPointerStart = null;
  const pane = getSessionPaneFromEvent(event);
  const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
  const elapsed = Date.now() - start.time;

  if (!pane || pane.dataset.windowId !== start.windowId || moved > 14 || elapsed > 900) {
    return;
  }

  suppressSessionClickUntil = Date.now() + 650;
  event.preventDefault();
  await selectWindow(start.windowId);
}

async function loadSessions(options = {}) {
  if (!state.selectedTargetId) {
    setStatus("Choose a connection target from the top selector first.", "warning");
    return;
  }

  // The host can be reachable while its terminal list fails (no tmux server).
  refreshHostStats().catch(() => {});
  const requestSerial = ++sessionRequestSerial;
  const capturedTargetId = state.selectedTargetId;
  const capturedSocket = state.selectedSocket;
  const query = new URLSearchParams({
    targetId: capturedTargetId
  });

  if (capturedSocket) {
    query.set("socket", capturedSocket);
  }

  const data = await apiFetch(`/api/sessions?${query.toString()}`);
  if (
    requestSerial !== sessionRequestSerial ||
    capturedTargetId !== state.selectedTargetId ||
    capturedSocket !== state.selectedSocket
  ) {
    return;
  }

  const previousWindowId = state.selectedWindowId;
  const deferPaneRefresh = isMobileViewport() && state.mobileScreen !== "chat";
  state.sessionTree = data.tree || [];
  state.sessionLabels = data.labels || SESSION_LABELS;
  state.flatWindows = flattenWindows(state.sessionTree);
  state.selectedSocket = data.selectedSocket || "";
  if (!capturedSocket) {
    defaultSockets.set(capturedTargetId, state.selectedSocket);
  }
  renderSocketOptions(data.sockets || [], state.selectedSocket);

  const restoredWindowId = hasSelectedWindow() ? null : findRestorablePane(capturedTargetId);
  if (restoredWindowId !== null) {
    state.selectedWindowId = restoredWindowId;
  } else if (deferPaneRefresh && state.selectedWindowId) {
    if (!state.flatWindows.some((window) => Number(window.id) === Number(state.selectedWindowId))) {
      state.selectedWindowId = null;
    }
  } else if (!deferPaneRefresh && !hasSelectedWindow() && state.flatWindows[0]) {
    state.selectedWindowId = Number(state.flatWindows[0].id);
  } else if (
    !deferPaneRefresh &&
    hasSelectedWindow() &&
    !state.flatWindows.some((window) => Number(window.id) === Number(state.selectedWindowId))
  ) {
    state.selectedWindowId = state.flatWindows[0] ? Number(state.flatWindows[0].id) : null;
  }

  const selectedWindowChanged = Number(previousWindowId) !== Number(state.selectedWindowId);
  rememberSelectedPane();
  if (selectedWindowChanged) {
    invalidateScreenRequests();
    if (hasSelectedWindow() && !deferPaneRefresh) {
      renderPaneLoading(state.selectedWindowId);
    }
  }

  renderSessions();
  renderViewerMeta();
  setTargetHealth("Connected", "success");
  updateStatusBar();
  sendClientDebug("loadSessions:rendered", null, { force: true });
  if (hasSelectedWindow() && !selectedWindowChanged && !selectedWindowFitsView()) {
    scheduleExternalFit();
  }

  if (hasSelectedWindow() && !deferPaneRefresh) {
    if (options.refreshPane !== false) {
      await refreshScreen({
        force: Boolean(options.forceRefresh),
        scrollToBottom: Boolean(options.scrollToBottom || (selectedWindowChanged && activeExtent() === "screen"))
      });
    } else if (selectedWindowChanged) {
      state.screenText = "";
      elements.screenOutput.textContent = "The current pane changed. Click Refresh to update content.";
    }
  } else if (!hasSelectedWindow()) {
    elements.screenOutput.textContent = deferPaneRefresh
      ? "Select a session before loading pane content."
      : "No pane is available to display.";
  }
}

async function refreshScreen(options = {}) {
  if (!state.selectedTargetId || !hasSelectedWindow()) {
    return;
  }

  if (activeExtent() === "chat") {
    await refreshChat(options);
    return;
  }
  retrySelectedChat();

  if (state.refreshing && !options.force) {
    return;
  }

  if (activeExtent() === "all" && !state.allTextFollowTail && !options.force) {
    setStatus("Browsing history · All auto refresh paused.", "neutral");
    return;
  }

  const requestSerial = ++screenRequestSerial;
  const capturedTargetId = state.selectedTargetId;
  const capturedSocket = state.selectedSocket;
  const capturedWindowId = state.selectedWindowId;
  const capturedExtent = activeExtent();
  if (screenAbortController) {
    screenAbortController.abort();
  }
  const requestController = new AbortController();
  screenAbortController = requestController;
  state.refreshing = true;

  try {
    const query = new URLSearchParams({
      targetId: capturedTargetId,
      windowId: String(capturedWindowId),
      extent: capturedExtent
    });

    if (capturedSocket) {
      query.set("socket", capturedSocket);
    }

    const screenKey = `${capturedTargetId}|${capturedSocket}|${capturedWindowId}|${capturedExtent}`;
    // Loading/error placeholders clear state.screenText, which disables the shortcut.
    const canSkipUnchanged =
      renderedScreen.key === screenKey &&
      state.screenText !== "" &&
      renderedScreen.text === state.screenText &&
      elements.screenOutput.getAttribute("aria-busy") !== "true";
    if (canSkipUnchanged && renderedScreen.hash && !options.noDelta) {
      query.set("since", renderedScreen.hash);
      query.set("delta", "1");
    }

    const data = await apiFetch(`/api/screen?${query.toString()}`, {
      signal: requestController.signal
    });
    if (data.delta) {
      // The server described the new text relative to the one we rendered.
      if (canSkipUnchanged && data.base === renderedScreen.hash && typeof renderedScreen.text === "string") {
        data.text = TERMINAL_LINES.applyLineDelta(TERMINAL_LINES.splitLines(renderedScreen.text), data).join("\n");
      } else if (requestSerial === screenRequestSerial) {
        state.refreshing = false;
        return refreshScreen({ ...options, force: true, noDelta: true });
      }
    }
    if (
      requestSerial === screenRequestSerial &&
      capturedTargetId === state.selectedTargetId &&
      capturedSocket === state.selectedSocket &&
      Number(capturedWindowId) === Number(state.selectedWindowId) &&
      capturedExtent === activeExtent()
    ) {
      if (data.unchanged && canSkipUnchanged) {
        renderScreenData(renderedScreen.data || { text: state.screenText }, options);
      } else {
        const nextText = data.text || "";
        if (renderedScreen.key === screenKey && nextText !== state.screenText) {
          noteScreenActivity();
        }
        renderScreenData(data, options);
        renderedScreen = { key: screenKey, hash: data.hash || "", text: state.screenText, data };
        rememberScreen(renderedScreen);
      }
    }
  } catch (error) {
    if (error?.name === "AbortError") {
      return;
    }

    if (
      requestSerial === screenRequestSerial &&
      capturedTargetId === state.selectedTargetId &&
      capturedSocket === state.selectedSocket &&
      Number(capturedWindowId) === Number(state.selectedWindowId)
    ) {
      state.screenText = "";
      leaveWindowLayout();
      elements.screenOutput.textContent = `Pane #${capturedWindowId} could not be loaded. Click Refresh to try again.`;
      elements.screenOutput.setAttribute("aria-busy", "false");
      elements.screenOutput.dataset.paneId = String(capturedWindowId);
    }
    throw error;
  } finally {
    if (requestSerial === screenRequestSerial) {
      state.refreshing = false;
      if (screenAbortController === requestController) {
        screenAbortController = null;
      }
    }
  }
}

function bindSessionsEvents() {
  elements.reloadSessionsBtn.addEventListener("click", async () => {
    try {
      await loadSessions({ forceRefresh: true, scrollToBottom: activeExtent() === "all" });
    } catch (error) {
      setTargetHealth("Refresh failed", "danger");
      setStatus(error.message, "danger");
    }
  });

  elements.reloadSessionTreeBtn.addEventListener("click", async () => {
    try {
      await loadSessions({ forceRefresh: true, scrollToBottom: activeExtent() === "all" });
    } catch (error) {
      setTargetHealth("Refresh failed", "danger");
      setStatus(error.message, "danger");
    }
  });

  elements.sessionTree.addEventListener("click", (event) => {
    handleSessionCloseClick(event).catch((error) => setStatus(error.message, "danger"));
  });

  elements.sessionTree.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && event.target.closest?.("[data-close-pane]")) {
      handleSessionCloseClick(event).catch((error) => setStatus(error.message, "danger"));
    }
  });

  elements.sessionTree.addEventListener("pointerdown", handleSessionPointerDown);

  elements.sessionTree.addEventListener("pointerup", (event) => {
    handleSessionPointerUp(event).catch((error) => setStatus(error.message, "danger"));
  });

  elements.sessionTree.addEventListener("pointercancel", () => {
    sessionPointerStart = null;
  });
}
