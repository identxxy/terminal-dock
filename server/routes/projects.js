const { parseRequestBody, sendJson } = require("../http_utils");
const { dockTarget } = require("../targets");
const { withLivePanes } = require("../projects");

// Projects in the Sessions list: the recorded projects joined with every host's live panes
// (ctx.listPanes, `td ls --json`). Agents and the project-member skill write
// the record with scripts/project-admin.js.
function hostAlias(target) {
  return target.transport === "local" ? "local" : target.sshTarget;
}

// "HOST:URL" -> the URL, the dock target that opens it and the pending decisions.
async function roadmapView(ctx, targets, roadmap) {
  const colon = (roadmap || "").indexOf(":");
  if (colon < 0) {
    return null;
  }
  const url = roadmap.slice(colon + 1);
  const target = dockTarget(targets, roadmap.slice(0, colon));
  return { url, targetId: target ? target.id : "", pending: target ? await ctx.roadmapPending(target, url) : null };
}

module.exports = () => [
  {
    method: "GET",
    path: "/api/projects",
    auth: "session",
    handler: async (ctx, request, response) => {
      const [projects, hosts, targets] = await Promise.all([
        ctx.projectStore.list(),
        ctx.listPanes(),
        ctx.targetStore.read().then((store) => store.targets)
      ]);
      // Each agent's state by dock pane, for the cards of sessions in no project.
      const agents = (hosts || []).flatMap((host) => {
        const target = dockTarget(targets, host.host);
        return target ? (host.sessions || []).flatMap((session) => session.panes || []).map((pane) => ({
          targetId: target.id, windowId: Number(pane.id.slice(1)), status: pane.agent?.status || ""
        })) : [];
      });
      sendJson(response, 200, {
        agents,
        projects: await Promise.all(withLivePanes(projects, hosts).map(async (project) => ({
          ...project,
          roadmap: await roadmapView(ctx, targets, project.roadmap),
          members: project.members.map((member) => {
            const target = dockTarget(targets, member.host);
            return { ...member, dock: target ? { targetId: target.id, windowId: Number(member.pane.slice(1)) } : null };
          })
        })))
      });
    }
  },
  {
    method: "POST",
    path: "/api/projects",
    auth: "session",
    handler: async (ctx, request, response) => {
      const body = await parseRequestBody(request);
      sendJson(response, 200, { project: await ctx.projectStore.set({ name: body.name, about: body.about, roadmap: body.roadmap }) });
    }
  },
  {
    method: "POST",
    path: "/api/projects/delete",
    auth: "session",
    handler: async (ctx, request, response) => {
      await ctx.projectStore.remove(String((await parseRequestBody(request)).id || ""));
      sendJson(response, 200, { ok: true });
    }
  },
  {
    // Adds a dock pane: the target's td alias, the pane id and its session.
    method: "POST",
    path: "/api/projects/members",
    auth: "session",
    handler: async (ctx, request, response) => {
      const body = await parseRequestBody(request);
      const target = (await ctx.targetStore.read()).targets.find((item) => item.id === body.targetId);
      if (!target || target.backend !== "tmux" || !hostAlias(target)) {
        throw new Error("Only tmux panes can be project members.");
      }
      const host = hostAlias(target);
      const pane = `%${Number(body.windowId)}`;
      const session = (await ctx.listPanes(true))
        .find((item) => item.host === host)?.sessions
        ?.find((item) => item.panes.some((candidate) => candidate.id === pane));
      if (!session) {
        throw new Error(`Pane ${host}:${pane} not found.`);
      }
      const project = await ctx.projectStore.addMember(String(body.id || ""), { host, pane, session: session.name, role: body.role });
      sendJson(response, 200, { project });
    }
  },
  {
    method: "POST",
    path: "/api/projects/members/remove",
    auth: "session",
    handler: async (ctx, request, response) => {
      const body = await parseRequestBody(request);
      sendJson(response, 200, { project: await ctx.projectStore.removeMember(String(body.id || ""), String(body.host || ""), String(body.pane || "")) });
    }
  }
];
