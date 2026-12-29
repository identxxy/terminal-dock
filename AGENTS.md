# AGENTS.md

This project is Terminal Dock, a local web app that drives the tmux servers of a machine from a browser: one dock per machine, for all its users who register.

## Project root

Work from the repository root:

```text
terminal-dock
```

## Quick start

```bash
npm start
```

Then open:

```text
http://localhost:3040
```

## Architecture map (read this first)

One Node process, no build step, no runtime dependencies. Three layers:

1. **Python helper** `server/remote_helper.py`: the only code that touches a terminal. It is one file because the server streams it to the target over `python3 -` (locally or through `ssh`), one process per action, JSON in/out. `PAYLOAD["backend"]` picks an action table from `BACKENDS` at the bottom of the file; `SHARED_ACTIONS` (URL fetches) work on any host. Every backend answers the same action names (`list_sessions`, `get_screen`, `scroll_window`, `send_text`, `send_key`, `create_panel`, `close_panel`, ...) with the same result shapes; tmux additionally has `describe_window`, `resize_window`, `toggle_zoom`. The session tree has three levels, named `osWindow` > `tab` > `window` in the protocol and session > window > pane in tmux and the UI (`labels`).
2. **Node server** (`server.js` is a 30-line entry; everything is under `server/`):
   - `server/app.js`: `createApp(options)` builds the context (stores, auth, `runHelper`, caches) and the HTTP server. Tests pass `dataDir` and a stub `runHelper` to run the real API without Python.
   - `server/routes/index.js`: the route table. A route is `{ method, path | match(url), auth, handler(ctx, req, res, url) }`; `auth` is `none`, `session` (device cookie), `resource` (cookie or a signed preview token) or `token` (that token only). Add an endpoint by adding a route to the matching file: `system`, `auth`, `targets`, `stores` (reports, layouts), `browser` (preview proxy), `panes` (everything that runs a helper action; `paneAction()` is the one-liner form).
   - `host.js`: the dock's name and machine; `static_files.js` puts the name for `{{name}}` in `index.html` and the manifest.
   - Stores: `targets.js`, `layouts.js`, `reports.js` (JSON files under `data/`, serialized writes), `auth.js` (device tokens, session cookies).
   - Terminal plumbing: `helper_runner.js` (spawn the helper locally or over ssh), `tmux_watcher.js` (control-mode clients that feed `GET /api/events`), `events.js` (the SSE handler), `screen_cache.js` (line deltas for `/api/screen?since=`).
   - Browser proxy: `url_proxy.js` (HTML/CSS rewriting, `/p/<target>/<token>/...` paths), `preview_access.js` (signed tokens, byte ranges), `browser_resources.js` (serving fetched or local files), `http_forward.js` (services on the target's ports, WebSockets included).
   - `http_utils.js` (send*/parse* helpers), `static_files.js`, `response_encoding.js` (gzip, ETag), `image_upload.js`.
3. **Browser client** `public/`: classic scripts sharing one global scope, no bundler. `index.html` loads `modules/*.js` (pure helpers, each a `window.KRD*` object that is also `require()`-able from tests) and then `app/*.js` in order; `app/core.js` holds constants, `state`, `elements` and the helpers everything uses, `app/main.js` wires events (`bind<Domain>Events()` per file) and runs `init()`. The other files are one domain each: `debug`, `preferences`, `mobile`, `shell`, `browser`, `screen`, `composer`, `targets`, `sessions`, `views` (split views), `chat` (the conversation view over a terminal output), `layouts`, `live` (SSE + polling). `tests/app_source.test.mjs` fails on a duplicate top-level name across files and on a load-order mistake in `index.html`.

Extension points, in the order they are likely to be needed:

- **New terminal backend**: the contract is `server/backend_contract.js` (rendered as `docs/backend-protocol.md`); `mock` in `remote_helper.py` is the reference implementation and `tests/backend_contract.test.mjs` runs every action against it. A backend is a new action table in `remote_helper.py` registered in `BACKENDS`, plus `normalizeBackend()` in `server/helper_runner.js`; its `list_sessions` brings the `labels` the UI uses. Live updates (`/api/events`) are tmux-only; other backends poll. Run the contract test against the new table before anything else.
- **New API endpoint**: one route object in `server/routes/*.js`; the context gives it `targetStore`, `runHelper`, the stores and caches. Cover it in `tests/api.test.mjs` with the stub helper.
- **New sidebar view or page section**: markup in `index.html`, a `show<View>Btn` in the activity bar, the view name in `SIDEBAR_VIEW_SET`/`MOBILE_SCREEN_SET`, rendering in a new `app/<view>.js` with its own `bind<View>Events()` called from `attachEvents()` in `app/main.js`, and a `<script>` tag after `core.js`.
- **Terminal text rendering**: `modules/ansi-utils.js` (SGR to spans) and `modules/terminal-lines.js` (one block per line, incremental redraw); `renderTerminalText()` in `app/screen.js` is the hook between them and the output element.
- **Chat view**: `get_conversation*` in `remote_helper.py` turns Claude Code's session file into items (skip what is not recognised), `modules/conversation.js` merges pages and groups tool calls, `modules/markdown.js` renders untrusted text (escape everything; `tests/markdown.test.mjs` holds the hostile cases), `app/chat.js` draws one `ChatPanel` per output element. `activeExtent()` answers `chat` while it is shown.
- **Pure logic** belongs in `public/modules/` or `server/` with a unit test; `app/*.js` should stay DOM/state glue.

Conventions that matter:

- tmux ids start at 0 (`%0`, `@0`, `$0`): test pane ids with `hasSelectedWindow()` / `!== null`, never for truthiness.
- Browser-storage keys, the `KRD_*` environment variables, the `krd_` token prefix and the `kitty-remote-deck-browser` postMessage source keep their pre-1.0 names on purpose; renaming them signs every device out.
- `index.html` cache keys (`?v=`) must change whenever a script or stylesheet changes, or phones keep the old file.
- `data/` is gitignored and holds secrets (token hashes). Never copy it into scratch environments; create scratch tokens with `scripts/auth-admin.js` against a scratch `KRD_AUTH_FILE`.
- Never send keys into a pane you do not own; UI checks run against a throwaway tmux session (`scripts/ui-smoke.mjs`, `DECK_SESSION`) or against a `mock` target (`DECK_TARGET=mock DECK_SESSION=mock`), which needs no terminal at all.

## Expected workflow

1. Start the local server from this directory.
2. A new dock shows the tmux of the account it runs as; the machine's other users add themselves with `td register` (`server/routes/users.js`).
3. Local targets call the Python helper directly; SSH targets stream the helper to the target host.
   Each target also has a `backend` (`tmux`, or `mock` for tests). tmux pane ids start at `%0`, so ids must be checked with `hasSelectedWindow()` / `!== null`, never for truthiness.
4. `Enter` in the composer:
   - sends text if the textbox has content
   - sends `Enter` if the textbox is empty
5. `Shift+Enter` inserts a newline in the composer. Arrow keys and `Esc` on an empty composer are sent to the pane (`getPassthroughKeyOnKeydown` in `composer-utils.js`).
6. Terminal `http://`, `https://`, and `file://` URLs are clickable and open in the right-side Browser drawer. Browser address input, forward/back history, in-frame links, and GET forms are fetched through the active target and proxied through `/api/url-resource`.

## Verification

Useful checks:

```bash
npm test                      # unit tests + the HTTP API with a stub helper
for f in server.js server/*.js server/routes/*.js public/app/*.js; do node --check "$f"; done
python3 -m py_compile server/remote_helper.py
npm run smoke:ui              # real Chrome against a running deck; see README
```

Useful API smoke test:

```bash
curl http://localhost:3040/api/health
```

## Deploy / sync

Sync to the remote playground directory with:

```bash
rsync -av --exclude data --exclude tmp ./ user@example-host:/path/to/terminal-dock/
```

If you want saved local targets or logs copied too, remove the excludes deliberately.
