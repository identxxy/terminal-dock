// A Browser page in a tab of its own. The address names the target and the page,
// so the tab can be bookmarked and its own back, forward and reload work; every
// load gets a new token. The page runs in the same sandbox as in the drawer.
(function () {
  const { createPreviewResourceUrl, openPageTab, pageTabUrl } = window.KRDBrowserUtils;
  const element = (id) => document.getElementById(id);
  const frame = element("frame");
  let current = { targetId: "", url: "" };
  let loads = 0;

  function showNote(text, button, action) {
    frame.hidden = true;
    element("note").hidden = false;
    element("noteText").textContent = text;
    element("noteUrl").textContent = current.url;
    element("noteBtn").textContent = button;
    element("noteBtn").onclick = action;
  }

  async function load() {
    const serial = ++loads;
    const params = new URLSearchParams(window.location.search);
    current = { targetId: params.get("target") || "", url: params.get("url") || "" };
    document.title = decodeURIComponent(current.url.split(/[?#]/)[0].split("/").filter(Boolean).pop() || "Terminal Dock");
    // The server adds `ask` when another site's link led here (see app.js).
    if (params.has("ask")) {
      showNote("Another site wants to open this page through your terminal's host:", "Open", () => {
        history.replaceState(null, "", pageTabUrl(current.url, current.targetId));
        load();
      });
      return;
    }
    const query = new URLSearchParams({ targetId: current.targetId, url: current.url });
    const response = await fetch(`/api/url-access-token?${query}`);
    const data = await response.json().catch(() => ({}));
    if (serial !== loads) {
      return;
    }
    if (response.status === 401) {
      showNote("Sign in to Terminal Dock in this browser, then try again.", "Sign in", () => window.open("/", "_blank"));
      window.addEventListener("focus", load, { once: true });
      return;
    }
    if (!response.ok) {
      showNote(data.error || `The dock answered ${response.status}.`, "Try again", load);
      return;
    }
    element("note").hidden = true;
    frame.hidden = false;
    // replace() keeps the frame's pages out of the tab's history.
    frame.contentWindow.location.replace(createPreviewResourceUrl(current.url, current.targetId, data.accessToken));
  }

  function record(url, title) {
    return fetch("/api/reports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: current.targetId, url, title: title || "" })
    });
  }

  window.addEventListener("message", (event) => {
    const message = event.data || {};
    if (event.source !== frame.contentWindow || message.source !== "kitty-remote-deck-browser" || !/^(https?|file):/.test(message.url || "")) {
      return;
    }
    if (message.type === "browser:open") {
      openPageTab(message.url, current.targetId, message.window);
    } else if (message.type === "browser:navigate") {
      const next = pageTabUrl(message.url, current.targetId);
      if (next.startsWith("/view.html")) {
        history.pushState(null, "", next);
        load();
      } else {
        window.location.assign(next);
      }
    } else if (message.type === "browser:loaded" || message.type === "browser:title") {
      if (message.title) {
        document.title = message.title;
      }
      // A redirect: the address follows, the fragment stays.
      const shown = current.url.split("#")[0];
      if (message.url.split("#")[0] !== shown) {
        current.url = message.url;
        history.replaceState(null, "", pageTabUrl(message.url, current.targetId));
      }
      record(message.url, message.title).catch(() => {});
    }
  });
  window.addEventListener("popstate", load);
  load();
})();
