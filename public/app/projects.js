// Projects group the Sessions list: agent sessions that belong together, each
// with its role, then the sessions of no project. The record comes from
// scripts/project-admin.js (or the project-member skill); here the user opens a
// member, opens all of them as split views beside the project's roadmap, and adds
// or removes members. States come from td-hook: busy, waiting for someone, idle.
const PROJECTS_POLL_MS = 10000;
const PROJECTS_IDLE_POLL_MS = 60000;

let projectsList = [];

let projectsAnswer = "";

function sessionListShown() {
  return state.sidebarVisible && state.activeSidebarView === "sessions" && document.visibilityState === "visible";
}

async function loadProjects() {
  let data;
  try {
    data = await apiFetch("/api/projects");
  } catch (error) {
    setStatus(`Projects unavailable: ${error.message}`, "warning");
    return;
  }
  const answer = JSON.stringify(data);
  if (answer === projectsAnswer) {
    return;
  }
  projectsAnswer = answer;
  projectsList = Array.isArray(data.projects) ? data.projects : [];
  const states = new Map((data.agents || [])
    .filter((agent) => agent.targetId === state.selectedTargetId)
    .map((agent) => [agent.windowId, agent.status]));
  state.flatWindows.forEach((window) => {
    if (states.has(Number(window.id))) {
      window.agent_status = states.get(Number(window.id));
    }
  });
  renderSessions();
}

// The card of a member whose pane the list below holds.
function memberPane(member, panes) {
  return member.state === "live" && member.dock?.targetId === state.selectedTargetId
    ? panes.find((pane) => Number(pane.id) === member.dock.windowId) || null
    : null;
}

function projectsForPane(windowId) {
  return projectsList.filter((project) => project.members.some((member) =>
    member.state === "live" && member.dock?.targetId === state.selectedTargetId && member.dock.windowId === Number(windowId)));
}

// The role's short name: the text before its first colon ("eval: owns eval/").
function projectRoleLabel(member) {
  const role = member.role || "";
  const colon = role.indexOf(":");
  return colon > 0 && colon <= 40 ? role.slice(0, colon) : role;
}

// The other projects of a pane shown inside one.
function projectBadgesMarkup(window, shownIn) {
  return projectsForPane(window.id).filter((project) => project !== shownIn).map((project) =>
    `<span class="mini-badge project-badge" title="Also in ${escapeAttribute(project.name)}">${escapeHtml(project.name)}</span>`).join("");
}

function paneMenuButtonMarkup(windowId = "") {
  return `<span class="pane-more-button" role="button" tabindex="0" data-pane-menu="${escapeAttribute(windowId)}" aria-label="Pane actions" title="Projects and more">⋯</span>`;
}

// A member the list below does not hold: on another target, or gone.
function memberCardMarkup(member) {
  const id = member.host === "local" ? member.pane : `${member.host}:${member.pane}`;
  const live = member.state === "live";
  const title = live ? stripAgentGlyph(member.title || member.command) : member.session || member.pane;
  const where = live ? member.cwd : member.state === "stale" ? "not running" : `${member.host} is unreachable`;
  return `
    <button class="pane-item" type="button" data-project-action="open" data-state="${escapeAttribute(member.state)}" aria-disabled="${!(live && member.dock)}"
      title="${escapeAttribute([title, member.role, id, where].filter(Boolean).join("\n"))}">
      <span class="pane-item-head">
        <span class="agent-dot" data-agent="${escapeAttribute(live ? member.agent : "")}"></span>
        <strong>${escapeHtml(title)}</strong>
        <span class="pane-item-id">${escapeHtml(id)}</span>
        <span class="pane-item-controls">${paneMenuButtonMarkup()}</span>
      </span>
      <span class="pane-item-foot">
        ${member.role ? `<span class="pane-role">${escapeHtml(projectRoleLabel(member))}</span>` : ""}
        <span class="pane-cwd"><span class="pane-cwd-head">${escapeHtml(where)}</span></span>
      </span>
    </button>
  `;
}

// "2/7": agents working now (td-hook says busy) out of the group's agents.
function agentCount(states) {
  const count = (test) => states.filter(test).length;
  const working = count((item) => item === "busy");
  const waiting = count((item) => item === "waiting");
  const parts = [
    [working, "working"],
    [waiting, "waiting for an answer"],
    [count((item) => item === "idle"), "idle"],
    [count((item) => item === ""), "without a reported state"],
    [count((item) => item === null), "not running or unreachable"]
  ].filter(([number]) => number).map(([number, label]) => `${number} ${label}`);
  return { working, waiting, total: states.length, tip: `${working} of ${states.length} agents working${parts.length ? `\n${parts.join("\n")}` : ""}` };
}

