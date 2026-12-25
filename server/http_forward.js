// http:// services behind the Browser (viser, Jupyter, TensorBoard, a dev
// server): the request goes to the target's port as it is, any method, streamed,
// WebSocket included. Everything else the Browser opens (file://, https://,
// public hosts) is still fetched by the Python helper.
const http = require("http");
const net = require("net");
const { spawn } = require("child_process");
const { Duplex } = require("stream");
const zlib = require("zlib");
const { normalizeTransport } = require("./helper_runner");
const { createProxyUrl, isCssContentType, isHtmlContentType, isPrivateHost } = require("./url_proxy");
const { browserResourceHeaders, transformFetchedResource } = require("./browser_resources");
const { encodeBody } = require("./response_encoding");
const { sendText } = require("./http_utils");

// The dock's own credentials and what only described the hop to the dock.
const DROPPED_REQUEST_HEADERS = /^(cookie|host|referer|connection|keep-alive|proxy-.*|tailscale-.*|cf-.*|cdn-loop|x-forwarded-.*|x-real-ip|sec-fetch-.*)$/;
// The dock decides framing and CORS for proxied pages. A service's cookies stay in
// the dock (see cookieJars): in the browser they would land on the dock's host name.
const DROPPED_RESPONSE_HEADERS = /^(set-cookie|content-security-policy.*|x-frame-options|strict-transport-security|cross-origin-.*|access-control-.*|connection|keep-alive|transfer-encoding|location)$/;
const DECODERS = { gzip: zlib.gunzipSync, deflate: zlib.inflateSync, br: zlib.brotliDecompressSync };
const MAX_REWRITTEN_BYTES = 64 * 1024 * 1024;

function isForwardable(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" && isPrivateHost(parsed.hostname);
  } catch (error) {
    return false;
  }
}

// A connection to host:port as the target sees it. `ssh -W` is one per
// connection, which ControlMaster (when configured) makes cheap.
function connectThrough(target, host, port) {
  if (normalizeTransport(target.transport) === "local") {
    return net.connect({ host, port });
  }
  const child = spawn("ssh", ["-o", "BatchMode=yes", "-W", `${host.includes(":") ? `[${host}]` : host}:${port}`, target.sshTarget], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const socket = Duplex.from({ readable: child.stdout, writable: child.stdin });
  let detail = "";
  child.stderr.on("data", (chunk) => {
    detail = `${detail}${chunk}`.slice(-300);
  });
  child.on("error", (error) => socket.destroy(error));
  child.on("exit", (code) => {
    if (code) {
      socket.destroy(new Error(detail.trim() || `ssh exited with ${code}`));
    }
  });
  socket.on("close", () => child.kill());
  // The agent drops idle connections with an error no request is left to hear.
  socket.on("error", () => {});
  // What http.Agent expects of a socket and a pipe has no use for.
  for (const name of ["setKeepAlive", "setNoDelay", "setTimeout", "ref", "unref"]) {
    socket[name] = () => socket;
  }
  return socket;
}

function requestHeaders(request, url, cookies) {
  const headers = cookies.size ? { cookie: [...cookies].map((pair) => pair.join("=")).join("; ") } : {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (!DROPPED_REQUEST_HEADERS.test(name)) {
      headers[name] = value;
    }
  }
  headers.host = url.host;
  // The sandboxed page's origin is "null"; to the service it is its own page.
  // Only a holder of the page's token gets here.
  if (headers.origin) {
    headers.origin = url.origin;
  }
  return headers;
}

function responseHeaders(upstream, url) {
  const headers = {};
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (!DROPPED_RESPONSE_HEADERS.test(name)) {
      headers[name] = value;
    }
  }
  return { ...headers, ...browserResourceHeaders({ finalUrl: url.href }, url.href) };
}

