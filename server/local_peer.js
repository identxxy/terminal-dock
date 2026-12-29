// Which account on this machine opened a connection to the dock. Logins without a
// device token rely on where a request comes from, and on a machine with several users
// every one of them can connect to a loopback port or set a header, so the account
// behind the socket decides.
const { execFile } = require("child_process");
const fsp = require("fs").promises;

const plainAddress = (address) => String(address || "").replace(/^::ffff:/, "");

function run(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : stdout));
  });
}

// The pid that owns the socket local -> remote in `netstat -anv -p tcp` (macOS).
// The process column can contain spaces.
function pidFromNetstat(text, local, remote) {
  for (const line of text.split("\n")) {
    const match = line.match(/^tcp\S*\s+\d+\s+\d+\s+(\S+)\s+(\S+)\s+\S+\s+(?:\d+\s+){4}(.*?):(\d+)\s/);
    if (match && match[1] === local && match[2] === remote) {
      return Number(match[4]);
    }
  }
  return 0;
}

// The uid that owns the socket local -> remote in /proc/net/tcp or tcp6 (Linux).
function uidFromProcNet(text, local, remote) {
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] === local && fields[2] === remote) {
      return Number(fields[7]);
    }
  }
  return null;
}

// /proc/net writes addresses as little-endian 32-bit words in hex.
function procAddress(address, port) {
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  if (address === "::1") {
    return `00000000000000000000000001000000${suffix}`;
  }
  return address.split(".").reverse().map((part) => Number(part).toString(16).toUpperCase().padStart(2, "0")).join("") + suffix;
}

async function lookUp({ remoteAddress, remotePort, localAddress, localPort }) {
  const from = plainAddress(remoteAddress);
  const to = plainAddress(localAddress);
  if (process.platform === "darwin") {
    const pid = pidFromNetstat(await run("/usr/sbin/netstat", ["-anv", "-p", "tcp"]), `${from}.${remotePort}`, `${to}.${localPort}`);
    const uid = pid ? (await run("/bin/ps", ["-o", "uid=", "-p", String(pid)])).trim() : "";
    return uid ? Number(uid) : null;
  }
  if (process.platform === "linux") {
    const text = await fsp.readFile(from.includes(":") ? "/proc/net/tcp6" : "/proc/net/tcp", "utf8").catch(() => "");
    const uid = uidFromProcNet(text, procAddress(from, remotePort), procAddress(to, localPort));
    // An IPv4 client may use a dual-stack socket, listed in tcp6 as ::ffff:a.b.c.d.
    if (uid === null && !from.includes(":")) {
      const mapped = (address, port) => `0000000000000000FFFF0000${procAddress(address, port)}`;
      return uidFromProcNet(await fsp.readFile("/proc/net/tcp6", "utf8").catch(() => ""), mapped(from, remotePort), mapped(to, localPort));
    }
    return uid;
  }
  return null;
}

async function userName(uid) {
  return process.platform === "linux"
    ? (await run("getent", ["passwd", String(uid)])).split(":")[0]
    : (await run("/usr/bin/id", ["-un", String(uid)])).trim();
}

const cache = new WeakMap();

// Null when unknown, which callers must treat as another user.
function peerUid(socket) {
  if (!cache.has(socket)) {
    cache.set(socket, lookUp(socket).catch(() => null));
  }
  return cache.get(socket);
}

module.exports = { peerUid, pidFromNetstat, procAddress, uidFromProcNet, userName };
