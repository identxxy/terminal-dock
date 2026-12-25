const { createProxyUrl, parseProxyPath } = require("../url_proxy");
const { parseRequestBody, sendBuffer, sendJson } = require("../http_utils");
const {
  browserResourceHeaders,
  decodeFetchedResource,
  downloadHeaders,
  proxiedResourceFromRequest,
  serveLocalFileResource,
  transformFetchedResource
} = require("../browser_resources");
const { isForwardable } = require("../http_forward");

const isProxiedPath = (requestUrl) => Boolean(parseProxyPath(requestUrl.pathname, requestUrl.search));

// The page's origin is opaque, so its own requests are cross-origin to the dock
// and the browser asks first. The answer grants nothing without the token.
const preflightRoute = {
  method: "OPTIONS",
  match: isProxiedPath,
  auth: "none",
  handler: async (ctx, request, response) => {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE",
      "Access-Control-Allow-Headers": request.headers["access-control-request-headers"] || "*",
      "Access-Control-Max-Age": "7200"
    });
    response.end();
  }
};

// Anything but GET goes to services only (see http_forward.js).
const serviceRoutes = ["HEAD", "POST", "PUT", "PATCH", "DELETE"].map((method) => ({
  method,
  match: isProxiedPath,
  auth: "token",
  handler: async (ctx, request, response, requestUrl) => {
    const { targetId, url, accessToken } = parseProxyPath(requestUrl.pathname, requestUrl.search);
    const target = await ctx.targetStore.resolve({ targetId });
    if (!isForwardable(url)) {
      throw Object.assign(new Error(`${method} works for http:// services on the target only.`), { statusCode: 405 });
    }
    await ctx.forwarder.forward(target, request, response, url, accessToken);
  }
}));

module.exports = () => [
  preflightRoute,
  ...serviceRoutes,
  {
    method: "GET",
    path: "/api/url-access-token",
    auth: "session",
    handler: async (ctx, request, response, requestUrl) => {
      const target = await ctx.targetStore.resolve({ targetId: requestUrl.searchParams.get("targetId") });
      const url = requestUrl.searchParams.get("url") || "";
      if (!url) {
        throw new Error("URL is required.");
      }
      const { holder } = await ctx.authenticate(request);
      sendJson(response, 200, ctx.previewAccess.createToken(target.id, url, holder));
    }
  },
  {
    method: "POST",
    path: "/api/url-preview",
    auth: "session",
    handler: async (ctx, request, response) => {
      const body = await parseRequestBody(request);
      const target = await ctx.targetStore.resolve(body);
      const data = await ctx.runHelper(target, "fetch_url", { url: String(body.url || "") }, 30000);
      sendJson(response, 200, {
        ...data,
        proxyUrl: createProxyUrl(data.finalUrl || data.url || String(body.url || ""), target.id)
      });
    }
  },
  {
    // /p/<target>/<token>/... and the query form /api/url-resource?url=...
    method: "GET",
    match: (requestUrl) => Boolean(proxiedResourceFromRequest(requestUrl)),
    auth: "resource",
    handler: async (ctx, request, response, requestUrl) => {
      const { targetId, url, accessToken, download } = proxiedResourceFromRequest(requestUrl);
      const target = await ctx.targetStore.resolve({ targetId });
      if (await serveLocalFileResource(request, response, target, url, accessToken, { download })) {
        return;
      }
      if (!download && isProxiedPath(requestUrl) && isForwardable(url)
        && await ctx.forwarder.forward(target, request, response, url, accessToken)) {
        return;
      }

      const rangeHeader = download ? "" : request.headers.range || "";
      const data = await ctx.runHelper(target, rangeHeader ? "fetch_url_resource" : "fetch_url", { url, range: rangeHeader }, 45000);
      const transformed = rangeHeader || download
        ? { buffer: decodeFetchedResource(data), contentType: data.contentType || "application/octet-stream" }
        : transformFetchedResource(data, target.id, accessToken);
      const headers = browserResourceHeaders(data, url, { "Accept-Ranges": data.acceptRanges || "bytes" });
      if (data.contentRange) {
        headers["Content-Range"] = data.contentRange;
      }
      if (download) {
        Object.assign(headers, downloadHeaders(data.finalUrl || url, transformed.contentType));
      }
      sendBuffer(response, Number(data.statusCode || 200), transformed.buffer, transformed.contentType, headers);
    }
  }
];
