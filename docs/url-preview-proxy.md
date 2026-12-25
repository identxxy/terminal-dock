# Embedded Browser

Terminal Dock turns `http://`, `https://`, and `file://` URLs in terminal output into links, and opens them in the embedded Browser on the right without leaving the terminal. The Browser is also a view of its own: the bottom button of the activity bar lists the pages opened so far (`Reports`) and has an address field for paths and URLs. The list is stored on the server (`data/reports.json`), so a report written by an agent on the desk shows up on the iPad.

## User Flow

1. Select a target. Browser fetches happen through it: Local targets read the server machine, SSH targets stream the helper to the remote host.
2. Click a URL in the terminal, enter a path or URL in the Browser view (`/tmp/report.html`, `~/reports/` style paths become `file://` URLs on the target), or pick a report from the list.
3. The Browser drawer embeds the page. In-page links and GET forms navigate inside the drawer; back/forward and the history menu move through what was opened from the same root.
4. A directory path shows a file listing (folders first) whose entries open in the drawer.
5. Pin the drawer to keep it as a fixed column; unpinned drawers close when the rest of the workbench is used, except the Browser view itself. The globe in the pane toolbar reopens the last page.
6. `↗` in the drawer head opens the page in a tab of its own; Ctrl/Cmd or middle click does that for any page link, Shift opens a window. `view.html?target=<id>&url=<page>` gets a new token on every load, holds the page in the same sandbox, and turns the links pressed in it into its own history. Public pages open at their own address. When `Sec-Fetch-Site` says that another site led to `view.html`, it shows the address and asks first.
7. Each loaded page records itself in `Reports` with its title; entries can be pinned to the top or removed.

Address bar input is normalized before loading:

- `https://example.com/report.html` stays unchanged.
- `example.com/report.html` becomes `https://example.com/report.html`.
- `localhost:8080/report.html` becomes `https://localhost:8080/report.html`.
- `/tmp/report.html` becomes `file:///tmp/report.html` on the selected target.

## Proxy URLs

Pages load from same-origin proxy URLs shaped like paths:

```text
/p/<targetId>/<access token>/<scheme>/<host or ->/<path>?<query>
```

For example `file:///tmp/report/index.html` on target `mc-tmux` becomes `/p/mc-tmux/<token>/file/-/tmp/report/index.html`. Because the proxy URL mirrors the target URL's path, every relative reference resolves in the browser on its own: `data.json` requested from that page lands on `/p/mc-tmux/<token>/file/-/tmp/report/data.json`, whether it comes from markup, a stylesheet, `fetch()`, `XMLHttpRequest`, an ES module `import`, a web worker script, `srcset` or an element created at runtime. The older `/api/url-resource?targetId=&url=` form is still served for history entries that predate the path form; with `download=1` it returns the resource as the target serves it (no rewriting, no bridge script) under an attachment disposition, which is what the drawer's download button links to.

`server/url_proxy.js` still rewrites HTML and CSS for the references the browser cannot resolve on its own: absolute target URLs (`file:///...`, `http://localhost:8080/...`), root-relative paths (`/assets/x.css`) and CSS `@import` strings. The page also receives a bridge script, injected first in `<head>`, that:

- reroutes runtime `fetch()`, `XMLHttpRequest` and `EventSource` calls whose URL is an absolute target URL or a root-relative path;
- rewrites `src`/`href`/`poster`/`data` attributes on elements added or changed after load (`img.src = "file:///..."`);
- intercepts link clicks and GET form submits so the drawer, the address bar and the history stay in sync;
- reports the page's title to the Reports list, including titles set later by script.

Which host fetches a resource:

- `file://` always goes through the target.
- `http(s)://` goes through the target when the host is private (loopback, RFC 1918, link-local, CGNAT and Tailscale ranges, ULA IPv6, bare hostnames, `.local`, `.lan`, `.internal`, `.home.arpa`, `.ts.net`) or the same host the document came from.
- Other `http(s)://` hosts, typically CDNs such as `cdn.jsdelivr.net` or `cdn.plot.ly`, are loaded directly by the viewing browser. A report on a GPU box without internet access still renders if the iPad has internet; a report that needs a private service on that box goes through the box.