function sessionGroupMarkup({ id, name, tip, states, actions = "", cards }) {
  const collapsed = state.collapsedProjects.includes(id);
  const agents = agentCount(states);
  return `
    <section class="project-group" data-project-id="${escapeAttribute(id)}">
      <div class="project-head">
        <button class="project-toggle" type="button" data-project-action="toggle" aria-expanded="${!collapsed}" title="${escapeAttribute(tip || name)}">
          <span class="project-chevron" aria-hidden="true">▾</span>
          <strong>${escapeHtml(name)}</strong>
          <span class="project-count${agents.working ? " working" : ""}" title="${escapeAttribute(agents.tip)}">${agents.working}/${agents.total}</span>
          ${collapsed && agents.waiting ? `<span class="agent-dot" data-agent="waiting" title="${agents.waiting} waiting for an answer"></span>` : ""}
        </button>
        ${actions}
      </div>
      ${collapsed ? "" : `<div class="pane-grid pane-cards">${cards}</div>`}
    </section>
  `;
}

function projectGroupMarkup(project, panes) {
  const roadmap = project.roadmap?.targetId ? project.roadmap : null;
  const pending = roadmap?.pending || 0;
  const members = project.members.map((member) => ({ member, pane: memberPane(member, panes) }));
  const byPane = new Map(members.filter((item) => item.pane).map((item) => [item.pane, item.member]));
  const cards = orderedPanes([...byPane.keys()]).map((pane) => paneCardMarkup(pane, { project, member: byPane.get(pane) }))
    .concat(members.filter((item) => !item.pane).map((item) => `<div class="member-elsewhere" data-host="${escapeAttribute(item.member.host)}" data-pane="${escapeAttribute(item.member.pane)}">${memberCardMarkup(item.member)}</div>`));
  return sessionGroupMarkup({
    id: project.id,
    name: project.name,
    tip: [project.name, project.about, ...project.roots].filter(Boolean).join("\n"),
    states: members.map(({ member, pane }) => member.state !== "live" ? null : pane ? pane.agent_status || "" : member.agent),
    cards: cards.join(""),
    actions: `
      ${roadmap ? `<button class="icon-button project-roadmap" type="button" data-project-action="roadmap" aria-label="Roadmap"
        data-preview-url="${escapeAttribute(roadmap.url)}" data-preview-target="${escapeAttribute(roadmap.targetId)}"
        title="${escapeAttribute(pending ? `Roadmap: ${pending} decision${pending === 1 ? "" : "s"} wait for you` : "Roadmap")}">▤${pending ? `<span class="project-pending">${pending}</span>` : ""}</button>` : ""}
      <button class="icon-button project-more" type="button" data-project-action="menu" aria-label="Actions for ${escapeAttribute(project.name)}" title="Open all, add, delete">⋯</button>
    `
  });
}

// The whole list: projects, then the panes of none. `panes` are the connected
// tmux target's; without projects they need no heading.
function sessionGroupsMarkup(panes) {
  const groups = projectsList.map((project) => projectGroupMarkup(project, panes));
  if (!panes.length) {
    return groups.join("");
  }
  const rest = orderedPanes(panes).filter((pane) => !projectsForPane(pane.id).length);
  const cards = rest.map((pane) => paneCardMarkup(pane)).join("");
  if (!groups.length) {
    return `<section class="pane-grid pane-cards">${cards}</section>`;
  }
  return groups.join("") + (rest.length ? sessionGroupMarkup({
    id: "",
    name: "Other sessions",
    tip: "Sessions in no project. Their ⋯ menu adds them to one.",
    states: rest.filter((pane) => paneAgent(pane)).map((pane) => pane.agent_status || ""),
    cards
  }) : "");
}

function closeSessionMenu() {
  document.querySelector(".project-pick-menu")?.remove();
}

