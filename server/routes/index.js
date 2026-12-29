const { sendJson } = require("../http_utils");

// A route is { method, path | match(requestUrl), auth, handler }. `auth` is
// "none" (login endpoints), "session" (device cookie) or "resource" (session
// cookie or a signed preview access token for Browser frame resources) or
// "token" (that token only: another site's page can make the browser send the
// cookie, but it cannot know the token).
// Handlers get (context, request, response, requestUrl) and send the response.
function collectRoutes(context) {
  return [
    ...require("./system")(context),
    ...require("./auth")(context),
    ...require("./targets")(context),
    ...require("./users")(context),
    ...require("./stores")(context),
    ...require("./browser")(context),
    ...require("./panes")(context),
    ...require("./harbor")(context),
    ...require("./projects")(context)
  ];
}

function routeMatches(route, request, requestUrl) {
  if (route.method !== request.method) {
    return false;
  }
  return route.path ? route.path === requestUrl.pathname : route.match(requestUrl);
}

function createApiHandler(context) {
  const routes = collectRoutes(context);

  return async function handleApi(request, response, requestUrl) {
    try {
      const route = routes.find((candidate) => routeMatches(candidate, request, requestUrl));
      if (!route) {
        sendJson(response, 404, { error: "API route not found." });
        return;
      }
      if (route.auth !== "none") {
        const resourceAccess = route.auth !== "session" && await context.previewResourceHolder(request, requestUrl);
        if (!resourceAccess && (route.auth === "token" || !(await context.authenticate(request)))) {
          sendJson(response, 401, { error: "Authentication required." });
          return;
        }
      }
      await route.handler(context, request, response, requestUrl);
    } catch (error) {
      const statusCode = error.statusCode || (error.message === "Invalid device token." ? 401 : 400);
      sendJson(response, statusCode, {
        error: error.message || "Unexpected error.",
        ...(error.layout ? { layout: error.layout } : {}),
        ...(error.received !== undefined ? { received: error.received } : {})
      });
    }
  };
}

module.exports = { collectRoutes, createApiHandler };
