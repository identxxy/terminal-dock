#!/usr/bin/env node

const { spawnSync } = require("child_process");
const path = require("path");
const { createProjectStore, withLivePanes } = require("../server/projects");

const ROOT_DIR = path.join(__dirname, "..");
const DATA_DIR = process.env.KRD_DATA_DIR || path.join(ROOT_DIR, "data");
const TD = path.join(__dirname, "td");
const store = createProjectStore(path.join(DATA_DIR, "projects.json"));

function usage() {
  console.log(`Usage:
  node scripts/project-admin.js ls
  node scripts/project-admin.js show NAME [--json]
  node scripts/project-admin.js set NAME [--about TEXT] [--roots HOST:/path,HOST:/path] [--roadmap HOST:URL]
  node scripts/project-admin.js add NAME HOST:TARGET [--role TEXT]
  node scripts/project-admin.js remove NAME HOST:%N
  node scripts/project-admin.js delete NAME

Records which agent sessions belong to a project and what each one does, for
the dock's Sessions list and for the agents to find each other. HOST:TARGET is
a td target (td ls): a pane id (%12), SESSION[:WINDOW[.PANE]] or /TITLE; HOST
is local, or USER@local for a user registered with this dock: a project lists the
sessions of the dock's own machine, and those of another one are recorded there. In
--roots any host may appear. The roadmap is the
manager's status page (html-report roadmap), e.g.
local:file:///Users/vox/reports/NAME-roadmap/index.html; the dock links it and
shows how many decisions it lists as pending.

Data: ${DATA_DIR}`);
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith("--")) {
      const name = args[index].slice(2);
      if (name === "json") {
        flags.json = true;
      } else {
        flags[name] = args[index + 1];
        index += 1;
      }
    } else {
      positional.push(args[index]);
    }
  }
  return { flags, positional };
}

function td(args) {
  const result = spawnSync("python3", [TD, ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `td ${args[0]} failed`).trim());
  }
  return JSON.parse(result.stdout);
}

function memberLine(member) {
  const where = `${member.host}:${member.pane}`;
  const what = member.state === "live"
    ? `${member.command || "?"}${member.agent ? ` ${member.agent}` : ""}${member.title ? ` · ${member.title}` : ""}`
    : member.state;
  return `- ${where} (session ${member.session || "?"}, ${what})${member.role ? `: ${member.role}` : ""}`;
}

async function show(name, flags) {
  const project = await store.get(name);
  if (!project) {
    throw new Error(`No project ${name}.`);
  }
  const hosts = [...new Set(project.members.map((member) => member.host))];
  const live = withLivePanes([project], hosts.flatMap((host) => {
    try {
      return td(["ls", host, "--json"]);
    } catch (error) {
      return [{ host, error: error.message, sessions: [] }];
    }
  }))[0];
  if (flags.json) {
    console.log(JSON.stringify(live, null, 2));
    return;
  }
  console.log(`Project ${live.name}${live.about ? `: ${live.about}` : ""}`);
  if (live.roots.length) {
    console.log(`Roots: ${live.roots.join(", ")}`);
  }
  if (live.roadmap) {
    console.log(`Roadmap: ${live.roadmap}`);
  }
  console.log(live.members.length ? `Members:\n${live.members.map(memberLine).join("\n")}` : "No members yet.");
}

async function add(name, target, flags) {
  if (!target || !target.includes(":")) {
    throw new Error("add needs HOST:TARGET, e.g. local:%12 or local:train.");
  }
  const host = target.slice(0, target.indexOf(":"));
  const screen = td(["cat", target, "--json"]);
  const session = td(["ls", host, "--json"])[0].sessions.find((item) => item.panes.some((pane) => pane.id === screen.pane));
  if (!session) {
    throw new Error(`Pane ${screen.pane} not found on ${host}.`);
  }
  const project = await store.addMember(name, { host, pane: screen.pane, session: session.name, role: flags.role });
  console.log(`${host}:${screen.pane} (session ${session.name}) is a member of ${project.name}.`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const { flags, positional } = parseFlags(args);
  const name = positional[0] || "";
  if (command === "ls") {
    const projects = await store.list();
    console.log(projects.length
      ? projects.map((item) => `${item.name}\t${item.members.length} member${item.members.length === 1 ? "" : "s"}\t${item.about}`).join("\n")
      : "No projects.");
  } else if (command === "show" && name) {
    await show(name, flags);
  } else if (command === "set" && name) {
    const project = await store.set({
      name,
      about: flags.about,
      roadmap: flags.roadmap,
      roots: flags.roots === undefined ? undefined : flags.roots.split(",").map((item) => item.trim()).filter(Boolean)
    });
    console.log(`Saved project ${project.name}.`);
  } else if (command === "add" && name) {
    await add(name, positional[1], flags);
  } else if (command === "remove" && name && positional[1]?.includes(":")) {
    const target = positional[1];
    await store.removeMember(name, target.slice(0, target.indexOf(":")), target.slice(target.indexOf(":") + 1));
    console.log(`Removed ${target} from ${name}.`);
  } else if (command === "delete" && name) {
    await store.remove(name);
    console.log(`Deleted project ${name}.`);
  } else {
    usage();
    process.exitCode = command ? 1 : 0;
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
