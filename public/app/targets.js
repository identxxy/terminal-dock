// Connect view: the users of this machine that let the dock use their terminals, and
// any other hosts reached over ssh. Users register themselves (server/routes/users.js).

const CONNECT_REFRESH_MS = 15 * 1000;

// targetId -> what a user's row says under the name: { text, busy, waiting } or { error }.
const userStatus = new Map();

let connectRefreshing = false;

function isOwnTarget(target) {
  return target.transport === "local" && !target.user;
}

function syncTargetBackendFormState(options = {}) {
  const backend = normalizeBackend(elements.targetBackend.value);
  const defaults = getBackendDefaults(backend);
  const others = Object.values(BACKEND_DEFAULTS).filter((item) => item !== defaults);
  elements.targetKittyBinaryField.hidden = backend !== "kitty";
  elements.targetTmuxBinaryField.hidden = backend !== "tmux";
  elements.targetSocketPattern.placeholder = defaults.socketPlaceholder;
  elements.targetDefaultSocket.placeholder = defaults.defaultSocketPlaceholder;
  // Switching backends swaps an untouched socket pattern for the other default.
  if (options.swapSocketPattern && others.some((item) => elements.targetSocketPattern.value.trim() === item.socketPattern)) {
    elements.targetSocketPattern.value = defaults.socketPattern;
  }
}

// Whose terminals these are and how they are reached is fixed; the rest can be edited.
function readTargetForm() {
  const target = getEditingTarget();
  const isSsh = target.transport === "ssh";
  return {
    ...target,
    name: isSsh ? elements.targetName.value.trim() : target.name,
    sshTarget: isSsh ? elements.targetSsh.value.trim() : "",
    backend: normalizeBackend(elements.targetBackend.value),
    kittyBinary: elements.targetKittyBinary.value.trim(),
    tmuxBinary: elements.targetTmuxBinary.value.trim(),
    socketPattern: elements.targetSocketPattern.value.trim(),
    defaultSocket: elements.targetDefaultSocket.value.trim(),
    notes: elements.targetNotes.value.trim()
  };
}

