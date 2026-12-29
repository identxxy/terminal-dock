// How another account of this machine lets the dock use its tmux. The account does it
// itself, by running `td register` (or the one line Connect shows, which installs td
// first): the kernel tells which account is asking, so nobody can register another one.
// td authorizes the dock's ssh key for loopback, then asks here to be listed.
const { execFile } = require("child_process");
const fsp = require("fs").promises;
const os = require("os");
const path = require("path");
const { closeSharedConnection } = require("../helper_runner");
const { sendJson, sendText } = require("../http_utils");
const { normalizeTarget } = require("../targets");

const SCRIPTS = ["td", "td-hook"];

async function dockPublicKey(ctx) {
  const file = ctx.config.dockKeyFile;
  try {
    return (await fsp.readFile(`${file}.pub`, "utf8")).trim();
  } catch (error) {
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const comment = `terminal-dock:${os.userInfo().username}@${(await ctx.host.describe()).name.replace(/\s+/g, "-")}`;
    await new Promise((resolve, reject) => {
      execFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", file], (failure, stdout, stderr) =>
        failure ? reject(new Error(stderr.trim() || failure.message)) : resolve());
    });
    return (await fsp.readFile(`${file}.pub`, "utf8")).trim();
  }
}

// The account behind the request, never the dock's own, which needs no registration.
async function registrant(ctx, request) {
  const user = await ctx.localCommandUser(request);
  const refuse = (message, statusCode) => {
    throw Object.assign(new Error(message), { statusCode });
  };
  if (!user) {
    refuse("Run td register in a terminal on the dock's machine.", 403);
  }
  if (user === os.userInfo().username) {
    refuse(`This dock runs as ${user}; its tmux is already there.`, 400);
  }
  return user;
}

// td and td-hook of this checkout go to ~/.local/bin; td then does the rest.
function installScript(dock) {
  return `#!/bin/sh
# Lets the Terminal Dock on this machine use your tmux. See: td register
set -e
bin="$HOME/.local/bin"
mkdir -p "$bin"
for name in ${SCRIPTS.join(" ")}; do
  curl -fsS "${dock}/api/register/$name" -o "$bin/$name.new"
  chmod 755 "$bin/$name.new"
  mv "$bin/$name.new" "$bin/$name"
done
exec "$bin/td" register --dock "${dock}" </dev/tty
`;
}

module.exports = (context) => [
  {
    method: "GET",
    path: "/api/register",
    auth: "none",
    handler: async (ctx, request, response) => {
      await registrant(ctx, request);
      sendText(response, 200, installScript(`http://127.0.0.1:${ctx.config.port}`));
    }
  },
  ...SCRIPTS.map((name) => ({
    method: "GET",
    path: `/api/register/${name}`,
    auth: "none",
    handler: async (ctx, request, response) => {
      await registrant(ctx, request);
      sendText(response, 200, await fsp.readFile(path.join(context.config.rootDir, "scripts", name), "utf8"));
    }
  })),
  {
    method: "GET",
    path: "/api/register/info",
    auth: "none",
    handler: async (ctx, request, response) => {
      const user = await registrant(ctx, request);
      const host = await ctx.host.describe();
      sendJson(response, 200, { user, host: host.name, dockUser: host.user, publicKey: await dockPublicKey(ctx) });
    }
  },
  {
    method: "POST",
    path: "/api/register",
    auth: "none",
    handler: async (ctx, request, response) => {
      const user = await registrant(ctx, request);
      // Listed only once the dock really gets in.
      const found = await ctx.runHelper(normalizeTarget({ name: user, transport: "local", backend: "tmux", user }), "test", {}, 25000);
      await ctx.targetStore.addUser(user);
      sendJson(response, 200, { user, sessionCount: found.sessionCount });
    }
  },
  {
    method: "POST",
    path: "/api/unregister",
    auth: "none",
    handler: async (ctx, request, response) => {
      const user = await registrant(ctx, request);
      const removed = await ctx.targetStore.remove((target) => target.transport === "local" && target.user === user);
      removed.forEach(closeSharedConnection);
      sendJson(response, 200, { user, removed: removed.length });
    }
  }
];
