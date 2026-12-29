const http = require("http");
const net = require("net");
const os = require("os");
const fsp = require("fs").promises;
const path = require("path");
const { URL } = require("url");
const { authenticateSession, createAuthManager, isHolderSignedIn } = require("./auth");
const { DOCK_KEY_FILE, runHelperAction } = require("./helper_runner");
const { peerUid, userName } = require("./local_peer");
const { WatcherRegistry } = require("./tmux_watcher");
const { createLayoutStore } = require("./layouts");
const { createReportStore } = require("./reports");
const { createInputHistoryStore } = require("./input_history");
const { createTargetStore } = require("./targets");
const { createScreenCache } = require("./screen_cache");
const { createPreviewAccess } = require("./preview_access");
const { proxiedResourceFromRequest } = require("./browser_resources");
const { createForwarder, isForwardable } = require("./http_forward");
const { createStaticServer } = require("./static_files");
const { createApiHandler } = require("./routes");
const { createUploadStore } = require("./image_upload");
const { createHarbor } = require("./harbor");
const { createPaneLister, createProjectStore, createRoadmapReader } = require("./projects");

const ROOT_DIR = path.resolve(__dirname, "..");

// Requests on the trusted port come only through `tailscale serve`, which sets
// Tailscale-User-Login after authenticating the tailnet peer. They skip the device token.
// The login names the device, not who on it made the request, so the browser must
// vouch that it was the dock's own page (or the user opening it): foreign pages get the
// login attached too, and so does the helper on this host when a previewed page
// redirects its fetch here, which is why a missing Sec-Fetch-Site is refused.
// Page tokens issued to a tailnet login work on the tailnet port only.
const TAILNET_HOLDER = "tailnet";
// How soon an open WebSocket ends after its login did.
const UPGRADE_RECHECK_MS = 15 * 1000;
const OWN_FETCH_SITES = new Set(["same-origin", "none"]);

// Other accounts on this machine can connect to these ports too and send any header, so
// a connection from the machine itself counts only when the dock's own account opened
// it, or on the trusted port tailscaled, which runs as root.
async function isTrustedPeer(config, socket) {
  if (!LOOPBACK_ADDRESSES.has(socket.remoteAddress) && socket.remoteAddress !== socket.localAddress) {
    return true;
  }
  const uid = await config.peerUid(socket);
  return uid === process.getuid?.() || (uid === 0 && socket.localPort === config.trustedPort);
}

async function tailnetIdentity(config, request) {
  const login = request.headers["tailscale-user-login"];
  if (!config.trustedPort || request.socket.localPort !== config.trustedPort || !login
    || !OWN_FETCH_SITES.has(request.headers["sec-fetch-site"]) || !(await isTrustedPeer(config, request.socket))) {
    return null;
  }
  return { device: { id: "tailnet", label: `tailnet: ${login}` }, holder: TAILNET_HOLDER };
}

// Direct access without a device token, both forms off by default: localLogin for a
// browser on this machine (or behind `ssh -L`), tailscaleNames for tailnet peers when
// the dock is bound to its tailnet address. A tunnel such as cloudflared also connects
// from loopback, so the address alone proves nothing: the request must name the dock by
// one of its own names, which also stops DNS rebinding, and carry no proxy header.
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];
const PROXY_HEADERS = /^(cf-.*|cdn-loop|forwarded|x-forwarded-.*|x-real-ip|tailscale-.*)$/;
const TAILNET = new net.BlockList();
TAILNET.addSubnet("100.64.0.0", 10);
const isTailnetAddress = (address) => net.isIPv4(address || "") && TAILNET.check(address);

function directHolder(config, request) {
  const { headers, socket } = request;
  const hostname = (headers.host || "").toLowerCase().replace(/:\d+$/, "");
  if (socket.localPort === config.trustedPort || Object.keys(headers).some((name) => PROXY_HEADERS.test(name))) {
    return "";
  }
  if (config.localLogin && LOOPBACK_ADDRESSES.has(socket.remoteAddress) && LOOPBACK_NAMES.includes(hostname)) {
    return "local";
  }
  if (config.tailscaleNames.length && socket.localAddress === config.host
    && isTailnetAddress(config.host) && isTailnetAddress(socket.remoteAddress)
    && [config.host, ...config.tailscaleNames].includes(hostname)) {
    return "tailnet-direct";
  }
  return "";
}

