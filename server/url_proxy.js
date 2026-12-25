// Rewrites proxied HTML/CSS so every reference keeps going through the deck,
// and builds the bridge script that keeps runtime requests on the same path.
//
// Proxy URLs are path-shaped so that relative references resolve in the
// browser without any rewriting at all:
//   /p/<targetId>/<access>/<scheme>/<host or ->/<path>?<query>
// A page at /p/t/tok/file/-/tmp/report/index.html that asks for "data.json"
// lands on /p/t/tok/file/-/tmp/report/data.json, whether the reference comes
// from markup, CSS, fetch(), an ES module import or a dynamically created
// element. The older query form (/api/url-resource?targetId=&url=) is still
// served for history entries that predate the path form.
const { isPrivateHost } = require("../public/modules/browser-utils");

const PROXY_PATH = "/api/url-resource";
const PROXY_PREFIX = "/p/";
const REWRITABLE_ATTRS = new Set([
  "action",
  "data",
  "href",
  "poster",
  "src",
  "xlink:href"
]);

function htmlEscapeAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function scriptJson(value) {
  return JSON.stringify(String(value || ""))
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isProxyableScheme(url) {
  return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "file:";
}

// file:// always goes through the target. http(s) goes through the target when
// the host is private or the same host the document came from; public hosts
// (CDNs) are loaded directly by the viewer's browser.
function shouldProxyUrl(resourceUrl, documentUrl = "") {
  let resource;
  try {
    resource = new URL(resourceUrl);
  } catch (error) {
    return false;
  }
  if (resource.protocol === "file:") {
    return true;
  }
  if (resource.protocol !== "http:" && resource.protocol !== "https:") {
    return false;
  }
  if (isPrivateHost(resource.hostname)) {
    return true;
  }
  try {
    const document = new URL(documentUrl);
    if ((document.protocol === "http:" || document.protocol === "https:") && document.hostname.toLowerCase() === resource.hostname.toLowerCase()) {
      return true;
    }
  } catch (error) {
    // No document context: only private hosts are proxied.
  }
  return false;
}

function createProxyUrl(resourceUrl, targetId, accessToken = "") {
  if (!accessToken) {
    const params = new URLSearchParams({
      targetId: String(targetId || ""),
      url: String(resourceUrl || "")
    });
    return `${PROXY_PATH}?${params.toString()}`;
  }
  const parsed = new URL(resourceUrl);
  const scheme = parsed.protocol.replace(/:$/, "");
  return `${PROXY_PREFIX}${encodeURIComponent(String(targetId || ""))}/${accessToken}/${scheme}/${parsed.host || "-"}${parsed.pathname}${parsed.search}`;
}

function proxyPrefixFor(targetId, accessToken) {
  return `${PROXY_PREFIX}${encodeURIComponent(String(targetId || ""))}/${accessToken || "-"}`;
}

// Inverse of createProxyUrl for the path form. Returns null for other paths.
function parseProxyPath(pathname, search = "") {
  const match = String(pathname || "").match(/^\/p\/([^/]+)\/([^/]+)\/(https?|file)\/([^/]*)(\/.*)?$/);
  if (!match) {
    return null;
  }
  const host = match[4] === "-" ? "" : match[4];
  return {
    targetId: decodeURIComponent(match[1]),
    accessToken: match[2] === "-" ? "" : match[2],
    url: `${match[3]}://${host}${match[5] || "/"}${search || ""}`
  };
}

function createBrowserBridgeScript(finalUrl, targetId, accessToken = "") {
  return `<script data-krd-browser-bridge>
(function () {
  var finalUrl = ${scriptJson(finalUrl)};
  var targetId = ${scriptJson(targetId)};
  var proxyPrefix = ${scriptJson(proxyPrefixFor(targetId, accessToken))};
  var isPrivateHost = ${isPrivateHost};

  function shouldProxy(resolved) {
    if (resolved.protocol === "file:") { return true; }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") { return false; }
    if (isPrivateHost(resolved.hostname)) { return true; }
    try {
      var doc = new URL(finalUrl);
      return (doc.protocol === "http:" || doc.protocol === "https:") && doc.hostname.toLowerCase() === resolved.hostname.toLowerCase();
    } catch (error) { return false; }
  }

  function toProxyUrl(resolved) {
    return proxyPrefix + "/" + resolved.protocol.replace(/:$/, "") + "/" + (resolved.host || "-") + resolved.pathname + resolved.search + resolved.hash;
  }

  // A page that builds URLs from location.origin gets the dock's host; it means its own.
  function ownUrl(resolved) {
    if (resolved.host !== window.location.host || /^\\/p\\/|^\\/api\\/url-resource/.test(resolved.pathname)) { return resolved; }
    return new URL(resolved.pathname + resolved.search + resolved.hash, finalUrl);
  }

  // Absolute target URLs and root-relative paths need rerouting; plain
  // relative references already resolve under the proxy path.
  function reroute(value) {
    var text = String(value || "");
    if (!text || text.indexOf("/p/") === 0 || text.indexOf("${PROXY_PATH}") === 0 || text.charAt(0) === "#") { return ""; }
    var resolved;
    try {
      if (/^(https?|file):/i.test(text)) {
        resolved = ownUrl(new URL(text));
        if (resolved.host === window.location.host && resolved.pathname.indexOf("/p/") === 0) { return ""; }
      }
      else if (text.charAt(0) === "/" && text.charAt(1) !== "/") { resolved = new URL(text, finalUrl); }
      else if (text.indexOf("//") === 0) { resolved = new URL(text, finalUrl); }
      else { return ""; }
    } catch (error) { return ""; }
    return shouldProxy(resolved) ? toProxyUrl(resolved) : "";
  }

  // The deck's own proxy form, or an absolute target URL, back to the target URL.
  function toTargetUrl(href) {
    if (!href || String(href).trim().charAt(0) === "#") {
      return "";
    }
    try {
      var resolved = new URL(href, window.location.href);
      if (resolved.pathname === "${PROXY_PATH}" && resolved.searchParams.has("url")) {
        return resolved.searchParams.get("url") || "";
      }
      var pathMatch = resolved.pathname.match(/^\\/p\\/[^/]+\\/[^/]+\\/(https?|file)\\/([^/]*)(\\/.*)?$/);
      if (pathMatch) {
        return pathMatch[1] + "://" + (pathMatch[2] === "-" ? "" : pathMatch[2]) + (pathMatch[3] || "/") + resolved.search + resolved.hash;
      }
    } catch (error) {}
    try {
      var targetResolved = ownUrl(new URL(href, finalUrl));
      if (/^(https?|file):$/i.test(targetResolved.protocol)) {
        return targetResolved.href;
      }
    } catch (nestedError) {}
    return "";
  }

  function post(type, url, extra) {
    if (!url) {
      return;
    }
    var message = { source: "kitty-remote-deck-browser", type: type, targetId: targetId, url: url };
    if (extra) { for (var key in extra) { message[key] = extra[key]; } }
    window.parent.postMessage(message, "*");
  }

  // Runtime requests: fetch(), XMLHttpRequest and EventSource.
  if (window.fetch) {
    var nativeFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        if (typeof input === "string" || input instanceof URL) {
          var rerouted = reroute(String(input));
          if (rerouted) { input = rerouted; }
        } else if (input && typeof input.url === "string") {
          var reroutedRequest = reroute(input.url);
          if (reroutedRequest && !/^(GET|HEAD)$/.test(input.method)) {
            // Copying a Request turns its body into a stream, which HTTP/1.1 cannot send.
            var original = input;
            return original.blob().then(function (body) {
              return nativeFetch.call(window, reroutedRequest, Object.assign({
                method: original.method, headers: original.headers, body: body.size ? body : undefined,
                cache: original.cache, credentials: original.credentials, redirect: original.redirect, signal: original.signal
              }, init));
            });
          }
          if (reroutedRequest) { input = new Request(reroutedRequest, input); }
        }
      } catch (error) {}
      return nativeFetch.call(this, input, init);
    };
  }
  if (window.XMLHttpRequest) {
    var nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      try { var rerouted = reroute(String(url)); if (rerouted) { args[1] = rerouted; } } catch (error) {}
      return nativeOpen.apply(this, args);
    };
  }
  if (window.EventSource) {
    var NativeEventSource = window.EventSource;
    window.EventSource = function (url, init) {
      var rerouted = "";
      try { rerouted = reroute(String(url)); } catch (error) {}
      return new NativeEventSource(rerouted || url, init);
    };
    window.EventSource.prototype = NativeEventSource.prototype;
  }

  if (window.WebSocket) {
    var NativeWebSocket = window.WebSocket;
    window.WebSocket = function (url, protocols) {
      var next = String(url);
      try {
        var rerouted = reroute(new URL(next, window.location.href).href.replace(/^ws/i, "http"));
        if (rerouted) { next = window.location.origin.replace(/^http/, "ws") + rerouted; }
      } catch (error) {}
      return protocols === undefined ? new NativeWebSocket(next) : new NativeWebSocket(next, protocols);
    };
    window.WebSocket.prototype = NativeWebSocket.prototype;
    ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (name) { window.WebSocket[name] = NativeWebSocket[name]; });
  }

  // An opaque origin may not start a worker from a URL (nor, in Chrome, a module
  // worker from a blob), but it may from a data: URL that loads the script.
  if (window.Worker) {
    var NativeWorker = window.Worker;
    window.Worker = function (url, options) {
      var href = new URL(String(url), document.baseURI).href;
      var isModule = Boolean(options && options.type === "module");
      var source = "";
      if (/^blob:/.test(href)) {
        if (isModule) {
          var request = new XMLHttpRequest();
          nativeOpen.call(request, "GET", href, false);
          request.send();
          source = request.responseText;
        }
      } else if (!/^data:/.test(href)) {
        href = new URL(reroute(href) || href, window.location.href).href;
        source = isModule ? "import " + JSON.stringify(href) : "importScripts(" + JSON.stringify(href) + ")";
      }
      return new NativeWorker(source ? "data:text/javascript;charset=utf-8," + encodeURIComponent(source) : href, options);
    };
    window.Worker.prototype = NativeWorker.prototype;
  }

  var nativeWindowOpen = window.open;
  window.open = function (url) {
    var args = Array.prototype.slice.call(arguments);
    var rerouted = url ? reroute(new URL(String(url), document.baseURI).href) : "";
    if (rerouted) { args[0] = rerouted; }
    return nativeWindowOpen.apply(window, args);
  };

  // Storage, cookies and changing the path throw in an opaque origin. Pages get
  // storage that lasts as long as they do, no cookies, and an unchanged address.
  function memoryStorage() {
    var items = new Map();
    var methods = {
      getItem: function (key) { return items.has(String(key)) ? items.get(String(key)) : null; },
      setItem: function (key, value) { items.set(String(key), String(value)); },
      removeItem: function (key) { items.delete(String(key)); },
      clear: function () { items.clear(); },
      key: function (index) { return Array.from(items.keys())[index] || null; }
    };
    return new Proxy(methods, {
      get: function (target, key) { return key === "length" ? items.size : key in target ? target[key] : items.get(key); },
      set: function (target, key, value) { items.set(String(key), String(value)); return true; },
      deleteProperty: function (target, key) { items.delete(String(key)); return true; },
      ownKeys: function () { return Array.from(items.keys()); },
      getOwnPropertyDescriptor: function (target, key) { return items.has(key) ? { value: items.get(key), enumerable: true, configurable: true } : undefined; }
    });
  }
  ["localStorage", "sessionStorage"].forEach(function (name) {
    try { window[name].length; } catch (error) {
      try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); } catch (nested) {}
    }
  });
  try { document.cookie; } catch (error) {
    Object.defineProperty(document, "cookie", { get: function () { return ""; }, set: function () {}, configurable: true });
  }
  ["pushState", "replaceState"].forEach(function (name) {
    var native = history[name];
    history[name] = function (data, title, url) {
      try { return native.call(history, data, title, url); } catch (error) { return native.call(history, data, title); }
    };
  });

  // Elements created or retargeted at runtime (img.src = "file:///..." or "/abs").
  // A script or image starts loading as soon as it is set, so those are caught
  // when set; the observer sees to markup.
  var watchedAttributes = ["src", "href", "poster", "data", "xlink:href"];
  function fixElement(element) {
    if (!element || element.nodeType !== 1) { return; }
    for (var i = 0; i < watchedAttributes.length; i += 1) {
      var name = watchedAttributes[i];
      if (!element.hasAttribute(name)) { continue; }
      if (name === "href" && element.tagName && element.tagName.toLowerCase() === "a") { continue; }
      var rerouted = reroute(element.getAttribute(name));
      if (rerouted) { element.setAttribute(name, rerouted); }
    }
  }
  [["HTMLScriptElement", "src"], ["HTMLImageElement", "src"], ["HTMLLinkElement", "href"]].forEach(function (entry) {
    var prototype = window[entry[0]] && window[entry[0]].prototype;
    var property = prototype && Object.getOwnPropertyDescriptor(prototype, entry[1]);
    if (!property || !property.set) { return; }
    Object.defineProperty(prototype, entry[1], {
      configurable: true,
      enumerable: property.enumerable,
      get: property.get,
      set: function (value) { property.set.call(this, reroute(value) || value); }
    });
  });
  var nativeSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    var rerouted = watchedAttributes.indexOf(String(name).toLowerCase()) >= 0 && this.tagName.toLowerCase() !== "a" ? reroute(value) : "";
    return nativeSetAttribute.call(this, name, rerouted || value);
  };
  if (window.MutationObserver) {
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i += 1) {
        var record = records[i];
        if (record.type === "attributes") { fixElement(record.target); continue; }
        for (var j = 0; j < record.addedNodes.length; j += 1) {
          var node = record.addedNodes[j];
          fixElement(node);
          if (node.querySelectorAll) {
            var nested = node.querySelectorAll("[src],[href],[poster],[data]");
            for (var k = 0; k < nested.length; k += 1) { fixElement(nested[k]); }
          }
        }
      }
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: watchedAttributes });
  }

  // Links go through the page that holds this one (the drawer or view.html),
  // which renews the token and keeps address and history. A page's own handling
  // comes first. Opened on its own, a page follows its links itself.
  var alone = window.parent === window;
  function followLink(event) {
    var link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (event.defaultPrevented || !link || link.hasAttribute("download") || (event.type === "auxclick" && event.button !== 1)) {
      return;
    }
    var url = toTargetUrl(link.getAttribute("href") || link.href);
    if (!url) {
      return;
    }
    if (alone) {
      var rerouted = reroute(link.getAttribute("href"));
      if (rerouted) { link.href = rerouted; }
      return;
    }
    event.preventDefault();
    var newTab = event.type === "auxclick" || event.ctrlKey || event.metaKey || link.target === "_blank";
    if (newTab || event.shiftKey) {
      post("browser:open", url, { window: event.shiftKey && !newTab });
      return;
    }
    post("browser:navigate", url);
  }
  window.addEventListener("click", followLink);
  window.addEventListener("auxclick", followLink);

  document.addEventListener("submit", function (event) {
    var form = event.target;
    if (alone || event.defaultPrevented || !form || !form.tagName || form.tagName.toLowerCase() !== "form") {
      return;
    }
    var method = (form.getAttribute("method") || "get").toLowerCase();
    if (method !== "get") {
      return;
    }
    var action = form.getAttribute("action") || finalUrl || window.location.href;
    var targetUrl = toTargetUrl(action);
    if (!targetUrl) {
      return;
    }
    try {
      var next = new URL(targetUrl);
      var data = new FormData(form);
      data.forEach(function (value, key) {
        next.searchParams.append(key, value);
      });
      event.preventDefault();
      post("browser:navigate", next.href);
    } catch (error) {}
  });

  var lastTitle = null;
  function postTitle(type) {
    var title = String(document.title || "").trim();
    if (type === "browser:title" && title === lastTitle) { return; }
    lastTitle = title;
    post(type, finalUrl, { title: title });
  }
  postTitle("browser:loaded");
  window.addEventListener("load", function () { postTitle("browser:title"); });
  if (window.MutationObserver) {
    new MutationObserver(function () { postTitle("browser:title"); }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  }
})();
</script>`;
}

function injectBrowserBridge(html, finalUrl, targetId, accessToken = "") {
  const script = createBrowserBridgeScript(finalUrl, targetId, accessToken);
  const value = String(html);

  // The bridge goes first in <head> so its fetch/XHR patches are in place
  // before the page's own scripts run.
  if (/<head\b[^>]*>/i.test(value)) {
    return value.replace(/<head\b[^>]*>/i, (match) => `${match}${script}`);
  }

  if (/<html\b[^>]*>/i.test(value)) {
    return value.replace(/<html\b[^>]*>/i, (match) => `${match}${script}`);
  }

  return `${script}${value}`;
}

function resolveResourceUrl(baseUrl, candidate) {
  const value = String(candidate || "").trim();

  if (!value || value.startsWith("#")) {
    return "";
  }

  if (/^(?:data|blob|mailto|tel|javascript):/i.test(value)) {
    return "";
  }

  try {
    const resolved = new URL(value, baseUrl);
    return isProxyableScheme(resolved) ? resolved.href : "";
  } catch (error) {
    return "";
  }
}

// The value an attribute or url() should carry: the proxy URL when the target
// must fetch it, the absolute URL when the viewer's browser can, or the
// original text when it is not a URL the deck handles.
function rewriteReference(rawValue, baseUrl, targetId, options = {}) {
  const resolved = resolveResourceUrl(baseUrl, rawValue);
  if (!resolved) {
    return rawValue;
  }
  const documentUrl = options.finalUrl || baseUrl;
  return shouldProxyUrl(resolved, documentUrl) ? createProxyUrl(resolved, targetId, options.accessToken) : resolved;
}

function rewriteSrcset(value, baseUrl, targetId, options = {}) {
  return String(value)
    .split(",")
    .map((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) {
        return trimmed;
      }
      const parts = trimmed.split(/\s+/);
      return [rewriteReference(parts[0], baseUrl, targetId, options), ...parts.slice(1)].join(" ");
    })
    .join(", ");
}

