// Projects view: agent sessions grouped by project with each one's role. The
// record comes from scripts/project-admin.js (or the project-member skill);
// here the user opens a member, opens all of them as split views beside the
// project's roadmap, adds the current pane or removes a member. A member's dot
// shows its agent's state (td-hook): busy, waiting for someone, idle. Pane cards
// in Sessions show their projects and a control to add the pane to one.
const PROJECTS_POLL_MS = 10000;
const PROJECTS_IDLE_POLL_MS = 60000;

let projectsList = [];

function projectsViewShown() {
  return state.sidebarVisible && state.activeSidebarView === "projects" && document.visibilityState === "visible";
}

async function loadProjects() {
  try {
    const data = await apiFetch("/api/projects");
    const next = Array.isArray(data.projects) ? data.projects : [];
    const membershipChanged = projectMembershipKey(next) !== projectMembershipKey(projectsList);
    projectsList = next;
    if (membershipChanged) {
      renderSessions();
    }
  } catch (error) {
    elements.projectsList.innerHTML = `<p class="empty-note">Projects unavailable: ${escapeHtml(error.message)}</p>`;
    return;
  }
  renderProjects();
}

function projectMembershipKey(projects) {
  return projects.map((project) => `${project.name}:${project.members.map((member) =>
    `${member.dock?.targetId}/${member.dock?.windowId}/${member.state}/${member.role}/${member.agent}`).join(",")}`).join(";");
}

// Live memberships of a pane on the selected target, for its Sessions card.
function projectsForPane(windowId) {
  return projectsList.flatMap((project) => project.members
    .filter((member) => member.state === "live" && member.dock
      && member.dock.targetId === state.selectedTargetId && member.dock.windowId === Number(windowId))
    .map((member) => ({ project, member })));
}

function projectBadgesMarkup(window) {
  return projectsForPane(window.id).map(({ project, member }) =>
    `<span class="mini-badge project-badge" title="${escapeAttribute(`${project.name}: ${member.role}`)}">${escapeHtml(project.name)}</span>`).join("");
}

// Only tmux panes can be members (the record is keyed by td host and pane id).
function projectPickMarkup(window) {
  if (getSelectedTarget()?.backend !== "tmux") {
    return "";
  }
  return `<span class="project-pick-button" role="button" tabindex="0" data-project-pick="${escapeAttribute(window.id)}"
    aria-label="Add to a project" title="Add to a project">+</span>`;
}

function closeProjectPicker() {
  document.querySelector(".project-pick-menu")?.remove();
}