async function readAll(stream) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > MAX_REWRITTEN_BYTES) {
      throw new Error("The page is too large to show.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function createForwarder() {
  // One keep-alive agent per target, so a page's many files share connections.
  // sshd allows 10 sessions per connection by default; 6 leaves room for the helper.
  const agents = new Map();
  // The sandboxed page cannot keep cookies, so the dock does: per target and
  // origin, for all of the user's devices, until the dock restarts.
  const cookieJars = new Map();
  function cookiesFor(target, url) {
    const key = `${target.id}|${url.origin}`;
    if (!cookieJars.has(key)) {
      cookieJars.set(key, new Map());
    }
    return cookieJars.get(key);
  }

  function storeCookies(target, url, upstream) {
    for (const line of upstream.headers["set-cookie"] || []) {
      const [pair, ...attributes] = line.split(";");
      const cut = pair.indexOf("=");
      const name = pair.slice(0, cut).trim();
      const expired = attributes.some((item) => /^\s*max-age=(0|-\d+)\s*$/i.test(item)
        || (/^\s*expires=/i.test(item) && Date.parse(item.split("=")[1]) < Date.now()));
      if (cut > 0 && expired) {
        cookiesFor(target, url).delete(name);
      } else if (cut > 0) {
        cookiesFor(target, url).set(name, pair.slice(cut + 1).trim());
      }
    }
  }

  function agentFor(target) {
    const key = `${target.transport}|${target.sshTarget || ""}`;
    if (!agents.has(key)) {
      const agent = new http.Agent({ keepAlive: true, maxFreeSockets: 4, ...(target.sshTarget ? { maxSockets: 6 } : {}) });
      agent.createConnection = (options) => connectThrough(target, options.host, Number(options.port));
      agents.set(key, agent);
    }
    return agents.get(key);
  }

  function open(target, request, url, extra = {}) {
    return http.request({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port || 80),
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers: { ...requestHeaders(request, url, cookiesFor(target, url)), ...extra.headers },
      agent: extra.agent === undefined ? agentFor(target) : extra.agent,
      ...(extra.createConnection ? { createConnection: extra.createConnection } : {})
    });
  }

  // Answers the request from the service. Resolves false, with nothing sent, when
  // a page redirects to another origin: the helper follows such redirects.
  function forward(target, request, response, rawUrl, accessToken) {
    const url = new URL(rawUrl);
    return new Promise((resolve) => {
      const upstreamRequest = open(target, request, url);
      response.on("close", () => upstreamRequest.destroy());
      upstreamRequest.on("error", (error) => {
        if (response.headersSent) {
          response.destroy();
        } else if (!response.destroyed) {
          sendText(response, 502, `Nothing answers at ${url.origin} on ${target.name || target.id} (${error.code || error.message}).`);
        }
        resolve(true);
      });
      upstreamRequest.on("response", async (upstream) => {
        try {
          storeCookies(target, url, upstream);
          const headers = responseHeaders(upstream, url);
          const contentType = upstream.headers["content-type"] || "";
          if (upstream.headers.location) {
            const next = new URL(upstream.headers.location, url);
            if (next.origin !== url.origin && request.method === "GET") {
              upstream.resume();
              resolve(false);
              return;
            }
            headers.Location = next.origin === url.origin ? createProxyUrl(next.href, target.id, accessToken) + next.hash : next.href;
          }
          const rewrite = request.method === "GET" && upstream.statusCode !== 304
            && (isHtmlContentType(contentType) || isCssContentType(contentType));
          if (!rewrite) {
            response.writeHead(upstream.statusCode, headers);
            upstream.on("error", () => response.destroy());
            upstream.pipe(response);
            resolve(true);
            return;
          }
          const raw = await readAll(upstream);
          const decode = DECODERS[upstream.headers["content-encoding"]];
          const { buffer } = transformFetchedResource(
            { url: url.href, contentType, bodyBase64: (decode ? decode(raw) : raw).toString("base64") }, target.id, accessToken);
          const encoded = encodeBody(request, buffer, contentType);
          delete headers["content-encoding"];
          delete headers["content-length"];
          response.writeHead(upstream.statusCode, { ...headers, ...encoded.headers });
          response.end(encoded.body);
        } catch (error) {
          if (response.headersSent) {
            response.destroy();
          } else {
            sendText(response, 502, error.message);
          }
        }
        resolve(true);
      });
      request.pipe(upstreamRequest);
    });
  }

  // A WebSocket: the handshake goes through with the headers above, then bytes both ways.
  function forwardUpgrade(target, request, socket, head, rawUrl) {
    if (socket.destroyed) {
      return;
    }
    const url = new URL(rawUrl);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const upstreamRequest = open(target, request, url, {
      agent: false,
      createConnection: () => connectThrough(target, host, Number(url.port || 80)),
      headers: { connection: "Upgrade", upgrade: request.headers.upgrade }
    });
    socket.on("error", () => upstreamRequest.destroy());
    socket.on("close", () => upstreamRequest.destroy());
    upstreamRequest.on("error", () => refuse("502 Bad Gateway"));
    upstreamRequest.on("response", (upstream) => {
      upstream.resume();
      refuse(`${upstream.statusCode} ${upstream.statusMessage}`);
    });
    upstreamRequest.on("upgrade", (upstream, upstreamSocket, upstreamHead) => {
      if (socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      const lines = [`HTTP/1.1 ${upstream.statusCode} ${upstream.statusMessage}`];
      for (let index = 0; index < upstream.rawHeaders.length; index += 2) {
        if (upstream.rawHeaders[index].toLowerCase() !== "set-cookie") {
          lines.push(`${upstream.rawHeaders[index]}: ${upstream.rawHeaders[index + 1]}`);
        }
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      upstreamSocket.write(head);
      socket.write(upstreamHead);
      upstreamSocket.on("error", () => socket.destroy());
      upstreamSocket.on("close", () => socket.destroy());
      socket.on("close", () => upstreamSocket.destroy());
      // A WebSocket has no use for a half-closed connection: one end finishing ends both.
      upstreamSocket.on("end", () => socket.end(() => socket.destroy()));
      socket.on("end", () => upstreamSocket.end(() => upstreamSocket.destroy()));
      socket.pipe(upstreamSocket, { end: false });
      upstreamSocket.pipe(socket, { end: false });
    });
    upstreamRequest.end();
  }

  function close() {
    agents.forEach((agent) => agent.destroy());
  }

  return { close, forward, forwardUpgrade };
}

module.exports = { connectThrough, createForwarder, isForwardable };