function rewriteCssResources(css, baseUrl, targetId, options = {}) {
  return String(css)
    .replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (match, quote, rawValue) => {
      const next = rewriteReference(rawValue, baseUrl, targetId, options);
      return next === rawValue ? match : `url("${next}")`;
    })
    // @import "x.css" / @import 'x.css' without url()
    .replace(/@import\s+(["'])([^"']+)\1/gi, (match, quote, rawValue) => {
      const next = rewriteReference(rawValue, baseUrl, targetId, options);
      return next === rawValue ? match : `@import "${next}"`;
    });
}

function rewriteStyleAttribute(value, baseUrl, targetId, options = {}) {
  return rewriteCssResources(value, baseUrl, targetId, options);
}

const START_TAG = `<[a-zA-Z](?:"[^"]*"|'[^']*'|[^'">])*>`;

function ensureAnonymousCrossoriginForProxyResources(html) {
  return String(html).replace(new RegExp(START_TAG, "g"), (tag) =>
    /^<(?:script|img|video|audio|link)\b/i.test(tag)
      && /\s(?:src|href)\s*=\s*["'](?:\/api\/url-resource\?|\/p\/)/i.test(tag)
      && !/\scrossorigin\b/i.test(tag)
      ? tag.replace(/\s*(\/?)>$/, (end, slash) => ` crossorigin="anonymous"${slash ? " /" : ""}>`)
      : tag);
}

// One start tag: its references, the CORS hint, and no meta refresh (it would
// leave the proxy).
function rewriteTag(tag, baseUrl, targetId, options) {
  if (/^<meta\b[^>]*http-equiv\s*=\s*["']?refresh\b/i.test(tag)) {
    return "";
  }
  const rewritten = tag.replace(/\s([a-zA-Z:-]+)\s*=\s*(["'])(.*?)\2/gs, (match, rawName, quote, rawValue) => {
    const name = rawName.toLowerCase();
    let nextValue = rawValue;
    if (REWRITABLE_ATTRS.has(name)) {
      nextValue = rewriteReference(rawValue, baseUrl, targetId, options);
    } else if (name === "srcset") {
      nextValue = rewriteSrcset(rawValue, baseUrl, targetId, options);
    } else if (name === "style") {
      nextValue = rewriteStyleAttribute(rawValue, baseUrl, targetId, options);
    }
    return nextValue === rawValue ? match : ` ${rawName}=${quote}${htmlEscapeAttribute(nextValue)}${quote}`;
  });
  return ensureAnonymousCrossoriginForProxyResources(rewritten);
}

const HTML_PARTS = new RegExp(`<!--[\\s\\S]*?-->|(<(script|style)\\b(?:"[^"]*"|'[^']*'|[^'">])*>)([\\s\\S]*?)(?=</\\2\\s*>)|${START_TAG}`, "gi");

// Rewrites the tags and style sheets of a page. Script text and comments stay as
// they are: a string that looks like an attribute is the script's own.
function rewriteHtmlResources(html, baseUrl, targetId, options = {}) {
  const rewritten = String(html).replace(HTML_PARTS, (part, openTag, element, text) => {
    if (openTag) {
      const body = element.toLowerCase() === "style" ? rewriteCssResources(text, baseUrl, targetId, options) : text;
      return rewriteTag(openTag, baseUrl, targetId, options) + body;
    }
    return part.startsWith("<!--") ? part : rewriteTag(part, baseUrl, targetId, options);
  });
  if (options.injectBrowserBridge === false) {
    return rewritten;
  }
  return injectBrowserBridge(rewritten, options.finalUrl || baseUrl, targetId, options.accessToken);
}

function contentTypeMainValue(contentType) {
  return String(contentType || "").split(";")[0].trim().toLowerCase();
}

function isHtmlContentType(contentType) {
  const type = contentTypeMainValue(contentType);
  return type === "text/html" || type === "application/xhtml+xml";
}

function isCssContentType(contentType) {
  return contentTypeMainValue(contentType) === "text/css";
}

function isTextLikeContentType(contentType) {
  const type = contentTypeMainValue(contentType);
  return (
    type.startsWith("text/") ||
    type === "application/javascript" ||
    type === "application/json" ||
    type === "application/xml" ||
    type === "image/svg+xml"
  );
}

module.exports = {
  PROXY_PREFIX,
  createProxyUrl,
  createBrowserBridgeScript,
  ensureAnonymousCrossoriginForProxyResources,
  isCssContentType,
  isHtmlContentType,
  isPrivateHost,
  isTextLikeContentType,
  parseProxyPath,
  resolveResourceUrl,
  rewriteCssResources,
  rewriteHtmlResources,
  shouldProxyUrl
};
