// Projects: which agent sessions belong together and what each one does.
// Only the organisation is recorded here, for display and for agents to look
// up their teammates; a project's own log and messages live in the project.
const { execFile } = require("child_process");
const fsp = require("fs/promises");
const vm = require("vm");

const MAX_PROJECTS = 50;
const MAX_MEMBERS = 16;
const MAX_TEXT = 300;

function cleanText(value, label, max = MAX_TEXT) {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  if (text.length > max) {
    throw new Error(`${label} must be at most ${max} characters.`);
  }
  return text;
}

function projectId(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `project-${Date.now().toString(36)}`;
}

// A root is "HOST:PATH", the project folder as td sees it on that host.
function cleanRoot(root) {
  const text = String(root || "").trim();
  if (!/^[A-Za-z0-9._@-]+:\/./.test(text) && !/^[A-Za-z0-9._@-]+:~\//.test(text)) {
    throw new Error(`Root ${text || "(empty)"} must look like HOST:/path.`);
  }
  return text;
}

// The roadmap is "HOST:URL", the project's status page and the host that serves it.
function cleanRoadmap(value) {
  const text = String(value || "").trim();
  if (text && !/^[A-Za-z0-9._@-]+:(file|https?):\/\/\S+$/.test(text)) {
    throw new Error(`Roadmap ${text} must look like HOST:file:///path/index.html.`);
  }
  return text;
}

function cleanMember(input) {
  const host = cleanText(input?.host, "Host", 64);
  const pane = String(input?.pane || "").trim();
  if (!host || !/^%\d+$/.test(pane)) {
    throw new Error("A member needs a host and a pane id like %12.");
  }
  // Every machine runs its own dock with its own projects.
  if (host !== "local" && !host.endsWith("@local")) {
    throw new Error(`${host} is another machine; its sessions belong in the projects of its own dock.`);
  }
  return {
    host,
    pane,
    session: cleanText(input?.session, "Session", 120),
    role: cleanText(input?.role, "Role"),
    addedAt: input?.addedAt || new Date().toISOString()
  };
}

function sameMember(a, b) {
  return a.host === b.host && a.pane === b.pane;
}

