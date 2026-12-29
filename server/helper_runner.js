const { spawn } = require("child_process");
const os = require("os");
const path = require("path");

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function normalizeTransport(value) {
  const transport = String(value || "local").trim().toLowerCase();

  if (transport === "local" || transport === "ssh") {
    return transport;
  }

  throw new Error(`Unsupported target transport: ${value}`);
}

function normalizeBackend(value) {
  const backend = String(value || "kitty").trim().toLowerCase();

  // "mock" is the contract reference backend in remote_helper.py: no terminal, canned answers.
  if (backend === "kitty" || backend === "tmux" || backend === "mock") {
    return backend;
  }

  throw new Error(`Unsupported target backend: ${value}`);
}

// Another account on this machine is reached over ssh to loopback, which keeps the
// accounts' permissions apart without sudo. The key is the dock's own: an account lets
// the dock in by registering (server/routes/users.js), which authorizes that key, not
// the dock user's personal one. The connection is shared: a busy pane is captured
// several times a second.
const DOCK_KEY_FILE = path.join(os.homedir(), ".ssh", "terminal-dock");
const LOCAL_USER_SSH_OPTIONS = [
  "-o", `IdentityFile=${DOCK_KEY_FILE}`,
  "-o", "IdentitiesOnly=yes",
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=6",
  "-o", "StrictHostKeyChecking=accept-new",
  "-o", "ControlMaster=auto",
  "-o", "ControlPath=~/.ssh/td-%C",
  "-o", "ControlPersist=60"
];

// The account a local target runs as, "" for the dock's own.
function normalizeLocalUser(value) {
  const user = String(value || "").trim();
  if (user && !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(user)) {
    throw new Error(`Invalid user name: ${user}`);
  }
  return user === os.userInfo().username ? "" : user;
}

// ssh arguments up to and including the destination, or null when the target's
// commands run directly, as the dock's own user.
function sshArguments(target) {
  if (normalizeTransport(target.transport) === "ssh") {
    if (!target.sshTarget) {
      throw new Error("SSH target is required for SSH transport.");
    }
    return [target.sshTarget];
  }
  const user = normalizeLocalUser(target.user);
  return user ? [...LOCAL_USER_SSH_OPTIONS, `${user}@127.0.0.1`] : null;
}

function createCommandPayload(target, payload) {
  return {
    ...payload,
    backend: normalizeBackend(target.backend),
    kittyBinary: target.kittyBinary,
    tmuxBinary: target.tmuxBinary,
    socketPattern: target.socketPattern,
    defaultSocket: target.defaultSocket
  };
}

function createHelperInvocation(target, action, payload, helperSource) {
  const ssh = sshArguments(target);
  const commandPayload = createCommandPayload(target, payload);
  const encodedPayload = Buffer.from(JSON.stringify(commandPayload), "utf8").toString("base64");

  if (!ssh) {
    // A new session may start the tmux server, which stays in its launcher's cgroup:
    // under a systemd service, restarting the dock would end it and every session.
    const ownScope = process.env.SYSTEMD_EXEC_PID === String(process.pid) && process.env.XDG_RUNTIME_DIR
      && commandPayload.backend === "tmux" && action === "create_panel" && payload.kind === "window";
    return {
      command: ownScope ? "systemd-run" : "python3",
      args: [...(ownScope ? ["--user", "--scope", "--quiet", "--", "python3"] : []), "-", action, encodedPayload],
      stdin: helperSource,
      label: "local helper"
    };
  }

  return {
    command: "ssh",
    args: [...ssh, `python3 - ${shellQuote(action)} ${shellQuote(encodedPayload)}`],
    stdin: helperSource,
    label: `ssh ${ssh.at(-1)}`
  };
}

function runInvocation(invocation, options = {}) {
  const timeoutMs = options.timeoutMs || 20000;
  const spawnImpl = options.spawnImpl || spawn;

  // The dock's own settings must not reach the shells of a tmux server the helper starts.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !name.startsWith("KRD_") && !["HOST", "BIND_HOST", "PORT", "NODE_ENV"].includes(name)));

  return new Promise((resolve, reject) => {
    const child = spawnImpl(invocation.command, invocation.args, {
      cwd: options.cwd,
      env,
      windowsHide: true
    });

    // Collected as bytes and decoded once: a multibyte character split across
    // two chunks would otherwise decode as U+FFFD, corrupting CJK and box
    // drawing in large captures.
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`${invocation.label} timed out after ${timeoutMs}ms.`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(Buffer.from(chunk));
    });

    child.stderr.on("data", (chunk) => {
      stderrChunks.push(Buffer.from(chunk));
    });

    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");

      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `${invocation.label} exited with code ${code}.`));
        return;
      }

      resolve({ stdout, stderr });
    });

    child.stdin.end(invocation.stdin);
  });
}

async function runHelperAction(target, action, payload, options = {}) {
  const invocation = createHelperInvocation(target, action, payload, options.helperSource || "");
  const { stdout } = await runInvocation(invocation, options);

  let parsed;

  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Unexpected helper response: ${stdout.trim() || "<empty>"}`);
  }

  if (!parsed.ok) {
    throw new Error(parsed.error || "Helper action failed.");
  }

  return parsed.data;
}

// Ends the shared connection to an account that is no longer in the dock, and with it
// every watcher that still uses it.
function closeSharedConnection(target) {
  const ssh = normalizeTransport(target.transport) === "local" ? sshArguments(target) : null;
  if (ssh) {
    spawn("ssh", ["-O", "exit", ...ssh], { stdio: "ignore" }).on("error", () => {});
  }
}

module.exports = {
  DOCK_KEY_FILE,
  closeSharedConnection,
  createHelperInvocation,
  normalizeBackend,
  normalizeLocalUser,
  normalizeTransport,
  runHelperAction,
  runInvocation,
  sshArguments
};
