import assert from "node:assert/strict";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApp } from "../server/app.js";
import { createDeviceToken } from "../server/auth.js";
import { validateResult } from "../server/backend_contract.js";
import { BROWSER_SANDBOX } from "../server/browser_resources.js";

// The API over real HTTP with the Python helper replaced by a stub: routing,
// auth gating, body validation and the screen delta protocol.
async function withApp(run, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "krd-api-"));
  const calls = [];
  let screenText = "line 1\nline 2\nline 3";
  const app = await createApp({
    dataDir: dir,
    tmpDir: path.join(dir, "tmp"),
    helperSource: "",
    listPanes: options.listPanes,
    trustedPort: options.trustedPort,
    localLogin: options.localLogin,
    peerUid: options.peerUid,
    userName: options.userName,
    dockKeyFile: path.join(dir, "dock-key"),
    hostsFile: path.join(dir, "td-hosts"),
    // The stub answers with contract-shaped results, checked on the way out so
    // these tests cannot pass on data the real helper would never send.
    runHelper: async (target, action, payload) => {
      calls.push({ target: target.id, action, payload });
      const base = { socket: payload.socket || "", windowId: payload.windowId ?? 0 };
      const replies = {
        get_screen: { ...base, text: screenText, format: "ansi", scrollOffset: 0 },
        scroll_window: { ...base, lines: payload.lines ?? 0, text: screenText, format: "ansi", scrollOffset: payload.lines > 0 ? 0 : 5 },
        send_text: { ...base, sentLength: String(payload.text || "").length },
        send_key: { ...base, key: payload.key, keys: payload.keys, repeat: payload.repeat },
        focus_window: base,
        toggle_zoom: { ...base, zoomed: true },
        fetch_url: { url: payload.url, finalUrl: payload.url, contentType: "text/javascript", bodyBase64: "", byteLength: 0, truncated: false, body: options.fetchBody ?? "" },
        host_stats: { host: "stub", memTotal: 8, memAvailable: 2, diskPath: "/home/stub", diskTotal: 100, diskFree: 7, checkedAt: "" },
        test: { host: "stub", user: "stub", socketPattern: "", sockets: [], selectedSocket: "", sessionCount: 0, windowCount: 0, checkedAt: "" }
      };
      const reply = replies[action] || { ok: true, action };
      if (replies[action]) {
        assert.deepEqual(validateResult(action, reply), [], `stub reply for ${action}`);
      }
      return reply;
    }
  });
  const address = await app.listen();
  const base = `http://127.0.0.1:${address.port}`;
  const { token } = await createDeviceToken(app.context.authManager, "test");
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token })
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const api = (route, init = {}) =>
    fetch(`${base}${route}`, {
      ...init,
      headers: { "Content-Type": "application/json", Cookie: cookie, ...(init.headers || {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body)
    });
  try {
    await run({ app, base, api, calls, dir, setScreen: (text) => { screenText = text; } });
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("public routes answer without a session; everything else needs the cookie", async () => {
  await withApp(async ({ base }) => {
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    assert.equal((await (await fetch(`${base}/api/auth/status`)).json()).authenticated, false);
    const denied = await fetch(`${base}/api/targets`);
    assert.equal(denied.status, 401);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    const shell = await fetch(`${base}/`);
    assert.equal(shell.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(shell.headers.get("content-security-policy"), "frame-ancestors 'none'");
  });
});

test("pane routes validate their body and forward one helper action", async () => {
  await withApp(async ({ api, calls }) => {
    const bad = await api("/api/send-text", { method: "POST", body: { targetId: "local", windowId: "x" } });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /windowId/);

    const sent = await api("/api/send-key", { method: "POST", body: { targetId: "local", windowId: 0, keys: ["ctrl+x", "ctrl+s"], repeat: 99 } });
    assert.equal(sent.status, 200);
    const call = calls.find((item) => item.action === "send_key");
    assert.deepEqual(call.payload, { socket: "", windowId: 0, key: "ctrl+x", keys: ["ctrl+x", "ctrl+s"], repeat: 5 });

    const zoom = await api("/api/toggle-zoom", { method: "POST", body: { targetId: "local", windowId: 0 } });
    assert.equal((await zoom.json()).zoomed, true);
    const dropped = await api("/api/targets", { method: "POST", body: { name: "kitty", backend: "kitty" } });
    assert.match((await dropped.json()).error, /Unsupported target backend: kitty/);
  });
});

test("screen polling returns unchanged, a line delta, or the full text", async () => {
  await withApp(async ({ api, setScreen }) => {
    const first = await (await api("/api/screen?targetId=local&windowId=0&extent=all")).json();
    assert.equal(first.text, "line 1\nline 2\nline 3");
    const same = await (await api(`/api/screen?targetId=local&windowId=0&extent=all&since=${first.hash}&delta=1`)).json();
    assert.deepEqual(same, { unchanged: true, hash: first.hash });

    setScreen("line 1\nline 2\nline 3\nline 4");
    const delta = await (await api(`/api/screen?targetId=local&windowId=0&extent=all&since=${first.hash}&delta=1`)).json();
    assert.equal(delta.delta, true);
    assert.equal(delta.base, first.hash);
    assert.deepEqual([delta.drop, delta.keep, delta.tail], [0, 3, ["line 4"]]);

    setScreen("something else entirely");
    const full = await (await api(`/api/screen?targetId=local&windowId=0&extent=all&since=${delta.hash}&delta=1`)).json();
    assert.equal(full.text, "something else entirely");
    assert.equal(full.delta, undefined);
  });
});

test("scroll offsets persist per pane between requests", async () => {
  await withApp(async ({ api, calls }) => {
    await api("/api/scroll-window", { method: "POST", body: { targetId: "local", windowId: 0, lines: -3 } });
    await api("/api/screen?targetId=local&windowId=0");
    assert.equal(calls.at(-1).payload.scrollOffset, 5);
    await api("/api/scroll-window", { method: "POST", body: { targetId: "local", windowId: 0, lines: 3 } });
    await api("/api/screen?targetId=local&windowId=0");
    assert.equal(calls.at(-1).payload.scrollOffset, 0);
  });
});

test("input history is stored per pane on the server", async () => {
  await withApp(async ({ api }) => {
    const pane = { targetId: "mc-tmux", socket: "/tmp/tmux-503/default", windowId: 3 };
    const query = new URLSearchParams({ targetId: pane.targetId, socket: pane.socket, windowId: "3" });
    assert.deepEqual((await (await api(`/api/input-history?${query}`)).json()).entries, []);
    const first = await api("/api/input-history", { method: "POST", body: { ...pane, text: "echo one" } });
    assert.equal(first.status, 200);
    const second = await (await api("/api/input-history", { method: "POST", body: { ...pane, text: "echo two" } })).json();
    assert.deepEqual(second.entries.map((entry) => entry.text), ["echo one", "echo two"]);
    const listed = await (await api(`/api/input-history?${query}`)).json();
    assert.equal(listed.entries.length, 2);
    const otherPane = new URLSearchParams({ targetId: pane.targetId, socket: pane.socket, windowId: "4" });
    assert.deepEqual((await (await api(`/api/input-history?${otherPane}`)).json()).entries, []);
    const blank = await api("/api/input-history", { method: "POST", body: { ...pane, text: "   " } });
    assert.equal(blank.status, 400);
    const cleared = await api("/api/input-history/delete", { method: "POST", body: pane });
    assert.equal(cleared.status, 200);
    assert.deepEqual((await (await api(`/api/input-history?${query}`)).json()).entries, []);
    const anonymous = await fetch(`${(await api("/api/health")).url.replace(/\/api\/health$/, "")}/api/input-history?${query}`);
    assert.equal(anonymous.status, 401);
  });
});

test("download=1 serves a Browser page unrewritten as an attachment", async () => {
  await withApp(async ({ base, api, dir }) => {
    const html = "<!doctype html><html><head><title>报告</title></head><body><img src=\"/abs/x.png\"></body></html>";
    const filePath = path.join(dir, "报告 v2.html");
    await writeFile(filePath, html);
    const url = `file://${filePath}`;
    const { targets } = await (await api("/api/targets")).json();
    const local = targets.find((target) => target.transport === "local");
    const { accessToken } = await (await api(`/api/url-access-token?${new URLSearchParams({ targetId: local.id, url })}`)).json();
    const query = new URLSearchParams({ targetId: local.id, url, access: accessToken });

    const shown = await fetch(`${base}/api/url-resource?${query}`);
    assert.equal(shown.status, 200);
    assert.equal(shown.headers.get("content-disposition"), null);
    assert.match(await shown.text(), /data-krd-browser-bridge/, "the previewed page is rewritten");

    query.set("download", "1");
    const saved = await fetch(`${base}/api/url-resource?${query}`);
    assert.equal(saved.status, 200);
    assert.equal(saved.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(
      saved.headers.get("content-disposition"),
      `attachment; filename="__ v2.html"; filename*=UTF-8''${encodeURIComponent("报告 v2.html")}`
    );
    assert.equal(await saved.text(), html, "the download is the file as stored");

    // Without the token or the cookie the download is refused like any resource.
    query.set("access", "nope");
    assert.equal((await fetch(`${base}/api/url-resource?${query}`)).status, 401);
  });
});

test("proxied pages carry the Browser frame's sandbox, so they never run as the dock's origin", async () => {
  await withApp(async ({ api, dir }) => {
    const filePath = path.join(dir, "page.html");
    await writeFile(filePath, "<!doctype html><script>1</script>");
    await writeFile(path.join(dir, "image.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>1</script></svg>");
    const { targets } = await (await api("/api/targets")).json();
    const local = targets.find((target) => target.transport === "local").id;
    const file = `file://${filePath}`;
    for (const route of [
      `/p/${local}/x/file/-${filePath}`,
      `/p/${local}/x/file/-${path.join(dir, "image.svg")}`,
      `/p/${local}/x/http/site.example/page.html`,
      `/api/url-resource?${new URLSearchParams({ targetId: local, url: file })}`
    ]) {
      const response = await api(route);
      assert.equal(response.status, 200, route);
      assert.equal(response.headers.get("content-security-policy"), `sandbox ${BROWSER_SANDBOX}`, route);
    }
    const page = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    assert.ok(page.includes(`sandbox="${BROWSER_SANDBOX}"`), "the frame's own sandbox attribute matches");
  });
});

test("host stats come from the helper and are cached per target", async () => {
  await withApp(async ({ api, calls }) => {
    const first = await (await api("/api/host-stats?targetId=local")).json();
    assert.equal(first.memAvailable, 2);
    await api("/api/host-stats?targetId=local");
    assert.equal(calls.filter((call) => call.action === "host_stats").length, 1, "second read within 30 s is cached");
  });
});

test("targets can be saved, selected and listed", async () => {
  await withApp(async ({ api }) => {
    const saved = await (await api("/api/targets", { method: "POST", body: { name: "gpu", sshTarget: "gpu-box", backend: "tmux" } })).json();
    assert.equal(saved.target.transport, "ssh");
    assert.equal((await api("/api/targets/select", { method: "POST", body: { targetId: saved.target.id } })).status, 200);
    const list = await (await api("/api/targets")).json();
    assert.equal(list.lastSelectedTargetId, saved.target.id);
    assert.equal(list.targets.length, 2);
  });
});

// No stub: the real Python helper with the mock backend, end to end over HTTP.
test("a mock target round-trips sessions, screen and input through the real helper", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "krd-api-mock-"));
  const app = await createApp({ dataDir: dir, tmpDir: path.join(dir, "tmp") });
  const address = await app.listen();
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const { token } = await createDeviceToken(app.context.authManager, "mock");
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token })
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const api = (route, init = {}) => fetch(`${base}${route}`, {
      ...init, headers: { "Content-Type": "application/json", Cookie: cookie }, body: init.body === undefined ? undefined : JSON.stringify(init.body)
    });
    const saved = await (await api("/api/targets", { method: "POST", body: { id: "mock", name: "Mock", backend: "mock" } })).json();
    assert.equal(saved.target.backend, "mock");
    const sessions = await (await api("/api/sessions?targetId=mock")).json();
    assert.equal(sessions.backend, "mock");
    assert.equal(sessions.labels.osWindow, "Session");
    const pane = sessions.tree[0].tabs[0].windows[0];
    const screen = await (await api(`/api/screen?targetId=mock&windowId=${pane.id}&extent=all`)).json();
    assert.match(screen.text, /mock pane %0.* line 39/);
    assert.ok(screen.hash);
    const sent = await (await api("/api/send-text", { method: "POST", body: { targetId: "mock", windowId: pane.id, text: "hi", appendNewline: true } })).json();
    assert.equal(sent.sentLength, 2);
    const resized = await (await api("/api/resize-window", { method: "POST", body: { targetId: "mock", windowId: pane.id, columns: 100, rows: 30 } })).json();
    assert.equal(resized.columns, 100, "the contract says mock implements resize_window");

    const page = await (await api("/api/conversation?targetId=mock&windowId=0")).json();
    assert.deepEqual([page.available, page.items.length], [true, 4]);
    assert.equal((await (await api(`/api/conversation?targetId=mock&windowId=0&session=mock&after=${page.end}`)).json()).items.length, 0);
    assert.equal((await (await api("/api/conversation/item?targetId=mock&windowId=0&session=mock&at=100")).json()).blocks[0].type, "input");
    assert.equal((await (await api("/api/conversation/prompts?targetId=mock&windowId=0")).json()).prompts.length, 1);
    assert.equal((await api("/api/conversation?targetId=mock&windowId=0&before=-1")).ok, false);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("projects join the record with live panes and map members to dock targets", async () => {
  const hosts = [{ host: "local", sessions: [{ name: "eval", attached: 0, panes: [{ id: "%7", command: "claude", title: "✳ eval", cwd: "/w", agent: { agent: "claude", status: "waiting" } }] }] }];
  await withApp(async ({ api, calls }) => {
    await api("/api/targets", { method: "POST", body: { target: { id: "t", name: "tmux", backend: "tmux", transport: "local" } } });
    assert.equal((await api("/api/projects", { method: "POST", body: { name: "Demo" } })).status, 200);
    const added = await api("/api/projects/members", { method: "POST", body: { id: "demo", targetId: "t", windowId: 7, role: "eval: owns eval/" } });
    assert.equal(added.status, 200);
    assert.equal((await api("/api/projects/members", { method: "POST", body: { id: "demo", targetId: "t", windowId: 9 } })).status, 400);
    await api("/api/targets", { method: "POST", body: { id: "gpu", name: "gpu", sshTarget: "gpu-box" } });
    hosts.push({ host: "gpu-box", sessions: [{ name: "far", panes: [{ id: "%1" }] }] });
    const elsewhere = await api("/api/projects/members", { method: "POST", body: { id: "demo", targetId: "gpu", windowId: 1 } });
    assert.match((await elsewhere.json()).error, /another machine/);
    hosts.pop();
    const [project] = (await (await api("/api/projects")).json()).projects;
    assert.equal(project.members.length, 1);
    assert.deepEqual(
      { state: project.members[0].state, title: project.members[0].title, session: project.members[0].session, dock: project.members[0].dock },
      { state: "live", title: "✳ eval", session: "eval", dock: { targetId: "local", windowId: 7 } }
    );
    assert.equal(project.members[0].agent, "waiting");
    const { agents } = await (await api("/api/projects")).json();
    assert.deepEqual(agents, [{ targetId: "local", windowId: 7, status: "waiting" }]);
    assert.equal(project.roadmap, null);
    assert.equal((await api("/api/projects", { method: "POST", body: { name: "Demo", roadmap: "local:/not-a-url" } })).status, 400);
    await api("/api/projects", { method: "POST", body: { name: "Demo", roadmap: "local:file:///r/demo/index.html" } });
    const roadmap = (await (await api("/api/projects")).json()).projects[0].roadmap;
    assert.deepEqual(roadmap, { url: "file:///r/demo/index.html", targetId: "local", pending: 2 });
    assert.equal(calls.at(-1).payload.url, "file:///r/demo/data.js");
    hosts[0].sessions[0].name = "other";
    assert.equal((await (await api("/api/projects")).json()).projects[0].members[0].state, "stale");
    await api("/api/projects/members/remove", { method: "POST", body: { id: "demo", host: "local", pane: "%7" } });
    await api("/api/projects/delete", { method: "POST", body: { id: "demo" } });
    assert.deepEqual((await (await api("/api/projects")).json()).projects, []);
  }, { listPanes: async () => hosts, fetchBody: "window.RM = { pending: [{ title: 'a' }, { title: 'b' }], sessions: [] };" });
});

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("the tailnet login skips the device token only on the trusted port and only for the dock's own pages", async () => {
  const trustedPort = await freePort();
  await withApp(async ({ base, api, calls }) => {
    const trusted = `http://127.0.0.1:${trustedPort}`;
    const login = { "Tailscale-User-Login": "me@example.com" };
    const status = async (root, headers) => (await fetch(`${root}/api/targets`, { headers })).status;
    assert.equal(await status(trusted, { ...login, "Sec-Fetch-Site": "same-origin" }), 200);
    assert.equal(await status(trusted, { ...login, "Sec-Fetch-Site": "none" }), 200);
    assert.equal(await status(trusted, { "Sec-Fetch-Site": "same-origin" }), 401);
    assert.equal(await status(base, { ...login, "Sec-Fetch-Site": "same-origin" }), 401);
    // No Sec-Fetch-Site: not a browser, for example the helper following a redirect.
    for (const headers of [{}, { Origin: trusted }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }]) {
      assert.equal(await status(trusted, { ...login, ...headers }), 401, JSON.stringify(headers));
      const sent = await fetch(`${trusted}/api/send-text`, {
        method: "POST",
        headers: { ...login, ...headers, "Content-Type": "text/plain" },
        body: JSON.stringify({ target: { transport: "local", backend: "tmux" }, windowId: 0, text: "x" })
      });
      assert.equal(sent.status, 401);
    }
    assert.equal(calls.length, 0, "no refused request reached a terminal");
    // A page opened there keeps working there, and nowhere else.
    const url = "file:///r/a.js";
    const issued = await fetch(`${trusted}/api/url-access-token?targetId=${(await (await api("/api/targets")).json()).targets[0].id}&url=${encodeURIComponent(url)}`,
      { headers: { ...login, "Sec-Fetch-Site": "same-origin" } });
    const { accessToken } = await issued.json();
    const target = JSON.parse(Buffer.from(accessToken.split(".")[0], "base64url")).targetId;
    const page = (origin) => fetch(`${origin}/api/url-resource?targetId=${target}&url=${encodeURIComponent(url)}&access=${accessToken}`).then((response) => response.status);
    assert.notEqual(await page(trusted), 401);
    assert.equal(await page(base), 401);
  }, { trustedPort });
});

test("view.html asks first when another site's link led there", async () => {
  await withApp(async ({ base }) => {
    const open = (site) => fetch(`${base}/view.html?target=t&url=file%3A%2F%2F%2Fr`, { redirect: "manual", headers: { "Sec-Fetch-Site": site } });
    assert.equal((await open("same-origin")).status, 200);
    assert.equal((await open("none")).status, 200);
    const foreign = await open("cross-site");
    assert.equal(foreign.status, 302);
    assert.equal(foreign.headers.get("location"), "/view.html?target=t&url=file%3A%2F%2F%2Fr&ask=1");
  });
});

test("a file is closed when the client breaks off its download", { skip: !existsSync("/proc/self/fd") }, async () => {
  await withApp(async ({ base, api, dir }) => {
    const file = path.join(dir, "clip.mp4");
    await writeFile(file, Buffer.alloc(20_000_000));
    await api("/api/targets", { method: "POST", body: { target: { id: "t", name: "tmux", backend: "tmux", transport: "local" } } });
    const openFiles = () => readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`) === file;
      } catch (error) {
        return false;
      }
    }).length;
    for (let index = 0; index < 5; index += 1) {
      const controller = new AbortController();
      const response = await api(`/api/url-resource?targetId=t&url=${encodeURIComponent(`file://${file}`)}`, { headers: { Range: "bytes=0-" }, signal: controller.signal });
      assert.equal(response.status, 206);
      controller.abort();
    }
    for (let tries = 0; tries < 50 && openFiles(); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(openFiles(), 0);
  });
});

test("logins without a token are refused to the machine's other accounts", async () => {
  const trustedPort = await freePort();
  let uid = process.getuid();
  await withApp(async ({ base, calls }) => {
    const trusted = `http://127.0.0.1:${trustedPort}`;
    const status = async (root, headers) => (await fetch(`${root}/api/targets`, { headers: { ...headers, "Sec-Fetch-Site": "same-origin", Connection: "close" } })).status;
    const login = { "Tailscale-User-Login": "me@example.com" };
    assert.deepEqual([await status(trusted, login), await status(base)], [200, 200], "the dock's own account");
    uid = 0;
    assert.deepEqual([await status(trusted, login), await status(base)], [200, 401], "root: tailscaled on the trusted port");
    for (uid of [process.getuid() + 1, null]) {
      assert.deepEqual([await status(trusted, login), await status(base)], [401, 401], `uid ${uid}`);
    }
    assert.equal(calls.length, 0);
  }, { trustedPort, localLogin: true, peerUid: async () => uid });
});

test("a user of the machine registers itself, and nobody else can", async () => {
  let uid = 4242;
  await withApp(async ({ base, api, calls }) => {
    const register = (route, method = "GET", headers = {}) => fetch(`${base}${route}`, { method, headers: { ...headers, Connection: "close" }, body: method === "POST" ? "{}" : undefined });
    const users = async () => (await (await api("/api/targets")).json()).targets.map((target) => target.user);

    const info = await (await register("/api/register/info")).json();
    assert.equal(info.user, "other-user");
    assert.equal(info.dockUser, os.userInfo().username);
    assert.match(info.publicKey, /^ssh-ed25519 \S+ terminal-dock:/);
    assert.equal((await (await register("/api/register/info")).json()).publicKey, info.publicKey, "the dock keeps its key");
    assert.match(await (await register("/api/register")).text(), /^#!\/bin\/sh[\s\S]*td" register --dock/);
    assert.match(await (await register("/api/register/td")).text(), /^#!\/usr\/bin\/env python3/);

    // A page in a browser, a tunnel, and an account that cannot be told.
    for (const headers of [{ Origin: "https://evil.example" }, { "Sec-Fetch-Site": "same-origin" }, { "Cf-Connecting-Ip": "1.2.3.4" }]) {
      assert.equal((await register("/api/register", "POST", headers)).status, 403, JSON.stringify(headers));
    }
    uid = null;
    assert.equal((await register("/api/register", "POST")).status, 403);
    uid = process.getuid();
    assert.equal((await register("/api/register", "POST")).status, 400, "the dock's own account is there already");
    assert.deepEqual(await users(), [""]);

    uid = 4242;
    assert.equal((await register("/api/register", "POST")).status, 200);
    assert.equal((await register("/api/register", "POST")).status, 200, "again");
    assert.deepEqual(await users(), ["", "other-user"]);
    assert.equal(calls.filter((call) => call.action === "test").length, 2, "listed only after the dock got in");

    assert.equal((await (await register("/api/unregister", "POST")).json()).removed, 1);
    assert.deepEqual(await users(), [""]);
    assert.equal((await api("/api/targets/delete", { method: "POST", body: { targetId: "local" } })).status, 400, "the dock keeps its own account");
  }, { peerUid: async () => uid, userName: async (id) => id === process.getuid() ? os.userInfo().username : "other-user" });
});

test("a user the dock cannot reach is not listed", async () => {
  await withApp(async ({ base, api, app }) => {
    app.context.runHelper = async () => { throw new Error("other-user@127.0.0.1: Permission denied (publickey)."); };
    const refused = await fetch(`${base}/api/register`, { method: "POST", body: "{}" });
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /Permission denied/);
    assert.equal((await (await api("/api/targets")).json()).targets.length, 1);
  }, { peerUid: async () => 4242, userName: async () => "other-user" });
});

test("the dock is named after its machine until it is renamed, also for the installed app", async () => {
  await withApp(async ({ base, api, dir }) => {
    const appName = async () => {
      const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
      const page = await (await fetch(`${base}/`)).text();
      return [manifest.short_name, manifest.name, page.match(/<title>(.*?)<\/title>/)[1], page.match(/app-title" content="(.*?)"/)[1]];
    };
    const machine = os.hostname().split(".")[0];
    assert.equal((await appName())[0], machine);
    await writeFile(path.join(dir, "td-hosts"), "# hosts\nlocal my mac\ngpu\n");
    assert.deepEqual(await appName(), ["my mac", "my mac · Terminal Dock", "my mac · Terminal Dock", "my mac"]);

    const renamed = await (await api("/api/host", { method: "POST", body: { name: ' A "B" <i>$& ' } })).json();
    assert.deepEqual([renamed.host.name, renamed.host.machineName], ['A "B" <i>$&', "my mac"]);
    assert.deepEqual(await appName(), ['A "B" <i>$&', 'A "B" <i>$& · Terminal Dock', "A &#34;B&#34; &#60;i&#62;$&#38; · Terminal Dock", "A &#34;B&#34; &#60;i&#62;$&#38;"]);

    assert.equal((await api("/api/host", { method: "POST", body: { name: "x".repeat(31) } })).status, 400);
    assert.equal((await fetch(`${base}/api/host`, { method: "POST", body: "{}" })).status, 401);
    await api("/api/host", { method: "POST", body: { name: "" } });
    assert.equal((await appName())[0], "my mac");
  });
});