function openSessionMenu(control, markup, onPick) {
  closeSessionMenu();
  const menu = document.createElement("div");
  menu.className = "project-pick-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = markup;
  document.body.append(menu);
  const box = control.getBoundingClientRect();
  menu.style.top = `${Math.min(box.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
  menu.style.left = `${Math.max(8, Math.min(box.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.addEventListener("click", (event) => {
    const item = event.target.closest("button");
    if (item) {
      closeSessionMenu();
      Promise.resolve(onPick(item.dataset)).catch((error) => setStatus(error.message, "danger"));
    }
  });
  menu.querySelector("button:not(:disabled)")?.focus();
}

// A card's ⋯: the pane's projects, and closing it.
function openPaneMenu(control) {
  const paneId = control.dataset.paneMenu;
  const project = projectsList.find((item) => item.id === control.closest("[data-project-id]")?.dataset.projectId);
  const elsewhere = control.closest(".member-elsewhere");
  const joined = new Set(paneId === "" ? [] : projectsForPane(paneId).map((item) => item.id));
  // Only tmux panes can be members (the record is keyed by td host and pane id).
  const canJoin = paneId !== "" && getSelectedTarget()?.backend === "tmux";
  openSessionMenu(control, `
    ${canJoin ? `<p>Add to project</p>
    ${projectsList.map((item) => `<button type="button" role="menuitem" data-pick-project="${escapeAttribute(item.id)}" ${joined.has(item.id) ? "disabled" : ""}>${escapeHtml(item.name)}${joined.has(item.id) ? " ✓" : ""}</button>`).join("")}
    <button type="button" role="menuitem" data-pick-project="">New project…</button>
    <hr>` : ""}
    ${project ? `<button type="button" role="menuitem" data-pick-remove>Remove from ${escapeHtml(project.name)}</button>` : ""}
    ${paneId === "" ? "" : `<button class="danger" type="button" role="menuitem" data-pick-kill>${escapeHtml(backendFeature("closeVerb"))} this pane…</button>`}
  `, async (picked) => {
    if ("pickKill" in picked) {
      control.parentElement.querySelector("[data-close-kind]").click();
    } else if ("pickRemove" in picked) {
      const member = project.members.find((item) => elsewhere
        ? item.host === elsewhere.dataset.host && item.pane === elsewhere.dataset.pane
        : item.dock?.targetId === state.selectedTargetId && item.dock.windowId === Number(paneId));
      await postProjects("/api/projects/members/remove", { id: project.id, host: member.host, pane: member.pane });
      setStatus(`Removed ${member.pane} from ${project.name}. It keeps running.`, "success");
    } else {
      await addPaneToProject(picked.pickProject, Number(paneId));
    }
  });
}

function openProjectMenu(control, project) {
  const canOpen = project.roadmap?.targetId || project.members.some((member) => member.dock && member.state === "live");
  openSessionMenu(control, `
    <button type="button" role="menuitem" data-pick-action="open-all" ${canOpen ? "" : "disabled"} title="Every live member as split views in Scratch, with the roadmap pinned in the Browser">Open all side by side</button>
    <button type="button" role="menuitem" data-pick-action="add">Add the focused pane…</button>
    <hr>
    <button class="danger" type="button" role="menuitem" data-pick-action="delete">Delete project…</button>
  `, (picked) => projectAction(picked.pickAction, project));
}

async function addPaneToProject(projectId, windowId) {
  let id = projectId;
  if (!id) {
    const name = window.prompt("New project name:", "");
    if (!name || !name.trim()) {
      return;
    }
    id = (await apiFetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name })
    })).project.id;
  }
  const project = projectsList.find((item) => item.id === id);
  const role = window.prompt(`Role of pane #${windowId}${project ? ` in ${project.name}` : ""} (one line):`, "");
  if (role === null) {
    await loadProjects();
    return;
  }
  await postProjects("/api/projects/members", { id, targetId: state.selectedTargetId, windowId, role });
  setStatus(`Added pane #${windowId} to ${project ? project.name : "the project"}.`, "success");
}