function writeTargetForm(target) {
  const isSsh = target.transport === "ssh";
  elements.targetFormTitle.textContent = `Settings of ${targetLabel(target)}`;
  elements.targetNameField.hidden = !isSsh;
  elements.targetSshField.hidden = !isSsh;
  elements.targetName.required = isSsh;
  elements.targetSsh.required = isSsh;
  elements.targetName.value = target.name;
  elements.targetSsh.value = target.sshTarget;
  elements.targetBackend.value = normalizeBackend(target.backend);
  elements.targetKittyBinary.value = target.kittyBinary;
  elements.targetTmuxBinary.value = target.tmuxBinary;
  elements.targetSocketPattern.value = target.socketPattern;
  elements.targetDefaultSocket.value = target.defaultSocket;
  elements.targetNotes.value = target.notes;
  // The dock always shows the account it runs as.
  elements.removeTargetBtn.hidden = isOwnTarget(target) && state.targets.filter(isOwnTarget).length < 2;
  syncTargetBackendFormState();
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function describeUserSessions(target, data) {
  const tree = data.tree || [];
  const panes = tree.flatMap((osWindow) => osWindow.tabs.flatMap((tab) => tab.windows));
  if (!tree.length) {
    return { text: `no ${target.backend} running` };
  }
  return {
    text: target.backend === "kitty" ? plural(panes.length, "window") : plural(tree.length, "session"),
    busy: panes.filter((pane) => pane.agent_status === "busy").length,
    waiting: panes.filter((pane) => pane.agent_status === "waiting").length
  };
}

function describeUserError(target, message) {
  if (/^No kitty sockets/.test(message)) {
    return { text: "no kitty running" };
  }
  if (target.user && /Permission denied/.test(message)) {
    return { error: `No access any more. ${target.user} can register again.` };
  }
  return { error: message };
}

function targetRow(target) {
  const label = targetLabel(target);
  const selected = target.id === state.selectedTargetId;
  const status = target.transport === "ssh" ? { text: target.sshTarget } : userStatus.get(target.id) || { text: "…" };
  const agents = [["busy", status.busy, "working"], ["waiting", status.waiting, "waiting for an answer"]]
    .filter(([, count]) => count)
    .map(([agent, count, meaning]) => `<span class="target-agents" title="${plural(count, "agent")} ${meaning}"><span class="agent-dot" data-agent="${agent}"></span>${count}</span>`)
    .join("");
  return `
    <div class="target-row ${selected ? "selected" : ""}">
      <button class="target-chip" type="button" data-target-id="${escapeAttribute(target.id)}" aria-current="${selected}">
        <span class="target-name">${escapeHtml(label)}${isOwnTarget(target) ? `<em>runs this dock</em>` : ""}</span>
        <small class="${status.error ? "danger-text" : ""}">${escapeHtml(status.error || status.text)}${agents}</small>
      </button>
      <button class="ghost-button head-text-button" type="button" data-edit-target="${escapeAttribute(target.id)}" aria-label="Settings of ${escapeAttribute(label)}">Edit</button>
    </div>
  `;
}

function renderSavedTargets() {
  updateStatusBar();
  const local = state.targets.filter((target) => target.transport !== "ssh");
  // The dock's own account first, then the others by name.
  local.sort((a, b) => Boolean(a.user) - Boolean(b.user) || targetLabel(a).localeCompare(targetLabel(b)));
  elements.savedTargets.innerHTML = local.map(targetRow).join("");

  const users = new Set(local.map((target) => target.user || ""));
  elements.connectSummary.textContent = `${plural(users.size, "user")} on ${state.host.name}`;
  elements.registerCommand.textContent = state.host.registerCommand;
  elements.addKittyBtn.hidden = local.some((target) => isOwnTarget(target) && target.backend === "kitty");
  elements.addKittyBtn.textContent = `Show ${state.host.user}'s kitty windows too`;

  const others = state.targets.filter((target) => target.transport === "ssh");
  elements.otherHostsSection.hidden = !others.length;
  elements.otherHostsCount.textContent = others.length;
  elements.otherTargets.innerHTML = others.map(targetRow).join("");
}

function applyHost(host) {
  state.host = host;
  document.title = `${host.name} · Terminal Dock`;
  elements.hostNames.forEach((element) => {
    element.textContent = host.name;
  });
}

function isConnectShown() {
  return state.authenticated && state.sidebarVisible && state.activeSidebarView === "ssh" && document.visibilityState === "visible";
}

// Newly registered users and everyone's sessions, while Connect is on screen.
async function refreshConnect() {
  if (connectRefreshing) {
    return;
  }
  connectRefreshing = true;
  try {
    const data = await apiFetch("/api/targets");
    applyHost(data.host);
    state.targets = data.targets;
    if (!state.targets.some((target) => target.id === state.selectedTargetId)) {
      state.selectedTargetId = data.lastSelectedTargetId;
      clearSessionSelection();
    }
    if (!getEditingTarget()) {
      setTargetFormOpen(false);
    }
    renderSavedTargets();
    await Promise.all(state.targets.filter((target) => target.transport !== "ssh").map(async (target) => {
      try {
        userStatus.set(target.id, describeUserSessions(target, await apiFetch(`/api/sessions?${new URLSearchParams({ targetId: target.id })}`)));
      } catch (error) {
        userStatus.set(target.id, describeUserError(target, error.message));
      }
      renderSavedTargets();
    }));
  } finally {
    connectRefreshing = false;
  }
}

// The settings of one target; the list alone is enough otherwise.
function setTargetFormOpen(open) {
  elements.targetForm.hidden = !open;
  if (open) {
    elements.targetForm.scrollIntoView({ block: "nearest" });
  }
}

function editTarget(targetId) {
  cancelMobileAutoConnect({ suppress: true });
  state.editingTargetId = targetId;
  writeTargetForm(getEditingTarget());
  setTargetFormOpen(true);
}

async function switchTarget(targetId) {
  cancelMobileAutoConnect({ suppress: true });
  if (targetId !== state.selectedTargetId) {
    state.selectedTargetId = targetId;
    clearSessionSelection();
    renderSavedTargets();
    setTargetFormOpen(false);
    await apiFetch("/api/targets/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId })
    });
  }
  setTargetHealth("Connecting", "neutral");
  await connectSelectedTarget();
  if (!isMobileViewport()) {
    state.activeSidebarView = "sessions";
    applyUiState();
  }
}