## Services

`http://` on a private host is a service on the target: Jupyter, viser, TensorBoard, a dev server. `server/http_forward.js` passes these requests to the target's port as they are instead of using the Python helper: every method, streamed, WebSocket upgrades included. A Local target is a TCP connection from the server; an SSH target is `ssh -W host:port`, so `ControlMaster` in `~/.ssh/config` makes it much faster. Nothing has to be configured, and it works through any tunnel that carries the dock.

- Towards the service, the dock's cookie, `Tailscale-*`, `Cf-*`, `X-Forwarded-*`, `Sec-Fetch-*` and `Referer` headers are dropped, `Host` is the service's, and an `Origin` becomes the service's own.
- Its cookies stay in the dock, per target and origin, until the dock restarts. They are shared by all of the user's devices.
- Its `X-Frame-Options` and `Content-Security-Policy` are replaced by the sandbox.
- Everything except GET, and every WebSocket, needs the page's token; the device cookie is not enough, because another site can make the browser send it.
- Inside the sandbox the bridge script maps `location.origin` URLs to the service, reroutes `WebSocket`, `Worker` and `window.open`, starts workers through `data:` URLs, and provides `localStorage`/`sessionStorage` that last as long as the page.

`https://` pages and public hosts still go through the helper, GET only.

## Files and pages

The proxy serves HTML, CSS, JavaScript, JSON, images, fonts and media (with byte-range requests for playback and seeking). Proxied subresources carry `crossorigin="anonymous"` because the sandboxed frame has an opaque origin.

## Access Tokens

The frame is sandboxed without `allow-same-origin`, so its requests do not carry the device cookie. `/api/url-access-token` issues a signed token scoped to the target and to a file's directory (`KRD_PREVIEW_ACCESS_TTL_MS`, default two hours) or a site's whole origin (a day). The token belongs to the login it was issued to: signing out, revoking the device or signing in again with its token ends it at once, and open WebSockets within 15 seconds. One issued to a tailnet login works on the tailnet port only. The token travels in the proxy path, so every relative resource is authorized automatically. Resources outside that directory (`../shared/lib.js`) need the device cookie and are refused from inside the frame. Navigating to another page issues a new token for that page's directory.

## Security Model

```html
sandbox="allow-downloads allow-forms allow-modals allow-pointer-lock allow-popups allow-presentation allow-scripts"
```

Proxied pages run with an opaque origin: they cannot read the parent app, its cookies or `localStorage`. Scripts, inline or external, do run. The bridge communicates over `postMessage`; the parent accepts messages only from its own frame and routes every navigation back through the proxy. `meta http-equiv="refresh"` is stripped.

Every proxied response repeats this sandbox in a `Content-Security-Policy` header. A proxy URL opened outside the drawer (in its own tab, or by a link from another site) passes the device check on its own, and without the header its scripts would run as the dock's origin with the whole API.

## Limits

- `file://`, `http://`, and `https://` only.
- Large non-local responses are capped in `server/remote_helper.py` (10 MB documents, 8 MB resources).
- IndexedDB, service workers and shared workers are unavailable to proxied pages (opaque origin); storage does not survive a reload.
- Pages that compute absolute URLs for a public host and expect the target to fetch them (for example a public hostname only resolvable inside the target's network) load directly from the viewer instead.

## Relevant Files

- `public/app/browser.js`: terminal URL linkification, Browser view and Reports list, address bar, history, pin state, iframe messages.
- `public/index.html`: Browser view in the sidebar and the right-side drawer.
- `public/view.html`, `public/view.js`: a page in a tab of its own.
- `server/http_forward.js`: requests and WebSockets of services on the target.
- `server/routes/browser.js`: `/p/...` and `/api/url-resource` routes, access tokens, `/api/reports` routes.
- `server/url_proxy.js`: proxy URL form, host heuristic, HTML/CSS rewriting, bridge script.
- `server/reports.js`: the Reports store.
- `server/remote_helper.py`: target-side fetching and directory listings.
- `tests/http_forward.test.mjs`, `tests/url_proxy.test.mjs`, `tests/url_relay.test.mjs`, `tests/reports.test.mjs`.