// A command run on this machine, such as `td register`: over loopback, not through a
// tunnel, and not sent by a page in a browser.
function isLocalCommand(config, request) {
  const { headers, socket } = request;
  const hostname = (headers.host || "").toLowerCase().replace(/:\d+$/, "");
  return LOOPBACK_ADDRESSES.has(socket.remoteAddress) && LOOPBACK_NAMES.includes(hostname) && socket.localPort !== config.trustedPort
    && !Object.keys(headers).some((name) => PROXY_HEADERS.test(name) || ["origin", "referer", "sec-fetch-site"].includes(name));
}

// Browsers send no Sec-Fetch-Site to a plain http:// name. The Referer then has to be a
// page of the dock: other sites cannot fake it, and the helper that follows a previewed
// page's redirect here sends none.
function isOwnPage(request) {
  const { host, origin, referer } = request.headers;
  const site = request.headers["sec-fetch-site"];
  if (site) {
    return OWN_FETCH_SITES.has(site);
  }
  return String(referer || "").startsWith(`http://${host}/`) && (!origin || origin === `http://${host}`);
}

async function directIdentity(config, request) {
  const holder = directHolder(config, request);
  if (!holder || !isOwnPage(request) || !(await isTrustedPeer(config, request.socket))) {
    return null;
  }
  return { device: { id: holder, label: holder === "local" ? "localhost" : `tailnet: ${request.socket.remoteAddress}` }, holder };
}

// This machine as the page names it. The name is the one td uses: the `local` line of
// its hosts file, else the host name.
async function describeHost(config) {
  const hosts = await fsp.readFile(path.join(os.homedir(), ".config", "td", "hosts"), "utf8").catch(() => "");
  return {
    name: (hosts.match(/^\s*local[ \t]+(\S.*?)\s*$/m) || [])[1] || os.hostname().split(".")[0],
    user: os.userInfo().username,
    registerCommand: `curl -fsS http://127.0.0.1:${config.port}/api/register | sh`
  };
}

// Everything the routes need, built once per server. Tests pass their own
// data directory and a stub `runHelper` instead of the Python helper.
async function createContext(options = {}) {
  const dataDir = options.dataDir || path.join(ROOT_DIR, "data");
  const tmpDir = options.tmpDir || path.join(ROOT_DIR, "tmp");
  const config = {
    host: options.host || "127.0.0.1",
    port: Number(options.port || 0),
    rootDir: ROOT_DIR,
    publicDir: path.join(ROOT_DIR, "public"),
    clientDebugLogFile: path.join(tmpDir, "client-debug.log"),
    trustedPort: Number(options.trustedPort || 0),
    localLogin: Boolean(options.localLogin),
    tailscaleNames: options.tailscaleNames || [],
    peerUid: options.peerUid || peerUid,
    dockKeyFile: options.dockKeyFile || DOCK_KEY_FILE
  };
  const authManager = createAuthManager(options.authFile || path.join(dataDir, "auth.json"));
  const targetStore = createTargetStore(path.join(dataDir, "targets.json"));
  await targetStore.ensure();
  await authManager.ensure();

  const helperSource = options.helperSource ?? (await fsp.readFile(path.join(ROOT_DIR, "server", "remote_helper.py"), "utf8"));
  const runHelper = options.runHelper || ((target, action, payload, timeoutMs) =>
    runHelperAction(target, action, payload, { cwd: ROOT_DIR, helperSource, timeoutMs: timeoutMs || 20000 }));
  const previewAccess = createPreviewAccess({ ttlMs: options.previewAccessTtlMs });
  const isHolderActive = async (request, holder) => {
    if (holder === TAILNET_HOLDER) {
      return Boolean(config.trustedPort) && request.socket.localPort === config.trustedPort && isTrustedPeer(config, request.socket);
    }
    if (holder === "local" || holder === "tailnet-direct") {
      return directHolder(config, request) === holder && isTrustedPeer(config, request.socket);
    }
    return Boolean(holder) && isHolderSignedIn(authManager, holder);
  };

  return {
    config,
    authManager,
    describeHost: () => describeHost(config),
    // The account that runs a command on this machine, or "" when it cannot be told.
    localCommandUser: async (request) => {
      const uid = isLocalCommand(config, request) ? await config.peerUid(request.socket) : null;
      return uid === null ? "" : (options.userName || userName)(uid);
    },
    authenticate: async (request) => await tailnetIdentity(config, request) || await directIdentity(config, request) || authenticateSession(authManager, request.headers.cookie || ""),
    targetStore,
    layoutStore: createLayoutStore(path.join(dataDir, "layouts.json")),
    projectStore: createProjectStore(path.join(dataDir, "projects.json")),
    listPanes: options.listPanes || createPaneLister(path.join(ROOT_DIR, "scripts", "td")),
    roadmapPending: createRoadmapReader(runHelper),
    reportStore: createReportStore(path.join(dataDir, "reports.json")),
    inputHistoryStore: createInputHistoryStore(path.join(dataDir, "input-history.json")),
    runHelper,
    forwarder: createForwarder(),
    previewAccess,
    isHolderActive,
    // The login whose page token covers this resource, or "".
    previewResourceHolder: async (request, requestUrl) => {
      const resource = proxiedResourceFromRequest(requestUrl);
      const holder = resource ? previewAccess.verifyToken(resource.accessToken, resource.targetId, resource.url) : "";
      return holder && await isHolderActive(request, holder) ? holder : "";
    },
    uploadStore: createUploadStore(),
    harbor: createHarbor({ dataDir, tdPath: path.join(ROOT_DIR, "scripts", "td"), runTd: options.runTd }),
    screenCache: createScreenCache(),
    scrollOffsets: new Map(),
    watcherRegistry: new WatcherRegistry()
  };
}