function renderSocketOptions(sockets, selectedSocket) {
  const safeSockets = sockets?.length ? sockets : [""];
  // One socket is no choice.
  elements.socketSelect.closest("label").hidden = safeSockets.length < 2;
  elements.socketSelect.innerHTML = safeSockets
    .map((socket) => {
      const label = socket || "Auto-select latest socket";
      const selected = socket === selectedSocket ? "selected" : "";
      return `<option value="${escapeAttribute(socket)}" ${selected}>${escapeHtml(label)}</option>`;
    })
    .join("");

  elements.socketSelect.value = selectedSocket || "";
  updateStatusBar();
}

function clearSessionSelection() {
  invalidateSessionRequests();
  state.selectedSocket = "";
  state.sessionTree = [];
  state.flatWindows = [];
  state.selectedWindowId = null;
  state.screenText = "";
  state.allTextFollowTail = true;
  clearImageAttachment();
  if (isMobileViewport()) {
    state.mobileScreen = "connect";
    resetMobileStack("connect");
    state.activeSidebarView = "ssh";
    state.sidebarVisible = true;
  }
  renderSocketOptions([], "");
  renderSessions();
  renderViewerMeta();
  renderImageAttachment();
  state.sessionLabels = labelsForTarget(getSelectedTarget());
  state.sessionBackend = normalizeBackend(getSelectedTarget()?.backend);
  elements.screenOutput.textContent = "Waiting for a pane...";
  updateStatusBar();
}

async function loadTargets() {
  const previousSelected = state.selectedTargetId;
  const data = await apiFetch("/api/targets");

  applyHost(data.host);
  state.targets = data.targets || [];
  state.selectedTargetId = state.targets.some((target) => target.id === previousSelected)
    ? previousSelected
    : data.lastSelectedTargetId || state.targets[0]?.id || "";

  renderSavedTargets();
  updateStatusBar();
}

function postTarget(target) {
  return apiFetch("/api/targets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target })
  });
}

async function saveTarget() {
  const data = await postTarget(readTargetForm());
  setTargetFormOpen(false);
  await refreshConnect();
  setStatus(`Settings of ${targetLabel(data.target)} saved.`, "success");
}

async function removeTarget() {
  const target = getEditingTarget();
  const label = targetLabel(target);
  const question = target.user
    ? `Remove ${label} from this dock? Their sessions keep running, and they can register again.`
    : `Remove ${label} from this dock? The sessions keep running.`;
  if (!window.confirm(question)) {
    return;
  }
  await apiFetch("/api/targets/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetId: target.id })
  });
  setTargetFormOpen(false);
  await refreshConnect();
  setStatus(`${label} removed.`, "success");
}

// navigator.clipboard needs https or localhost; a dock opened by IP has neither.
async function copyRegisterCommand() {
  const range = document.createRange();
  range.selectNodeContents(elements.registerCommand);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  const copied = navigator.clipboard
    ? await navigator.clipboard.writeText(state.host.registerCommand).then(() => true, () => false)
    : document.execCommand("copy");
  elements.copyRegisterBtn.textContent = copied ? "Copied" : "Selected";
  setTimeout(() => {
    elements.copyRegisterBtn.textContent = "Copy";
  }, 1500);
}

async function testTargetRequest(requestBody) {
  const result = await apiFetch("/api/targets/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(requestBody)
  });

  setTargetHealth("Connection OK", "success");
  if (result.labels) {
    state.sessionLabels = result.labels;
  }
  renderSocketOptions(result.sockets || [], result.selectedSocket || "");
  state.selectedSocket = result.selectedSocket || "";
  if (requestBody.targetId && !requestBody.socket) {
    defaultSockets.set(requestBody.targetId, state.selectedSocket);
  }
  const target = requestBody.target || state.targets.find((item) => item.id === requestBody.targetId);
  setStatus(`${targetLabel(target)}: ${plural(result.windowCount, "pane")}${result.sockets.length > 1 ? ` in ${result.sockets.length} sockets` : ""}.`, "success");

  return result;
}