function createProjectStore(filePath) {
  async function read() {
    try {
      const parsed = JSON.parse(await fsp.readFile(filePath, "utf8"));
      return { projects: Array.isArray(parsed?.projects) ? parsed.projects : [] };
    } catch (error) {
      if (error.code === "ENOENT") {
        return { projects: [] };
      }
      throw error;
    }
  }

  async function write(store) {
    const tempPath = `${filePath}.${process.pid}.tmp`;
    await fsp.writeFile(tempPath, JSON.stringify(store, null, 2));
    await fsp.rename(tempPath, filePath);
  }

  let queue = Promise.resolve();
  function serialized(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  // Runs change(project, store) on the project named or with that id and saves it.
  function update(nameOrId, change) {
    return serialized(async () => {
      const store = await read();
      const project = store.projects.find((item) => item.id === nameOrId || item.name === nameOrId);
      if (!project) {
        throw Object.assign(new Error(`No project ${nameOrId}.`), { statusCode: 404 });
      }
      const result = change(project, store);
      project.updatedAt = new Date().toISOString();
      await write(store);
      return result === undefined ? project : result;
    });
  }

  return {
    async list() {
      return (await read()).projects;
    },
    async get(nameOrId) {
      return (await read()).projects.find((item) => item.id === nameOrId || item.name === nameOrId) || null;
    },
    // Creates the project, or updates the fields given for an existing one.
    set(input) {
      return serialized(async () => {
        const name = cleanText(input?.name, "Name", 60);
        if (!name) {
          throw new Error("Project name is required.");
        }
        const store = await read();
        const now = new Date().toISOString();
        let project = store.projects.find((item) => item.name === name || item.id === projectId(name));
        if (!project) {
          if (store.projects.length >= MAX_PROJECTS) {
            throw new Error(`At most ${MAX_PROJECTS} projects.`);
          }
          project = { id: projectId(name), name, about: "", roots: [], members: [], createdAt: now };
          store.projects.push(project);
        }
        if (input.about !== undefined) {
          project.about = cleanText(input.about, "About", 600);
        }
        if (input.roadmap !== undefined) {
          project.roadmap = cleanRoadmap(input.roadmap);
        }
        if (input.roots !== undefined) {
          project.roots = [...new Set(input.roots.map(cleanRoot))];
        }
        project.updatedAt = now;
        await write(store);
        return project;
      });
    },
    // Adds a member, or updates its role and session when the pane is already one.
    addMember(nameOrId, input) {
      const member = cleanMember(input);
      return update(nameOrId, (project) => {
        const existing = project.members.find((item) => sameMember(item, member));
        if (existing) {
          existing.role = member.role || existing.role;
          existing.session = member.session || existing.session;
          return;
        }
        if (project.members.length >= MAX_MEMBERS) {
          throw new Error(`At most ${MAX_MEMBERS} members per project.`);
        }
        project.members.push(member);
      });
    },
    removeMember(nameOrId, host, pane) {
      return update(nameOrId, (project) => {
        const next = project.members.filter((item) => !sameMember(item, { host, pane }));
        if (next.length === project.members.length) {
          throw new Error(`${host}:${pane} is not a member of ${project.name}.`);
        }
        project.members = next;
      });
    },
    remove(nameOrId) {
      return serialized(async () => {
        const store = await read();
        const next = store.projects.filter((item) => item.id !== nameOrId && item.name !== nameOrId);
        if (next.length === store.projects.length) {
          throw Object.assign(new Error(`No project ${nameOrId}.`), { statusCode: 404 });
        }
        await write({ projects: next });
      });
    }
  };
}

// Joins the record with `td ls --json`: each member gets the live pane (title,
// command, cwd) when its pane id still belongs to the same session, else stale.
function withLivePanes(projects, hosts) {
  const panes = new Map();
  for (const host of hosts || []) {
    for (const session of host.sessions || []) {
      for (const pane of session.panes || []) {
        panes.set(`${host.host}:${pane.id}`, { ...pane, session: session.name, attached: session.attached });
      }
    }
  }
  const reachable = new Set((hosts || []).filter((host) => !host.error).map((host) => host.host));
  return projects.map((project) => ({
    ...project,
    members: project.members.map((member) => {
      const pane = panes.get(`${member.host}:${member.pane}`);
      const live = pane && (!member.session || pane.session === member.session);
      return {
        ...member,
        state: live ? "live" : reachable.has(member.host) ? "stale" : "unreachable",
        title: live ? pane.title : "",
        agent: live ? pane.agent?.status || "" : "",
        command: live ? pane.command : "",
        cwd: live ? pane.cwd : ""
      };
    })
  }));
}

// `td ls --json` over every host takes a few seconds; callers within ttlMs share one run.
function createPaneLister(tdPath, ttlMs = 5000) {
  let last = null;
  return function listPanes(fresh = false) {
    if (!last || fresh || Date.now() - last.at > ttlMs) {
      const run = new Promise((resolve) => {
        execFile("python3", [tdPath, "ls", "--json"], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
          try {
            resolve(JSON.parse(stdout));
          } catch (parseError) {
            resolve([]);
          }
        });
      });
      last = { at: Date.now(), run };
    }
    return last.run;
  };
}

// Counts the decisions waiting for the user: `pending` in the roadmap's data.js
// (the html-report roadmap template, `window.RM = {...}`), fetched through the
// target that serves it. The file is the user's own, written by their manager
// session; vm only gives it an empty window and a time limit. Null when unknown.
function createRoadmapReader(runHelper, ttlMs = 30000) {
  const cache = new Map();
  async function read(target, url) {
    const data = await runHelper(target, "fetch_url", { url: new URL("data.js", url).href }, 15000);
    const sandbox = { window: {} };
    vm.runInNewContext(String(data.body || ""), sandbox, { timeout: 50 });
    const pending = sandbox.window.RM?.pending;
    return Array.isArray(pending) ? pending.length : null;
  }
  return function pendingCount(target, url) {
    const key = `${target.id} ${url}`;
    const hit = cache.get(key);
    if (!hit || Date.now() - hit.at > ttlMs) {
      cache.set(key, { at: Date.now(), run: read(target, url).catch(() => null) });
    }
    return cache.get(key).run;
  };
}

module.exports = { createPaneLister, createProjectStore, createRoadmapReader, withLivePanes, projectId };