function openProjectPicker(control) {
  closeProjectPicker();
  const windowId = Number(control.dataset.projectPick);
  const joined = new Set(projectsForPane(windowId).map(({ project }) => project.id));
  const menu = document.createElement("div");
  menu.className = "project-pick-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <p>Add to project</p>
    ${projectsList.map((project) => `<button type="button" role="menuitem" data-pick-project="${escapeAttribute(project.id)}" ${joined.has(project.id) ? "disabled" : ""}>${escapeHtml(project.name)}${joined.has(project.id) ? " ✓" : ""}</button>`).join("")}
    <button type="button" role="menuitem" data-pick-project="">New project…</button>
  `;
  document.body.append(menu);
  const box = control.getBoundingClientRect();
  menu.style.top = `${Math.min(box.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
  menu.style.left = `${Math.max(8, Math.min(box.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.addEventListener("click", (event) => {
    const item = event.target.closest("[data-pick-project]");
    if (item) {
      closeProjectPicker();
      addPaneToProject(item.dataset.pickProject, windowId).catch((error) => setStatus(error.message, "danger"));
    }
  });
  menu.querySelector("button:not(:disabled)")?.focus();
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

// The role's short name: the text before its first colon ("eval: owns eval/").
function projectRoleLabel(member) {
  const role = member.role || member.session || member.pane;
  const colon = role.indexOf(":");
  return colon > 0 && colon <= 40 ? role.slice(0, colon) : role;
}

function projectMemberRow(member) {
  const id = `${member.host}:${member.pane}`;
  const where = member.state === "live" ? `${member.title || member.command}\n${member.cwd}` : `${member.state} (session ${member.session || "?"})`;
  const tip = `${member.role}\n${id}${member.agent ? ` · ${member.agent}` : ""} · ${where}`;
  return `
    <div class="project-member" data-state="${escapeAttribute(member.state)}" data-agent="${escapeAttribute(member.agent || "")}" data-host="${escapeAttribute(member.host)}" data-pane="${escapeAttribute(member.pane)}">
      <button class="project-member-main" type="button" data-project-action="open" ${member.dock && member.state === "live" ? "" : "disabled"} title="${escapeAttribute(tip)}">
        <span class="project-member-dot" aria-hidden="true"></span>
        <span class="project-member-role">${escapeHtml(projectRoleLabel(member))}</span>
        <span class="project-member-id">${escapeHtml(member.host === "local" ? member.pane : id)}</span>
      </button>
      <button class="icon-button project-member-remove" type="button" data-project-action="remove" aria-label="Remove ${escapeAttribute(id)}" title="Remove from project">×</button>
    </div>
  `;
}

// "2/7": agents working now (td-hook says busy) out of the project's agents.
function projectAgentCount(project) {
  const total = project.members.length;
  const count = (test) => project.members.filter(test).length;
  const working = count((member) => member.state === "live" && member.agent === "busy");
  const parts = [
    [working, "working"],
    [count((member) => member.state === "live" && member.agent === "waiting"), "waiting for a prompt"],
    [count((member) => member.state === "live" && member.agent === "idle"), "idle"],
    [count((member) => member.state === "live" && !member.agent), "without a reported state"],
    [count((member) => member.state !== "live"), "not running or unreachable"]
  ].filter(([number]) => number).map(([number, label]) => `${number} ${label}`);
  return { working, total, tip: `${working} of ${total} agents working${parts.length ? `\n${parts.join("\n")}` : ""}` };
}

function renderProjects() {
  if (!projectsList.length) {
    elements.projectsList.innerHTML = `<p class="empty-note">No projects yet. Ask an agent to set up a team (project-member skill), or use New.</p>`;
    return;
  }
  elements.projectsList.innerHTML = projectsList.map((project) => {
    const live = project.members.filter((member) => member.dock && member.state === "live").length;
    const tip = [project.about, ...project.roots].filter(Boolean).join("\n");
    const roadmap = project.roadmap?.targetId ? project.roadmap : null;
    const pending = roadmap?.pending || 0;
    const agents = projectAgentCount(project);
    return `
      <section class="project-card" data-project-id="${escapeAttribute(project.id)}">
        <div class="project-head">
          <strong title="${escapeAttribute(tip)}">${escapeHtml(project.name)}</strong>
          <span class="project-count${agents.working ? " working" : ""}" title="${escapeAttribute(agents.tip)}">${agents.working}/${agents.total}</span>
          ${roadmap ? `<button class="icon-button project-roadmap" type="button" data-project-action="roadmap" aria-label="Roadmap"
            title="${escapeAttribute(pending ? `Roadmap: ${pending} decision${pending === 1 ? "" : "s"} wait for you` : "Roadmap")}">▤${pending ? `<span class="project-pending">${pending}</span>` : ""}</button>` : ""}
          <button class="icon-button" type="button" data-project-action="open-all" ${live || roadmap ? "" : "disabled"} aria-label="Open all" title="Open every live member as split views, with the roadmap pinned in the Browser (Scratch)">⊞</button>
          <button class="icon-button" type="button" data-project-action="add" aria-label="Add pane" title="Add the focused view's pane">+</button>
          <button class="icon-button project-delete" type="button" data-project-action="delete" aria-label="Delete ${escapeAttribute(project.name)}" title="Delete project (sessions keep running)">×</button>
        </div>
        <div class="project-members">${project.members.map(projectMemberRow).join("")}</div>
      </section>
    `;
  }).join("");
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

async function projectAction(action, projectId, memberElement) {
  const project = projectsList.find((item) => item.id === projectId);
  if (!project) {
    return;
  }
  const member = memberElement && project.members.find((item) =>
    item.host === memberElement.dataset.host && item.pane === memberElement.dataset.pane);
  if (action === "open" && member) {
    await openDockPane(member.dock);
  } else if (action === "roadmap" && project.roadmap?.targetId) {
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
    if (role === null) {
      return;
    }
    await postProjects("/api/projects/members", { id: project.id, targetId: actor.targetId, windowId: actor.windowId, role });
  } else if (action === "remove" && member) {
    await postProjects("/api/projects/members/remove", { id: project.id, host: member.host, pane: member.pane });
  } else if (action === "delete") {
    if (window.confirm(`Delete project ${project.name}? Only the dock's record goes; the sessions keep running.`)) {
      await postProjects("/api/projects/delete", { id: project.id });
    }
  }
}

function scheduleProjectsPoll() {
  setTimeout(async () => {
    if (state.authenticated && document.visibilityState === "visible") {
      await loadProjects();
    }
    scheduleProjectsPoll();
  }, projectsViewShown() ? PROJECTS_POLL_MS : PROJECTS_IDLE_POLL_MS);
}

function bindProjectsEvents() {
  elements.showProjectsViewBtn.addEventListener("click", () => {
    setSidebarView("projects");
    if (projectsViewShown()) {
      loadProjects();
    }
  });
  elements.reloadProjectsBtn.addEventListener("click", () => loadProjects());
  elements.newProjectBtn.addEventListener("click", () => {
    const name = window.prompt("Project name:", "");
    if (name && name.trim()) {
      postProjects("/api/projects", { name }).catch((error) => setStatus(error.message, "danger"));
    }
  });
  elements.projectsList.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-project-action]");
    if (!button) {
      return;
    }
    const projectId = button.closest("[data-project-id]")?.dataset.projectId;
    projectAction(button.dataset.projectAction, projectId, button.closest(".project-member"))
      .catch((error) => setStatus(error.message, "danger"));
  });
  elements.sessionTree.addEventListener("click", (event) => {
    const control = event.target.closest?.("[data-project-pick]");
    if (control) {
      event.stopPropagation();
      openProjectPicker(control);
    }
  });
  elements.sessionTree.addEventListener("keydown", (event) => {
    const control = event.target.closest?.("[data-project-pick]");
    if (control && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      openProjectPicker(control);
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (!event.target.closest?.(".project-pick-menu, [data-project-pick]")) {
      closeProjectPicker();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeProjectPicker();
    }
  });
  scheduleProjectsPoll();
}