// Splits the actors into halves, alternating side by side and stacked, so
// two members sit side by side and four form a grid.
function projectPaneTree(actors, horizontal = true) {
  if (actors.length === 1) {
    return PANE_TREE.leaf(actors[0]);
  }
  const half = Math.ceil(actors.length / 2);
  return {
    kind: "split",
    id: `split-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    direction: horizontal ? "horizontal" : "vertical",
    ratio: half / actors.length,
    first: projectPaneTree(actors.slice(0, half), !horizontal),
    second: projectPaneTree(actors.slice(half), !horizontal)
  };
}

// Opens in Scratch so a saved layout is not overwritten by its autosave.
async function openProjectMembers(project) {
  const actors = project.members
    .filter((member) => member.dock && member.state === "live")
    .slice(0, 8)
    .map((member) => dockPaneActor(member.dock));
  const browser = project.roadmap?.targetId ? { url: project.roadmap.url, targetId: project.roadmap.targetId } : null;
  if (!actors.length) {
    await openProjectRoadmap(project);
    return;
  }
  const paneRoot = projectPaneTree(actors);
  state.activeLayoutId = null;
  state.activeLayoutSaved = "";
  state.scratchLayout = null;
  await applyLayoutPayload({ paneRoot, activePaneId: PANE_TREE.firstPaneId(paneRoot), browser });
  renderLayouts();
  setStatus(`Opened ${actors.length} view${actors.length === 1 ? "" : "s"} of ${project.name} in Scratch.`, "neutral");
}

async function openProjectRoadmap(project) {
  await loadUrlPreview(project.roadmap.url, { targetId: project.roadmap.targetId });
}

async function postProjects(path, body) {
  await apiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  await loadProjects();
}

async function projectAction(action, project) {
  if (action === "roadmap") {
    await openProjectRoadmap(project);
  } else if (action === "open-all") {
    await openProjectMembers(project);
  } else if (action === "add") {
    const actor = activeLeaf().actor;
    if (!actor.targetId || actor.windowId === null) {
      setStatus("Focus a view with a pane first.", "warning");
      return;
    }
    const role = window.prompt(`Role of this pane in ${project.name} (one line):`, "");
    if (role !== null) {
      await postProjects("/api/projects/members", { id: project.id, targetId: actor.targetId, windowId: actor.windowId, role });
    }
  } else if (action === "delete") {
    if (window.confirm(`Delete project ${project.name}? Only the dock's record goes; the sessions keep running.`)) {
      await postProjects("/api/projects/delete", { id: project.id });
    }
  }
}

function toggleSessionGroup(id) {
  const collapsed = state.collapsedProjects;
  state.collapsedProjects = collapsed.includes(id) ? collapsed.filter((item) => item !== id) : [...collapsed, id];
  saveUiPreferences();
  renderSessions();
}

async function handleSessionGroupClick(event) {
  const paneMenu = event.target.closest?.("[data-pane-menu]");
  if (paneMenu) {
    event.stopPropagation();
    openPaneMenu(paneMenu);
    return;
  }
  const button = event.target.closest?.("[data-project-action]");
  const group = button?.closest("[data-project-id]");
  if (!group) {
    return;
  }
  const project = projectsList.find((item) => item.id === group.dataset.projectId);
  const action = button.dataset.projectAction;
  if (action === "toggle") {
    toggleSessionGroup(group.dataset.projectId);
  } else if (action === "menu") {
    openProjectMenu(button, project);
  } else if (action === "open") {
    const { host, pane } = button.closest(".member-elsewhere").dataset;
    const member = project.members.find((item) => item.host === host && item.pane === pane);
    if (member.dock && member.state === "live") {
      await openDockPane(member.dock);
    } else {
      setStatus(member.dock ? `${pane} is not running.` : `${host} has no connection in the dock; add it in Connect.`, "warning");
    }
  } else {
    await projectAction(action, project);
  }
}

function scheduleProjectsPoll() {
  setTimeout(async () => {
    if (state.authenticated && document.visibilityState === "visible") {
      await loadProjects();
    }
    scheduleProjectsPoll();
  }, sessionListShown() ? PROJECTS_POLL_MS : PROJECTS_IDLE_POLL_MS);
}

function bindProjectsEvents() {
  elements.sessionTree.addEventListener("click", (event) => {
    handleSessionGroupClick(event).catch((error) => setStatus(error.message, "danger"));
  });
  elements.sessionTree.addEventListener("keydown", (event) => {
    const control = event.target.closest?.("[data-pane-menu]");
    if (control && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      openPaneMenu(control);
    }
  });
  elements.showSessionsViewBtn.addEventListener("click", () => loadProjects());
  elements.reloadSessionTreeBtn.addEventListener("click", () => loadProjects());
  document.addEventListener("pointerdown", (event) => {
    if (!event.target.closest?.(".project-pick-menu, [data-pane-menu], [data-project-action=menu]")) {
      closeSessionMenu();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeSessionMenu();
    }
  });
  scheduleProjectsPoll();
}