async function testDraftTarget() {
  return testTargetRequest({
    target: readTargetForm(),
    socket: state.selectedSocket || ""
  });
}

async function connectSelectedTarget(options = {}) {
  if (!state.selectedTargetId) {
    setStatus("Choose a user in Connect first.", "warning");
    return;
  }

  if (options.source !== "auto") {
    cancelMobileAutoConnect({ suppress: true });
  }

  sendClientDebug("connectSelectedTarget:start", null, { force: true });
  await testTargetRequest({
    targetId: state.selectedTargetId,
    socket: state.selectedSocket || ""
  });
  await loadSessions({ forceRefresh: true, scrollToBottom: activeExtent() === "all" });
  if (isMobileViewport()) {
    setMobileScreen("sessions");
  }
  sendClientDebug("connectSelectedTarget:done", null, { force: true });
}

function bindTargetsEvents() {
  elements.targetForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await saveTarget();
    } catch (error) {
      setStatus(error.message, "danger");
    }
  });

  elements.targetBackend.addEventListener("change", () => syncTargetBackendFormState({ swapSocketPattern: true }));

  elements.reloadTargetsBtn.addEventListener("click", async () => {
    try {
      await refreshConnect();
    } catch (error) {
      setStatus(error.message, "danger");
    }
  });

  elements.copyRegisterBtn.addEventListener("click", copyRegisterCommand);

  elements.addKittyBtn.addEventListener("click", async () => {
    try {
      await postTarget({ name: `${state.host.user} kitty`, transport: "local", backend: "kitty" });
      await refreshConnect();
    } catch (error) {
      setStatus(error.message, "danger");
    }
  });

  elements.removeTargetBtn.addEventListener("click", async () => {
    try {
      await removeTarget();
    } catch (error) {
      setStatus(error.message, "danger");
    }
  });

  for (const button of [elements.showSshViewBtn, elements.mobileBackToConnectBtn]) {
    button.addEventListener("click", () => refreshConnect().catch(() => {}));
  }

  setInterval(() => {
    if (isConnectShown()) {
      refreshConnect().catch(() => {});
    }
  }, CONNECT_REFRESH_MS);

  elements.cancelTargetBtn.addEventListener("click", () => setTargetFormOpen(false));

  const onRowClick = async (event) => {
    const edit = event.target.closest("[data-edit-target]");
    if (edit) {
      editTarget(edit.dataset.editTarget);
      return;
    }
    const chip = event.target.closest("[data-target-id]");
    if (!chip) {
      return;
    }
    try {
      await switchTarget(chip.dataset.targetId);
    } catch (error) {
      setTargetHealth("Connection failed", "danger");
      setStatus(error.message, "danger");
    }
  };
  elements.savedTargets.addEventListener("click", onRowClick);
  elements.otherTargets.addEventListener("click", onRowClick);

  elements.testTargetBtn.addEventListener("click", async () => {
    cancelMobileAutoConnect({ suppress: true });
    try {
      await testDraftTarget();
    } catch (error) {
      setTargetHealth("Test failed", "danger");
      setStatus(error.message, "danger");
    }
  });

  elements.connectTargetBtn.addEventListener("click", async () => {
    try {
      await connectSelectedTarget();
    } catch (error) {
      setTargetHealth("Connection failed", "danger");
      setStatus(error.message, "danger");
    }
  });

  elements.socketSelect.addEventListener("change", async () => {
    invalidateSessionRequests();
    state.selectedSocket = elements.socketSelect.value;
    try {
      await loadSessions({ forceRefresh: true, scrollToBottom: activeExtent() === "all" });
    } catch (error) {
      setTargetHealth("Switch failed", "danger");
      setStatus(error.message, "danger");
    }
  });
}
