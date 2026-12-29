const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { normalizeBackend, normalizeLocalUser, normalizeTransport } = require("./helper_runner");

const os = require("os");

// What a new dock starts with: the tmux of the account it runs as.
const DEFAULT_TARGET = {
  id: "local",
  name: os.userInfo().username,
  transport: "local",
  backend: "tmux"
};
const KITTY_SOCKET_PATTERN = "/tmp/kitty.sock-*";

function createId() {
  return `target-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeTarget(input, fallbackId) {
  const transport = normalizeTransport(input.transport || (input.sshTarget ? "ssh" : "local"));
  const backend = normalizeBackend(input.backend);
  const target = {
    id: String(input.id || fallbackId || createId()).trim(),
    name: String(input.name || "").trim(),
    transport,
    backend,
    // Local targets only: the account whose terminals these are, "" for the dock's own.
    user: transport === "local" ? normalizeLocalUser(input.user) : "",
    sshTarget: String(input.sshTarget || "").trim(),
    kittyBinary: String(input.kittyBinary || "kitty").trim(),
    tmuxBinary: String(input.tmuxBinary || "tmux").trim(),
    // An empty tmux pattern means the helper derives $TMUX_TMPDIR/tmux-UID/* on the target.
    socketPattern: String(input.socketPattern || (backend === "tmux" ? "" : KITTY_SOCKET_PATTERN)).trim(),
    defaultSocket: String(input.defaultSocket || "").trim(),
    notes: String(input.notes || "").trim(),
    createdAt: input.createdAt || undefined,
    updatedAt: input.updatedAt || undefined
  };

  if (!target.name) {
    throw new Error("Target name is required.");
  }

  if (target.transport === "ssh" && !target.sshTarget) {
    throw new Error("SSH target is required.");
  }

  return target;
}

// What the dock shows, in data/targets.json: the accounts of its machine that let it in
// (transport "local"), and hosts reached over ssh. The file always holds at
// least one local target of the dock's own user so a fresh deck can drive the machine it runs on.
function createTargetStore(filePath) {
  async function ensure() {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });

    try {
      await fsp.access(filePath, fs.constants.F_OK);
    } catch (error) {
      const seeded = {
        lastSelectedTargetId: DEFAULT_TARGET.id,
        targets: [{ ...DEFAULT_TARGET, createdAt: nowIso(), updatedAt: nowIso() }]
      };
      await fsp.writeFile(filePath, JSON.stringify(seeded, null, 2));
      return;
    }

    const store = JSON.parse(await fsp.readFile(filePath, "utf8"));
    const targets = (store.targets || []).map((target) => normalizeTarget(target, target.id));

    if (!targets.some((target) => target.transport === "local" && !target.user)) {
      const localTarget = { ...DEFAULT_TARGET, createdAt: nowIso(), updatedAt: nowIso() };
      targets.unshift(localTarget);
      store.targets = targets;
      store.lastSelectedTargetId = localTarget.id;
      await fsp.writeFile(filePath, JSON.stringify(store, null, 2));
    }
  }

  async function read() {
    await ensure();
    const store = JSON.parse(await fsp.readFile(filePath, "utf8"));
    return {
      ...store,
      targets: (store.targets || []).map((target) => normalizeTarget(target, target.id))
    };
  }

  async function write(store) {
    await fsp.writeFile(filePath, JSON.stringify(store, null, 2));
  }

  async function upsert(input, fallbackId) {
    const store = await read();
    const normalized = normalizeTarget(input, fallbackId);
    const existingIndex = store.targets.findIndex((item) => item.id === normalized.id);

    if (existingIndex >= 0) {
      store.targets[existingIndex] = { ...store.targets[existingIndex], ...normalized, updatedAt: nowIso() };
    } else {
      store.targets.push({ ...normalized, createdAt: nowIso(), updatedAt: nowIso() });
    }

    await write(store);
    return normalized;
  }

  async function select(targetId) {
    const store = await read();
    if (!store.targets.some((target) => target.id === targetId)) {
      throw new Error("Target not found.");
    }
    store.lastSelectedTargetId = targetId;
    await write(store);
  }

  // The account registered itself; the dock's selection stays where it is.
  async function addUser(user) {
    const store = await read();
    const existing = store.targets.find((target) => target.transport === "local" && target.backend === "tmux" && target.user === user);
    if (existing) {
      return existing;
    }
    const target = normalizeTarget({ name: user, transport: "local", backend: "tmux", user, createdAt: nowIso(), updatedAt: nowIso() });
    await write({ ...store, targets: [...store.targets, target] });
    return target;
  }

  // Returns the removed targets.
  async function remove(matches) {
    const store = await read();
    const removed = store.targets.filter(matches);
    const targets = store.targets.filter((target) => !removed.includes(target));
    if (!targets.some((target) => target.transport === "local" && !target.user)) {
      throw new Error("The dock always shows the account it runs as.");
    }
    if (removed.length) {
      const selected = targets.some((target) => target.id === store.lastSelectedTargetId) ? store.lastSelectedTargetId : targets[0].id;
      await write({ ...store, targets, lastSelectedTargetId: selected });
    }
    return removed;
  }

  // A request names a saved target by id, or carries a whole target (the
  // Connect form's Test button before the target is saved).
  async function resolve(bodyOrQuery) {
    const targetId = bodyOrQuery.targetId || bodyOrQuery.id;

    if (targetId) {
      const store = await read();
      const matched = store.targets.find((target) => target.id === targetId);
      if (!matched) {
        throw new Error(`Target "${targetId}" was not found.`);
      }
      return matched;
    }

    if (bodyOrQuery.target) {
      return normalizeTarget(bodyOrQuery.target);
    }

    throw new Error("A targetId or target payload is required.");
  }

  return { ensure, read, write, upsert, select, addUser, remove, resolve };
}

// The host as td names it: "local", "USER@local" for another account here, or the ssh alias.
function hostAlias(target) {
  if (target.transport === "ssh") {
    return target.sshTarget;
  }
  return target.user ? `${target.user}@local` : "local";
}

// The connection part of a target for a td host alias.
function hostTarget(host) {
  const [, user] = host.match(/^(.+)@local$/) || [];
  return host === "local" || user ? { transport: "local", user } : { transport: "ssh", sshTarget: host };
}

// Maps a td host alias to the dock's tmux target, so the dock can open the pane.
function dockTarget(targets, host) {
  return targets.find((target) => target.backend === "tmux" && hostAlias(target) === host) || null;
}

module.exports = { DEFAULT_TARGET, createTargetStore, dockTarget, hostAlias, hostTarget, normalizeTarget, nowIso };
