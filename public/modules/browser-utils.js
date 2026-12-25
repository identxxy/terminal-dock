(function attachBrowserUtils(global) {
  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttribute(text) {
    return escapeHtml(text).replace(/'/g, "&#39;");
  }

  function trimUrlPunctuation(url) {
    let clean = url;
    let trailing = "";

    while (/[.,;!?)]$/.test(clean)) {
      trailing = clean.slice(-1) + trailing;
      clean = clean.slice(0, -1);
    }

    return { clean, trailing };
  }

  function linkifyTerminalText(text) {
    const pattern = /\b(?:https?:\/\/|file:\/\/)[^\s<>"']+/gi;
    let cursor = 0;
    let html = "";

    for (const match of String(text).matchAll(pattern)) {
      const rawUrl = match[0];
      const start = match.index || 0;
      const { clean, trailing } = trimUrlPunctuation(rawUrl);

      html += escapeHtml(String(text).slice(cursor, start));
      html += `<a class="terminal-link" href="${escapeAttribute(clean)}" data-preview-url="${escapeAttribute(clean)}">${escapeHtml(clean)}</a>`;
      html += escapeHtml(trailing);
      cursor = start + rawUrl.length;
    }

    html += escapeHtml(String(text).slice(cursor));
    return html;
  }

  // Mirrors server/url_proxy.js createProxyUrl: the path form when a token is
  // in hand, so the page's relative references resolve under the proxy path.
  function createPreviewResourceUrl(url, targetId, accessToken = "") {
    if (accessToken) {
      const parsed = new URL(url);
      const scheme = parsed.protocol.replace(/:$/, "");
      return `/p/${encodeURIComponent(targetId)}/${accessToken}/${scheme}/${parsed.host || "-"}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }

    const params = new URLSearchParams({
      targetId,
      url
    });

    return `/api/url-resource?${params.toString()}`;
  }

  function normalizeBrowserUrl(rawUrl) {
    const value = String(rawUrl || "").trim();

    if (!value) {
      throw new Error("URL is empty.");
    }

    const schemeMatch = value.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (schemeMatch) {
      if (/^[A-Za-z0-9.-]+:\d+(?:[/?#].*)?$/.test(value)) {
        return new URL(`https://${value}`).href;
      }

      const parsed = new URL(value);
      if (!["http:", "https:", "file:"].includes(parsed.protocol)) {
        throw new Error("Only http://, https://, and file:// URLs are supported.");
      }
      return parsed.href;
    }

    if (value.startsWith("/")) {
      return new URL(`file://${value}`).href;
    }

    return new URL(`https://${value}`).href;
  }

  // Hosts the viewer's browser cannot reach on its own, so the target fetches
  // them: loopback, RFC 1918, link-local, CGNAT/Tailscale, ULA IPv6, bare
  // hostnames and the usual private suffixes. Self-contained: url_proxy.js also
  // puts its source into proxied pages.
  function isPrivateHost(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!host || host === "localhost" || host === "0.0.0.0" || host === "::1") {
      return true;
    }
    if ([".local", ".localhost", ".lan", ".internal", ".home.arpa", ".ts.net", ".localdomain"].some((suffix) => host.endsWith(suffix))) {
      return true;
    }
    if (!host.includes(".") && !host.includes(":")) {
      return true;
    }
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
      const [a, b] = [Number(v4[1]), Number(v4[2])];
      return (
        a === 10 ||
        a === 127 ||
        (a === 192 && b === 168) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 169 && b === 254) ||
        (a === 100 && b >= 64 && b <= 127)
      );
    }
    return host.includes(":") && /^(fc|fd|fe[89ab])/i.test(host);
  }

  // The address of a page in a tab of its own: view.html for what only the
  // target can read, a public page's own URL otherwise.
  function pageTabUrl(url, targetId) {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:" && !isPrivateHost(parsed.hostname)) {
      return parsed.href;
    }
    return `/view.html?${new URLSearchParams({ target: targetId, url: parsed.href })}`;
  }

  // False when the browser blocked the pop-up. The new page gets no handle on this one.
  function openPageTab(url, targetId, asWindow = false) {
    const opened = global.open(pageTabUrl(url, targetId), "_blank", asWindow ? "popup,width=1200,height=860" : "");
    if (opened) {
      opened.opener = null;
    }
    return Boolean(opened);
  }

  const api = {
    createPreviewResourceUrl,
    escapeAttribute,
    escapeHtml,
    isPrivateHost,
    linkifyTerminalText,
    normalizeBrowserUrl,
    openPageTab,
    pageTabUrl,
    trimUrlPunctuation
  };

  global.KRDBrowserUtils = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
