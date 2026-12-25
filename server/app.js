const http = require("http");
const fsp = require("fs").promises;
const path = require("path");
const { URL } = require("url");
const { authenticateSession, createAuthManager } = require("./auth");
const { runHelperAction } = require("./helper_runner");
const { WatcherRegistry } = require("./tmux_watcher");
const { createLayoutStore } = require("./layouts");
const { createReportStore } = require("./reports");
const { createInputHistoryStore } = require("./input_history");
const { createTargetStore } = require("./targets");
const { createScreenCache } = require("./screen_cache");
const { createPreviewAccess } = require("./preview_access");
const { proxiedResourceFromRequest } = require("./browser_resources");
const { createStaticServer } = require("./static_files");
const { createApiHandler } = require("./routes");
const { createUploadStore } = require("./image_upload");
const { createHarbor } = require("./harbor");
const { createPaneLister, createProjectStore, createRoadmapReader } = require("./projects");

const ROOT_DIR = path.resolve(__dirname, "..");

// True when another site's page (or a sandboxed frame, whose origin is opaque)
// made the request. Browsers without Sec-Fetch-Site still send Origin on POST and CORS.
function isCrossSiteRequest(request) {
  const site = request.headers["sec-fetch-site"];
  if (site) {
    return site !== "same-origin" && site !== "none";
  }
  const origin = request.headers.origin;
  return Boolean(origin) && origin.replace(/^https?:\/\//, "") !== request.headers.host;
}

// Requests on the trusted port come only through `tailscale serve`, which sets
// Tailscale-User-Login after authenticating the tailnet peer. They skip the device token.
// The login names the device, not the page, so cross-site requests do not get it:
// unlike the SameSite session cookie, it is attached to them too.
function tailnetIdentity(config, request) {
  const login = request.headers["tailscale-user-login"];
  if (!config.trustedPort || request.socket.localPort !== config.trustedPort || !login || isCrossSiteRequest(request)) {
    return null;
  }
  return { device: { id: "tailnet", label: `tailnet: ${login}` } };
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
    trustedPort: Number(options.trustedPort || 0)
  };
  const authManager = createAuthManager(options.authFile || path.join(dataDir, "auth.json"));
  const targetStore = createTargetStore(path.join(dataDir, "targets.json"));
  await targetStore.ensure();
  await authManager.ensure();

  const helperSource = options.helperSource ?? (await fsp.readFile(path.join(ROOT_DIR, "server", "remote_helper.py"), "utf8"));
  const runHelper = options.runHelper || ((target, action, payload, timeoutMs) =>
    runHelperAction(target, action, payload, { cwd: ROOT_DIR, helperSource, timeoutMs: timeoutMs || 20000 }));
  const previewAccess = createPreviewAccess({ ttlMs: options.previewAccessTtlMs });

  return {
    config,
    authManager,
    authenticate: (request) => tailnetIdentity(config, request) || authenticateSession(authManager, request.headers.cookie || ""),
    targetStore,
    layoutStore: createLayoutStore(path.join(dataDir, "layouts.json")),
    projectStore: createProjectStore(path.join(dataDir, "projects.json")),
    listPanes: options.listPanes || createPaneLister(path.join(ROOT_DIR, "scripts", "td")),
    roadmapPending: createRoadmapReader(runHelper),
    reportStore: createReportStore(path.join(dataDir, "reports.json")),
    inputHistoryStore: createInputHistoryStore(path.join(dataDir, "input-history.json")),
    runHelper,
    previewAccess,
    hasPreviewResourceAccess: (requestUrl) => {
      const resource = proxiedResourceFromRequest(requestUrl);
      return Boolean(resource) && previewAccess.verifyToken(resource.accessToken, resource.targetId, resource.url);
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
    await serveStaticFile(request, requestUrl.pathname, response);
  };
  const server = http.createServer(handleRequest);
  const trustedServer = context.config.trustedPort ? http.createServer(handleRequest) : null;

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
    trustedServer?.close();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, context, listen, close };
}

module.exports = { createApp, createContext };