async function createApp(options = {}) {
  const context = await createContext(options);
  const handleApi = createApiHandler(context);
  const serveStaticFile = createStaticServer(context.config.publicDir);

  const handleRequest = async (request, response) => {
    const requestUrl = new URL(request.url, `http://${request.headers.host}`);
    // /p/ carries proxied Browser resources (see server/url_proxy.js); /harbor
    // is the guest-agent API (server/routes/harbor.js).
    const harborPath = requestUrl.pathname === "/harbor" || requestUrl.pathname.startsWith("/harbor/");
    if (requestUrl.pathname.startsWith("/api/") || requestUrl.pathname.startsWith("/p/") || harborPath) {
      await handleApi(request, response, requestUrl);
      return;
    }
    // view.html makes the target fetch the page it names. When another site's
    // link led here, it asks first.
    if (requestUrl.pathname === "/view.html" && !requestUrl.searchParams.has("ask")
      && (["cross-site", "same-site"].includes(request.headers["sec-fetch-site"])
        || (directHolder(context.config, request) && !isOwnPage(request)))) {
      requestUrl.searchParams.set("ask", "1");
      response.writeHead(302, { Location: `/view.html${requestUrl.search}`, "Cache-Control": "no-store" });
      response.end();
      return;
    }
    await serveStaticFile(request, requestUrl.pathname, response);
  };
  // WebSockets of services shown in the Browser; the dock has none of its own.
  const handleUpgrade = async (request, socket, head) => {
    // Node hands the socket over without a listener; a client that resets the
    // connection would otherwise end the whole process.
    socket.on("error", () => socket.destroy());
    try {
      const requestUrl = new URL(request.url, "http://dock");
      const resource = proxiedResourceFromRequest(requestUrl);
      const holder = resource && isForwardable(resource.url) && await context.previewResourceHolder(request, requestUrl);
      if (!holder) {
        throw new Error("Not a service of a page the dock opened.");
      }
      const target = await context.targetStore.resolve({ targetId: resource.targetId });
      context.forwarder.forwardUpgrade(target, request, socket, head, resource.url);
      const recheck = setInterval(async () => {
        if (socket.destroyed) {
          clearInterval(recheck);
        } else if (!(await context.isHolderActive(request, holder).catch(() => true))) {
          socket.destroy();
        }
      }, options.upgradeRecheckMs || UPGRADE_RECHECK_MS);
      recheck.unref();
      socket.on("close", () => clearInterval(recheck));
    } catch (error) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
  };
  const server = http.createServer(handleRequest).on("upgrade", handleUpgrade);
  const trustedServer = context.config.trustedPort ? http.createServer(handleRequest).on("upgrade", handleUpgrade) : null;

  function listen() {
    if (trustedServer) {
      trustedServer.listen(context.config.trustedPort, "127.0.0.1");
    }
    return new Promise((resolve) => {
      server.listen(context.config.port, context.config.host, () => {
        context.config.port = server.address().port;
        context.harbor.resume().catch((error) => console.error("Harbor resume:", error));
        resolve(server.address());
      });
    });
  }

  function close() {
    context.watcherRegistry.closeAll();
    context.forwarder.close();
    trustedServer?.close();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, context, listen, close };
}

module.exports = { createApp, createContext };
