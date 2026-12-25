import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { createApp } from "../server/app.js";
import { authenticateSession, clearSession, createDeviceToken, revokeDevice, verifyDeviceToken } from "../server/auth.js";
import { isForwardable } from "../server/http_forward.js";

// The dock in front of a real local service: what reaches it and what comes back.
async function withService(handler, run) {
  const seen = [];
  const service = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
    handler(request, response);
  });
  service.on("upgrade", (request, socket) => {
    seen.push({ method: "UPGRADE", url: request.url, headers: request.headers });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: ws=1\r\n\r\n");
    socket.on("data", (chunk) => socket.write(`echo ${chunk}`));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), "krd-forward-"));
  const app = await createApp({ dataDir: dir, tmpDir: dir, helperSource: "", listPanes: async () => [], runHelper: async () => ({ body: "helper", contentType: "text/plain" }), upgradeRecheckMs: 50 });
  const { port } = await app.listen();
  const manager = app.context.authManager;
  const login = await verifyDeviceToken(manager, (await createDeviceToken(manager, "test")).token);
  const { holder } = await authenticateSession(manager, `krd_session=${login.sessionCookie}`);
  const origin = `http://localhost:${service.address().port}`;
  const { accessToken } = app.context.previewAccess.createToken("local", `${origin}/lab?x=1`, holder);
  const at = (route, token = accessToken) => `http://127.0.0.1:${port}/p/local/${token}/${origin.replace("://", "/")}${route}`;
  try {
    await run({ at, seen, origin, port, app, login });
  } finally {
    service.closeAllConnections();
    service.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("only http:// on hosts the viewer cannot reach is forwarded", () => {
  assert.equal(isForwardable("http://localhost:8080/"), true);
  assert.equal(isForwardable("http://192.168.1.4:8888/lab"), true);
  assert.equal(isForwardable("http://example.com/"), false);
  assert.equal(isForwardable("https://localhost:8080/"), false);
  assert.equal(isForwardable("file:///tmp/x"), false);
});

test("a request reaches the service as its own page's, without the dock's credentials", async () => {
  await withService((request, response) => response.end("ok"), async ({ at, seen, origin }) => {
    const response = await fetch(at("/api/run?a=1"), {
      method: "POST",
      body: "hello",
      headers: { Origin: "null", Cookie: "krd_session=secret", "Tailscale-User-Login": "me", Authorization: "token t", "X-Forwarded-For": "1.2.3.4" }
    });
    assert.equal(await response.text(), "ok");
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.match(response.headers.get("content-security-policy"), /^sandbox (?!.*allow-same-origin)/);
    const [{ method, url, headers, body }] = seen;
    assert.deepEqual([method, url, body], ["POST", "/api/run?a=1", "hello"]);
    assert.equal(headers.origin, origin);
    assert.equal(headers.host, origin.slice(7));
    assert.equal(headers.authorization, "token t");
    for (const name of ["cookie", "tailscale-user-login", "x-forwarded-for", "sec-fetch-site"]) {
      assert.equal(headers[name], undefined, name);
    }
  });
});

test("writing needs the page's token; the preflight does not", async () => {
  await withService((request, response) => response.end("ok"), async ({ at, seen, port }) => {
    assert.equal((await fetch(at("/x", "-"), { method: "POST" })).status, 401);
    assert.equal((await fetch(at("/x", "a.b"), { method: "DELETE" })).status, 401);
    const preflight = await fetch(at("/x"), { method: "OPTIONS", headers: { "Access-Control-Request-Headers": "authorization" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-headers"), "authorization");
    assert.equal(seen.length, 0);
    assert.equal((await fetch(`http://127.0.0.1:${port}/p/local/-/file/-/tmp/x`, { method: "PUT" })).status, 401);
  });
});

test("cookies stay in the dock, redirects and pages stay on the proxy path", async () => {
  await withService((request, response) => {
    if (request.url === "/login") {
      response.writeHead(302, { Location: "/home#top", "Set-Cookie": ["sid=1; HttpOnly", "old=x; Max-Age=0"] }).end();
    } else {
      response.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip", "X-Frame-Options": "DENY" });
      response.end(gzipSync('<head></head><img src="/a.png"><script>const s = "<b>";</script>'));
    }
  }, async ({ at, seen }) => {
    const redirect = await fetch(at("/login"), { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("set-cookie"), null);
    assert.equal(redirect.headers.get("location"), new URL(at("/home#top")).pathname + "#top");
    const page = await fetch(at("/home"));
    const html = await page.text();
    assert.equal(page.headers.get("x-frame-options"), null);
    assert.ok(html.includes(`src="${new URL(at("/a.png")).pathname}"`));
    assert.ok(html.includes('const s = "<b>";'), "script text is untouched");
    assert.equal(seen.at(-1).headers.cookie, "sid=1");
  });
});

test("a WebSocket goes through with the token only", async () => {
  await withService((request, response) => response.end(), async ({ at, seen, origin, port }) => {
    const talk = (url) => new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1");
      let text = "";
      socket.write(`GET ${new URL(url).pathname} HTTP/1.1\r\nHost: dock\r\nOrigin: null\r\nCookie: krd_session=secret\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      socket.on("data", (chunk) => {
        text += chunk;
        if (/101 [\s\S]*\r\n\r\n$/.test(text)) {
          socket.write("hi");
        } else if (/echo hi$/.test(text)) {
          socket.end();
        }
      });
      socket.on("error", reject);
      socket.on("close", () => resolve(text));
    });
    const answer = await talk(at("/ws"));
    assert.match(answer, /^HTTP\/1\.1 101 [\s\S]*echo hi$/);
    assert.doesNotMatch(answer, /set-cookie/i);
    assert.equal(seen[0].headers.origin, origin);
    assert.equal(seen[0].headers.cookie, undefined);
    assert.match(await talk(at("/ws", "a.b")), /^HTTP\/1\.1 403/);
    assert.equal(seen.length, 1);
  });
});

test("a client that resets its WebSocket does not take the dock down", async () => {
  await withService((request, response) => response.end("ok"), async ({ at, port }) => {
    const reset = (route, delay) => new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(`GET ${route} HTTP/1.1\r\nHost: dock\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
        setTimeout(() => resolve(socket.resetAndDestroy()), delay);
      });
      socket.on("error", () => {});
    });
    for (let index = 0; index < 30; index += 1) {
      await reset(["/", new URL(at("/ws", "a.b")).pathname, new URL(at("/ws")).pathname][index % 3], index % 4);
    }
    assert.equal(await (await fetch(at("/"))).text(), "ok");
  });
});

for (const [name, end] of [
  ["signing out", (manager, login) => clearSession(manager, `krd_session=${login.sessionCookie}`)],
  ["revoking the device", (manager, login) => revokeDevice(manager, login.device.id)]
]) {
  test(`${name} ends the pages it opened, and their WebSockets`, async () => {
    await withService((request, response) => response.end("ok"), async ({ at, port, app, login }) => {
      const socket = net.connect(port, "127.0.0.1");
      const closed = new Promise((resolve) => socket.on("close", resolve));
      socket.on("error", () => {});
      socket.write(`GET ${new URL(at("/ws")).pathname} HTTP/1.1\r\nHost: dock\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      await new Promise((resolve) => socket.once("data", resolve));
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(socket.destroyed, false, "stays open while signed in");
      assert.equal((await fetch(at("/"))).status, 200);
      await end(app.context.authManager, login);
      assert.equal((await fetch(at("/"))).status, 401);
      assert.equal((await fetch(at("/"), { method: "POST" })).status, 401);
      await closed;
    });
  });
}

test("a port nobody listens on is named", async () => {
  const free = net.createServer();
  await new Promise((resolve) => free.listen(0, "127.0.0.1", resolve));
  const dead = free.address().port;
  await new Promise((resolve) => free.close(resolve));
  const target = { id: "t", name: "Desk", transport: "local" };
  const { createForwarder } = await import("../server/http_forward.js");
  const forwarder = createForwarder();
  const dock = http.createServer((request, response) => forwarder.forward(target, request, response, `http://127.0.0.1:${dead}/`, "tok"));
  await new Promise((resolve) => dock.listen(0, "127.0.0.1", resolve));
  const response = await fetch(`http://127.0.0.1:${dock.address().port}/`);
  assert.equal(response.status, 502);
  assert.match(await response.text(), new RegExp(`Nothing answers at http://127.0.0.1:${dead} on Desk \\(ECONNREFUSED\\)`));
  forwarder.close();
  dock.closeAllConnections();
  dock.close();
});
