import base64
import glob
import html
import json
import mimetypes
import os
import re
import shutil
import socket as socket_module
import stat
import subprocess
import sys
import time
from datetime import datetime, timezone
from urllib.error import HTTPError
from html import escape as html_escape
from urllib.parse import quote as urllib_quote, unquote, urlparse
from urllib.request import Request, url2pathname, urlopen


MAX_PREVIEW_BYTES = 10_000_000
MAX_RESOURCE_BYTES = 8_000_000


def respond(ok, data=None, error=None):
    payload = {"ok": ok}
    if ok:
        payload["data"] = data or {}
    else:
        payload["error"] = error or "Unknown error"
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))


def decode_payload(encoded):
    return json.loads(base64.b64decode(encoded.encode("utf-8")).decode("utf-8"))


ACTION = sys.argv[1]
PAYLOAD = decode_payload(sys.argv[2])


# A non-interactive ssh shell skips rc files, so Homebrew's tmux is not on PATH.
os.environ["PATH"] = os.pathsep.join(
    [os.environ.get("PATH") or os.defpath, "/opt/homebrew/bin", "/usr/local/bin", os.path.expanduser("~/.local/bin")]
)


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def discover_kitty_binary():
    preferred = PAYLOAD.get("kittyBinary") or "kitty"
    if os.path.isabs(preferred) and os.path.exists(preferred):
        return preferred
    if shutil.which(preferred):
        return shutil.which(preferred)
    if preferred != "kitty" and shutil.which("kitty"):
        return shutil.which("kitty")
    raise RuntimeError(f"kitty binary not found: {preferred}")


KITTY_BINARY_CACHE = None
BACKEND = (PAYLOAD.get("backend") or "kitty").strip().lower()
DEFAULT_SOCKET = PAYLOAD.get("defaultSocket") or ""


def default_tmux_socket_pattern():
    tmpdir = os.environ.get("TMUX_TMPDIR") or "/tmp"
    return os.path.join(tmpdir, f"tmux-{os.getuid()}", "*")


if BACKEND == "tmux":
    SOCKET_PATTERN = PAYLOAD.get("socketPattern") or default_tmux_socket_pattern()
else:
    SOCKET_PATTERN = PAYLOAD.get("socketPattern") or "/tmp/kitty.sock-*"


def get_kitty_binary():
    global KITTY_BINARY_CACHE
    if not KITTY_BINARY_CACHE:
        KITTY_BINARY_CACHE = discover_kitty_binary()
    return KITTY_BINARY_CACHE


def socket_is_live(path):
    try:
        if not stat.S_ISSOCK(os.stat(path).st_mode):
            return False
        probe = socket_module.socket(socket_module.AF_UNIX, socket_module.SOCK_STREAM)
        probe.settimeout(1.0)
        try:
            probe.connect(path)
        finally:
            probe.close()
        return True
    except OSError:
        return False


def discover_sockets():
    sockets = [path for path in glob.glob(SOCKET_PATTERN) if os.path.exists(path)]
    if BACKEND == "tmux":
        # A tmux server that exited uncleanly leaves its socket file behind.
        sockets = [path for path in sockets if socket_is_live(path)]
    else:
        # /tmp also holds the kitty sockets of this machine's other users.
        sockets = [path for path in sockets if os.stat(path).st_uid == os.getuid()]
    sockets.sort(key=lambda item: os.path.getmtime(item), reverse=True)
    return sockets


def resolve_socket(explicit_socket=None):
    if explicit_socket and os.path.exists(explicit_socket):
        return explicit_socket
    if DEFAULT_SOCKET and os.path.exists(DEFAULT_SOCKET):
        return DEFAULT_SOCKET
    sockets = discover_sockets()
    if sockets:
        return sockets[0]
    raise RuntimeError(f"No {BACKEND} sockets found for pattern {SOCKET_PATTERN}")


def run_kitty(args, socket=None, stdin_text=None):
    command = [get_kitty_binary(), "@", "--to", f"unix:{socket}", *args]
    completed = subprocess.run(
        command,
        input=stdin_text,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=20,
        check=False,
    )
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "kitty command failed")
    return completed.stdout


def count_windows(tree):
    total = 0
    for os_window in tree:
        for tab in os_window.get("tabs", []):
            total += len(tab.get("windows", []))
    return total


def action_test():
    sockets = discover_sockets()
    selected_socket = resolve_socket(PAYLOAD.get("socket") or "") if sockets else ""
    tree = json.loads(run_kitty(["ls"], socket=selected_socket)) if selected_socket else []
    return {
        "host": subprocess.run(["hostname"], stdout=subprocess.PIPE, text=True, check=False).stdout.strip(),
        "user": os.environ.get("USER") or os.environ.get("LOGNAME") or "",
        "kittyBinary": get_kitty_binary(),
        "socketPattern": SOCKET_PATTERN,
        "sockets": sockets,
        "selectedSocket": selected_socket,
        "sessionCount": len(tree),
        "windowCount": count_windows(tree),
        "checkedAt": utc_now(),
    }


def content_type_charset(content_type):
    for part in (content_type or "").split(";")[1:]:
        key, _, value = part.strip().partition("=")
        if key.lower() == "charset" and value:
            return value.strip("\"'")
    return "utf-8"


def decode_preview_body(raw, content_type):
    encoding = content_type_charset(content_type)
    return raw.decode(encoding, errors="replace"), encoding


def is_text_like_content_type(content_type):
    value = (content_type or "").split(";", 1)[0].strip().lower()
    return (
        value.startswith("text/")
        or value in (
            "application/javascript",
            "application/json",
            "application/xml",
            "image/svg+xml",
        )
    )


def make_fetch_response(url, final_url, raw, content_type, truncated):
    response = {
        "url": url,
        "finalUrl": final_url,
        "contentType": content_type,
        "bodyBase64": base64.b64encode(raw).decode("ascii"),
        "byteLength": len(raw),
        "truncated": truncated,
        "fetchedAt": utc_now(),
    }

    if is_text_like_content_type(content_type):
        body, encoding = decode_preview_body(raw, content_type)
        response["body"] = body
        response["encoding"] = encoding

    return response


def read_limited_bytes(path):
    with open(path, "rb") as handle:
        raw = handle.read(MAX_PREVIEW_BYTES + 1)
    return raw[:MAX_PREVIEW_BYTES], len(raw) > MAX_PREVIEW_BYTES


def parse_range_header(range_header, size):
    value = (range_header or "").strip()
    if not value.startswith("bytes=") or size < 1:
        return None

    spec = value[6:]
    if "," in spec or "-" not in spec:
        return None

    start_text, end_text = spec.split("-", 1)
    if not start_text and not end_text:
        return None

    try:
        if not start_text:
            suffix_length = int(end_text)
            if suffix_length <= 0:
                return None
            start = max(0, size - suffix_length)
            end = size - 1
        else:
            start = int(start_text)
            end = int(end_text) if end_text else size - 1
    except ValueError:
        return None

    if start < 0 or end < start or start >= size:
        return None

    end = min(end, size - 1)
    if end - start + 1 > MAX_RESOURCE_BYTES:
        end = start + MAX_RESOURCE_BYTES - 1

    return start, min(end, size - 1)


def make_resource_response(url, final_url, raw, content_type, status_code=200, content_range=None, truncated=False):
    response = make_fetch_response(url, final_url, raw, content_type, truncated)
    response["statusCode"] = status_code
    response["acceptRanges"] = "bytes"
    if content_range:
        response["contentRange"] = content_range
    return response


def fetch_file_url(url, parsed):
    if parsed.netloc and parsed.netloc not in ("localhost", "127.0.0.1"):
        raise RuntimeError("file:// URLs must point to the selected host.")

    file_path = url2pathname(unquote(parsed.path))
    if not file_path:
        raise RuntimeError("file:// URL is missing a path.")

    if os.path.isdir(file_path):
        html = render_directory_listing(file_path)
        return make_fetch_response(url, url, html.encode("utf-8"), "text/html; charset=utf-8", False)

    raw, truncated = read_limited_bytes(file_path)
    content_type = mimetypes.guess_type(file_path)[0] or "text/plain"
    return make_fetch_response(url, url, raw, content_type, truncated)


def format_file_size(size):
    units = ["B", "KB", "MB", "GB", "TB"]
    value = float(size)
    for unit in units:
        if value < 1024 or unit == units[-1]:
            return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{size} B"


def render_directory_listing(dir_path):
    # A plain page the Browser can show for a directory: folders first, then
    # files, each linked by its absolute file:// URL so the proxy rewrite
    # handles them like any other reference.
    directory = os.path.abspath(dir_path)
    entries = []
    try:
        names = sorted(os.listdir(directory), key=lambda name: name.lower())
    except OSError as error:
        raise RuntimeError(f"Cannot list {directory}: {error}")
    for name in names:
        full = os.path.join(directory, name)
        try:
            stat = os.stat(full)
        except OSError:
            continue
        is_dir = os.path.isdir(full)
        entries.append((not is_dir, name.lower(), name, full, is_dir, stat))
    entries.sort()

    def file_url(path_value):
        return "file://" + urllib_quote(path_value)

    rows = []
    parent = os.path.dirname(directory)
    if parent and parent != directory:
        rows.append(f'<tr><td><a class="dir" href="{html_escape(file_url(parent))}/">..</a></td><td></td><td></td></tr>')
    for _, _, name, full, is_dir, stat in entries:
        href = file_url(full) + ("/" if is_dir else "")
        label = html_escape(name + ("/" if is_dir else ""))
        size = "" if is_dir else format_file_size(stat.st_size)
        modified = time.strftime("%Y-%m-%d %H:%M", time.localtime(stat.st_mtime))
        css = "dir" if is_dir else "file"
        rows.append(f'<tr><td><a class="{css}" href="{html_escape(href)}">{label}</a></td><td>{size}</td><td>{modified}</td></tr>')
    title = html_escape(directory)
    return (
        "<!doctype html><html><head><meta charset=\"utf-8\">"
        f"<title>{title}</title>"
        "<style>"
        "body{margin:0;padding:18px 22px;font:14px/1.5 system-ui,sans-serif;background:#111315;color:#d4d4d4}"
        "h1{margin:0 0 14px;font-size:15px;font-weight:600;color:#f2f2f2;word-break:break-all}"
        "table{border-collapse:collapse;width:100%}td{padding:4px 10px 4px 0;border-bottom:1px solid #262a2e;white-space:nowrap}"
        "td:first-child{width:100%;white-space:normal;word-break:break-all}td:nth-child(2){text-align:right;color:#8d96a0}td:nth-child(3){color:#8d96a0}"
        "a{color:#4db1ff;text-decoration:none}a.dir{color:#dcdcaa;font-weight:600}a:hover{text-decoration:underline}"
        "@media (prefers-color-scheme: light){body{background:#fff;color:#252526}h1{color:#111}td{border-color:#e4e4e4}a{color:#006ab1}a.dir{color:#7a5a00}}"
        "</style></head><body>"
        f"<h1>{title}</h1><table>{''.join(rows)}</table></body></html>"
    )


def fetch_file_resource(url, parsed, range_header):
    if parsed.netloc and parsed.netloc not in ("localhost", "127.0.0.1"):
        raise RuntimeError("file:// URLs must point to the selected host.")

    file_path = url2pathname(unquote(parsed.path))
    if not file_path:
        raise RuntimeError("file:// URL is missing a path.")
    if not os.path.isfile(file_path):
        raise RuntimeError("file:// URL must point to a regular file.")

    size = os.path.getsize(file_path)
    content_type = mimetypes.guess_type(file_path)[0] or "application/octet-stream"

    if range_header:
        parsed_range = parse_range_header(range_header, size)
        if not parsed_range:
            return {
                "url": url,
                "finalUrl": url,
                "contentType": content_type,
                "bodyBase64": "",
                "byteLength": 0,
                "statusCode": 416,
                "acceptRanges": "bytes",
                "contentRange": f"bytes */{size}",
                "truncated": False,
                "fetchedAt": utc_now(),
            }

        start, end = parsed_range
        with open(file_path, "rb") as handle:
            handle.seek(start)
            raw = handle.read(end - start + 1)
        return make_resource_response(
            url,
            url,
            raw,
            content_type,
            status_code=206,
            content_range=f"bytes {start}-{end}/{size}",
        )

    raw, truncated = read_limited_bytes(file_path)
    return make_resource_response(url, url, raw, content_type, truncated=truncated)


def fetch_http_url(url):
    request = Request(url, headers={"User-Agent": "KittyRemoteDeck/0.1"})
    with urlopen(request, timeout=15) as response:
        raw = response.read(MAX_PREVIEW_BYTES + 1)
        truncated = len(raw) > MAX_PREVIEW_BYTES
        raw = raw[:MAX_PREVIEW_BYTES]
        content_type = response.headers.get("content-type") or "application/octet-stream"
        return make_fetch_response(url, response.geturl(), raw, content_type, truncated)


def fetch_http_resource(url, range_header):
    headers = {"User-Agent": "KittyRemoteDeck/0.1"}
    if range_header:
        headers["Range"] = range_header
    request = Request(url, headers=headers)

    try:
        response_context = urlopen(request, timeout=15)
    except HTTPError as error:
        if error.code not in (206, 416):
            raise
        response_context = error

    response = response_context
    try:
        raw = response.read(MAX_RESOURCE_BYTES + 1)
        truncated = len(raw) > MAX_RESOURCE_BYTES
        raw = raw[:MAX_RESOURCE_BYTES]
        content_type = response.headers.get("content-type") or "application/octet-stream"
        return make_resource_response(
            url,
            response.geturl(),
            raw,
            content_type,
            status_code=getattr(response, "status", None) or response.getcode(),
            content_range=response.headers.get("content-range"),
            truncated=truncated,
        )
    finally:
        response.close()


def action_fetch_url():
    url = (PAYLOAD.get("url") or "").strip()
    if not url:
        raise RuntimeError("URL is required.")

    parsed = urlparse(url)
    if parsed.scheme == "file":
        return fetch_file_url(url, parsed)
    if parsed.scheme in ("http", "https"):
        return fetch_http_url(url)

    raise RuntimeError("Only file://, http://, and https:// URLs are supported.")


def action_fetch_url_resource():
    url = (PAYLOAD.get("url") or "").strip()
    if not url:
        raise RuntimeError("URL is required.")

    range_header = (PAYLOAD.get("range") or "").strip()
    parsed = urlparse(url)
    if parsed.scheme == "file":
        return fetch_file_resource(url, parsed, range_header)
    if parsed.scheme in ("http", "https"):
        return fetch_http_resource(url, range_header)

    raise RuntimeError("Only file://, http://, and https:// URLs are supported.")


def action_list_sessions():
    sockets = discover_sockets()
    selected_socket = resolve_socket(PAYLOAD.get("socket") or "")
    tree = json.loads(run_kitty(["ls"], socket=selected_socket))
    return {
        "backend": "kitty",
        "sockets": sockets,
        "selectedSocket": selected_socket,
        "tree": tree,
        "discoveredAt": utc_now(),
    }


def action_get_screen():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    text, text_format = get_window_text(window_id, socket, PAYLOAD.get("extent") or "screen")
    return {"socket": socket, "windowId": window_id, "text": text, "format": text_format}


def get_window_text(window_id, socket, extent):
    args = [
        "get-text",
        "--match",
        f"id:{window_id}",
        "--extent",
        extent,
        "--ansi",
    ]

    try:
        return run_kitty(args, socket=socket), "ansi"
    except RuntimeError as error:
        if "--ansi" not in str(error) and "ansi" not in str(error).lower():
            raise

    return run_kitty(args[:-1], socket=socket), "plain"


def action_scroll_window():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    lines = int(PAYLOAD.get("lines") or 0)
    amount = min(abs(lines), 120)

    if PAYLOAD.get("toEnd"):
        run_kitty(["scroll-window", "--match", f"id:{window_id}", "end"], socket=socket)
    elif amount:
        suffix = "-" if lines < 0 else ""
        run_kitty(["scroll-window", "--match", f"id:{window_id}", f"{amount}{suffix}"], socket=socket)

    text, text_format = get_window_text(window_id, socket, "screen")
    return {"socket": socket, "windowId": window_id, "lines": lines, "text": text, "format": text_format}


def action_send_text():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    text = PAYLOAD.get("text") or ""
    match = ["--match", f"id:{window_id}"]
    # --stdin sends the text verbatim; as an argument kitty would interpret
    # backslash escapes. Bracketed paste keeps embedded newlines from submitting
    # early in programs that support it, so the final Enter is a separate key.
    if text:
        run_kitty(["send-text", *match, "--stdin", "--bracketed-paste", "auto"], socket=socket, stdin_text=text)
    if PAYLOAD.get("appendNewline"):
        run_kitty(["send-key", *match, "enter"], socket=socket)
    return {"socket": socket, "windowId": window_id, "sentLength": len(text)}


def key_repeat_count():
    # Chords like Ctrl-D twice must arrive in one call; separate requests are too slow.
    return max(1, min(int(PAYLOAD.get("repeat") or 1), 5))


def key_sequence():
    # `keys` is a chord such as Ctrl-X Ctrl-S; otherwise one key repeated.
    keys = PAYLOAD.get("keys")
    if isinstance(keys, list) and keys:
        return [str(key) for key in keys[:8]]
    return [PAYLOAD.get("key") or "enter"] * key_repeat_count()


def send_key_sequence(send, names):
    # A doubled Escape in one write can be read as one Alt-prefixed key, so
    # sequences containing Escape go out one key at a time like real presses.
    if len(names) > 1 and any(name in ("Escape", "escape", "esc") for name in names):
        for index, name in enumerate(names):
            if index:
                time.sleep(0.05)
            send([name])
    else:
        send(names)


def kitty_key_text(name):
    # kitty's send-key drops Shift on printable keys in the legacy keyboard
    # mode (shift+a arrives as "a"), so printable characters go as text.
    if name == "space":
        return " "
    if len(name) == 1:
        return name
    parts = name.lower().split("+")
    if len(parts) == 2 and parts[0] == "shift" and len(parts[1]) == 1 and parts[1].isalpha():
        return parts[1].upper()
    return None


def kitty_send_keys(window_id, socket, names):
    match = ["--match", f"id:{window_id}"]
    runs = []
    for name in names:
        text = kitty_key_text(name)
        if runs and runs[-1][0] == (text is not None):
            runs[-1][1].append(text if text is not None else name)
        else:
            runs.append((text is not None, [text if text is not None else name]))
    for is_text, items in runs:
        if is_text:
            run_kitty(["send-text", *match, "--stdin", "--bracketed-paste", "disable"], socket=socket, stdin_text="".join(items))
        else:
            run_kitty(["send-key", *match, *items], socket=socket)


def action_send_key():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    keys = key_sequence()
    send_key_sequence(lambda names: kitty_send_keys(window_id, socket, names), keys)
    return {"socket": socket, "windowId": window_id, "key": keys[0], "keys": keys, "repeat": len(keys)}


def action_focus_window():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    run_kitty(["focus-window", "--match", f"id:{window_id}"], socket=socket)
    return {"socket": socket, "windowId": window_id}


def action_close_panel():
    kind = (PAYLOAD.get("kind") or "pane").strip().lower()
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    ident = int(PAYLOAD["id"])
    if kind == "pane":
        run_kitty(["close-window", "--match", f"id:{ident}"], socket=socket)
    elif kind == "tab":
        run_kitty(["close-tab", "--match", f"id:{ident}"], socket=socket)
    else:
        raise RuntimeError(f"Unsupported close kind for kitty: {kind}")
    return {"socket": socket, "kind": kind, "id": ident}


def optional_positive_int(name):
    value = PAYLOAD.get(name)
    if value in (None, ""):
        return None
    number = int(value)
    if number < 0:
        raise RuntimeError(f"{name} must be a non-negative integer.")
    return number


def run_launch(args, socket):
    raw_window_id = run_kitty(args, socket=socket).strip()
    try:
        window_id = int(raw_window_id)
    except ValueError as error:
        raise RuntimeError(f"kitty launch returned an invalid window id: {raw_window_id or '<empty>'}") from error
    run_kitty(["focus-window", "--match", f"id:{window_id}"], socket=socket)
    return window_id


def action_create_panel():
    kind = (PAYLOAD.get("kind") or "window").strip().lower()
    socket = resolve_socket(PAYLOAD.get("socket") or "")

    if kind == "window":
        # A new OS window starts at home rather than in kitty's own cwd.
        window_id = run_launch(["launch", "--type", "os-window", "--cwd", os.path.expanduser("~")], socket)
        return {"socket": socket, "kind": kind, "windowId": window_id}

    source_window_id = optional_positive_int("sourceWindowId")
    if source_window_id is None:
        raise RuntimeError("sourceWindowId is required.")

    source_match = f"id:{source_window_id}"
    common_args = [
        "--source-window",
        source_match,
        "--cwd",
        "current",
        "--next-to",
        source_match,
    ]

    if kind == "tab":
        window_id = run_launch(["launch", "--type", "tab", *common_args], socket)
        return {
            "socket": socket,
            "kind": kind,
            "sourceWindowId": source_window_id,
            "windowId": window_id,
        }

    if kind == "split":
        tab_id = optional_positive_int("tabId")
        if tab_id is None:
            raise RuntimeError("tabId is required.")

        tab_match = f"id:{tab_id}"
        run_kitty(["goto-layout", "--match", tab_match, "splits"], socket=socket)
        window_id = run_launch(
            [
                "launch",
                "--type",
                "window",
                "--match",
                tab_match,
                "--location",
                "split",
                *common_args,
            ],
            socket,
        )
        return {
            "socket": socket,
            "kind": kind,
            "tabId": tab_id,
            "sourceWindowId": source_window_id,
            "windowId": window_id,
        }

    raise RuntimeError("kind must be one of: window, tab, split.")

# ---------------------------------------------------------------------------
# tmux backend
#
# The frontend consumes kitty's `ls` tree shape, so tmux is mapped onto it:
#   session -> OS window, window -> tab, pane -> window.
# Ids are the numeric part of $N / @N / %N, which tmux never reuses within one
# server, and %0 is a legal pane id.
# ---------------------------------------------------------------------------

TMUX_LABELS = {
    "osWindow": "Session",
    "tab": "Window",
    "window": "Pane",
    "createWindow": "New Session",
    "createTab": "New Window",
    "createSplit": "New Split",
}

# tmux escapes control characters in -F output, so use a printable separator
# that does not occur in pane titles or paths.
TMUX_FIELD_SEPARATOR = "\u241f"
TMUX_PANE_FORMAT = TMUX_FIELD_SEPARATOR.join(
    [
        "#{session_id}",
        "#{session_name}",
        "#{session_attached}",
        "#{window_id}",
        "#{window_index}",
        "#{window_name}",
        "#{window_active}",
        "#{pane_id}",
        "#{pane_index}",
        "#{pane_active}",
        "#{pane_title}",
        "#{pane_current_path}",
        "#{pane_current_command}",
        "#{pane_pid}",
        "#{pane_width}",
        "#{pane_height}",
        "#{window_panes}",
        "#{alternate_on}",
        "#{window_zoomed_flag}",
        "#{window_width}",
        "#{window_height}",
    ]
)

TMUX_BINARY_CACHE = None


def get_tmux_binary():
    global TMUX_BINARY_CACHE
    if TMUX_BINARY_CACHE:
        return TMUX_BINARY_CACHE
    preferred = PAYLOAD.get("tmuxBinary") or "tmux"
    if os.path.isabs(preferred) and os.path.exists(preferred):
        TMUX_BINARY_CACHE = preferred
    elif shutil.which(preferred):
        TMUX_BINARY_CACHE = shutil.which(preferred)
    elif preferred != "tmux" and shutil.which("tmux"):
        TMUX_BINARY_CACHE = shutil.which("tmux")
    else:
        raise RuntimeError(f"tmux binary not found: {preferred}")
    return TMUX_BINARY_CACHE


def run_tmux(args, socket, stdin_text=None):
    command = [get_tmux_binary(), *(["-S", socket] if socket else []), *args]
    completed = subprocess.run(
        command,
        input=stdin_text,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=20,
        check=False,
    )
    if "client is read-only" in completed.stderr and "send-keys" in args and "-c" not in args:
        # tmux 3.8 checks send-keys against some attached client, and that can be the
        # dock's own read-only watcher. An empty client name picks none; older versions
        # have no -c here, and no such check.
        after = args.index("send-keys") + 1
        return run_tmux([*args[:after], "-c", "", *args[after:]], socket, stdin_text)
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "tmux command failed")
    return completed.stdout


def tmux_numeric_id(value):
    return int(str(value).lstrip("$@%"))


def tmux_pane_target(window_id):
    return f"%{int(window_id)}"


def tmux_attached_session_ids(socket):
    """Sessions with a real (non control-mode) client; the deck's own watchers are control clients."""
    attached = set()
    output = run_tmux(["list-clients", "-F", TMUX_FIELD_SEPARATOR.join(["#{session_id}", "#{client_control_mode}"])], socket)
    for line in output.splitlines():
        session_id, _, control = line.partition(TMUX_FIELD_SEPARATOR)
        if session_id and control.strip() != "1":
            attached.add(session_id)
    return attached


SHELL_COMMANDS = {"zsh", "bash", "sh", "fish", "dash", "tcsh"}


def pane_agent(pane_id, command):
    """(agent, status) td-hook last recorded for the pane; empty when a shell is in front."""
    if command.lstrip("-") in SHELL_COMMANDS:
        return "", ""
    try:
        with open(os.path.expanduser(f"~/.local/state/terminal-dock/panes/{tmux_numeric_id(pane_id)}.json"), encoding="utf-8") as handle:
            state = json.load(handle)
        return str(state.get("agent") or ""), str(state.get("status") or "")
    except (OSError, ValueError, AttributeError):
        return "", ""


def tmux_tree(socket):
    output = run_tmux(["list-panes", "-a", "-F", TMUX_PANE_FORMAT], socket)
    attached_ids = tmux_attached_session_ids(socket)
    sessions = {}
    for line in output.splitlines():
        if not line.strip():
            continue
        fields = line.split(TMUX_FIELD_SEPARATOR)
        if len(fields) != 21:
            continue
        (
            session_id, session_name, session_attached,
            window_id, window_index, window_name, window_active,
            pane_id, pane_index, pane_active, pane_title, pane_path, pane_command, pane_pid,
            pane_width, pane_height, window_panes, alternate_on, window_zoomed,
            window_width, window_height,
        ) = fields
        attached = session_id in attached_ids
        session = sessions.setdefault(
            session_id,
            {
                "id": tmux_numeric_id(session_id),
                "title": session_name,
                "is_focused": attached,
                "tabs": [],
                "_windows": {},
            },
        )
        window = session["_windows"].get(window_id)
        if window is None:
            window = {
                "id": tmux_numeric_id(window_id),
                "index": int(window_index),
                "title": window_name,
                "is_focused": window_active == "1",
                "layout": f"{window_panes} panes" if int(window_panes or 1) > 1 else "",
                "columns": int(window_width or 0),
                "lines": int(window_height or 0),
                "zoomed": window_zoomed == "1",
                "windows": [],
            }
            session["_windows"][window_id] = window
            session["tabs"].append(window)
        is_active = pane_active == "1"
        agent, agent_status = pane_agent(pane_id, pane_command)
        window["windows"].append(
            {
                "id": tmux_numeric_id(pane_id),
                "index": int(pane_index),
                "title": pane_title or window_name,
                "cwd": pane_path,
                "pid": int(pane_pid or 0),
                "is_active": is_active,
                "is_focused": is_active and window_active == "1" and attached,
                "is_attached": attached,
                # Alternate-screen apps (Claude Code's fullscreen renderer) have no tmux history.
                "alternate_on": alternate_on == "1",
                # Zoom gives one pane the whole window; only the active pane is zoomed.
                "zoomed": window_zoomed == "1" and is_active,
                "agent": agent,
                "agent_status": agent_status,
                "pane_count": int(window_panes or 1),
                "columns": int(pane_width or 0),
                "lines": int(pane_height or 0),
                "window_columns": int(window_width or 0),
                "window_lines": int(window_height or 0),
                "cmdline": [pane_command] if pane_command else [],
                "foreground_processes": [{"cmdline": [pane_command]}] if pane_command else [],
            }
        )
    tree = []
    for session in sessions.values():
        session.pop("_windows", None)
        tree.append(session)
    return tree


def tmux_pane_geometry(window_id, socket):
    output = run_tmux(
        ["display-message", "-p", "-t", tmux_pane_target(window_id), "#{history_size} #{pane_height}"],
        socket,
    ).strip()
    history, _, height = output.partition(" ")
    return int(history or 0), int(height or 0)


def tmux_capture(window_id, socket, extent, scroll_offset=0):
    target = tmux_pane_target(window_id)
    args = ["capture-pane", "-p", "-e", "-t", target]
    if extent == "all":
        args.extend(["-S", "-"])
        return run_tmux(args, socket), 0
    history, height = tmux_pane_geometry(window_id, socket)
    offset = max(0, min(int(scroll_offset or 0), history))
    if offset:
        # Line 0 is the top of the visible screen; negative numbers reach into history.
        args.extend(["-S", str(-offset), "-E", str(height - 1 - offset)])
    return run_tmux(args, socket), offset


def tmux_socket_selection():
    # The live sockets and the one to show, "" while no server runs.
    sockets = discover_sockets()
    for path in (PAYLOAD.get("socket"), DEFAULT_SOCKET):
        # An explicit socket can be outside the discovery glob.
        if path and path not in sockets and socket_is_live(path):
            sockets.append(path)
        if path in sockets:
            return sockets, path
    return sockets, sockets[0] if sockets else ""


def tmux_action_test():
    sockets, selected_socket = tmux_socket_selection()
    tree = tmux_tree(selected_socket) if selected_socket else []
    return {
        "host": subprocess.run(["hostname"], stdout=subprocess.PIPE, text=True, check=False).stdout.strip(),
        "user": os.environ.get("USER") or os.environ.get("LOGNAME") or "",
        "backend": "tmux",
        "tmuxBinary": get_tmux_binary(),
        "socketPattern": SOCKET_PATTERN,
        "sockets": sockets,
        "selectedSocket": selected_socket,
        "sessionCount": len(tree),
        "windowCount": count_windows(tree),
        "labels": TMUX_LABELS,
        "checkedAt": utc_now(),
    }


def tmux_action_list_sessions():
    sockets, selected_socket = tmux_socket_selection()
    return {
        "backend": "tmux",
        "labels": TMUX_LABELS,
        "sockets": sockets,
        "selectedSocket": selected_socket,
        "tree": tmux_tree(selected_socket) if selected_socket else [],
        "discoveredAt": utc_now(),
    }


def tmux_window_layout(window_id, socket):
    # Geometry of every pane in the selected pane's window, as tmux lays them out.
    # A zoomed window shows only its active pane at full size.
    target = tmux_pane_target(window_id)
    fmt = TMUX_FIELD_SEPARATOR.join([
        "#{pane_id}", "#{pane_left}", "#{pane_top}", "#{pane_width}", "#{pane_height}",
        "#{pane_active}", "#{alternate_on}", "#{pane_title}",
        "#{window_width}", "#{window_height}", "#{window_zoomed_flag}",
    ])
    panes = []
    window = {"columns": 0, "rows": 0, "zoomed": False}
    for line in run_tmux(["list-panes", "-t", target, "-F", fmt], socket).splitlines():
        fields = line.split(TMUX_FIELD_SEPARATOR)
        if len(fields) != 11:
            continue
        pane_id, left, top, width, height, active, alt, title, win_w, win_h, zoomed = fields
        window = {"columns": int(win_w or 0), "rows": int(win_h or 0), "zoomed": zoomed == "1"}
        if zoomed == "1" and active != "1":
            continue
        panes.append({
            "id": tmux_numeric_id(pane_id),
            "left": 0 if zoomed == "1" else int(left or 0),
            "top": 0 if zoomed == "1" else int(top or 0),
            "columns": int(width or 0),
            "rows": int(height or 0),
            "active": active == "1",
            "alternate_on": alt == "1",
            "title": title,
        })
    return window, panes


def tmux_action_get_screen():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    extent = PAYLOAD.get("extent") or "screen"
    text, offset = tmux_capture(window_id, socket, extent, PAYLOAD.get("scrollOffset") or 0)
    result = {"socket": socket, "windowId": window_id, "text": text, "format": "ansi", "scrollOffset": offset}
    if extent == "screen":
        # Screen extent reproduces the whole tmux window: every pane in place.
        window, panes = tmux_window_layout(window_id, socket)
        for pane in panes:
            pane["text"] = text if pane["id"] == window_id else tmux_capture(pane["id"], socket, "screen", 0)[0]
        result["window"] = window
        result["panes"] = panes
    return result


def tmux_pane_alternate_on(window_id, socket):
    value = run_tmux(["display-message", "-p", "-t", tmux_pane_target(window_id), "#{alternate_on}"], socket).strip()
    return value == "1"


def tmux_action_scroll_window():
    # tmux has no viewport for a non-attached viewer, so the deck keeps a scroll
    # offset per pane and captures the matching history window. This never puts
    # the pane into copy mode, so attached terminals are unaffected.
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    lines = int(PAYLOAD.get("lines") or 0)
    offset = int(PAYLOAD.get("scrollOffset") or 0)
    target = tmux_pane_target(window_id)
    if tmux_pane_alternate_on(window_id, socket):
        # Alternate-screen apps (Claude Code fullscreen, less, vim) keep no tmux
        # history; they scroll themselves. PgUp/PgDn move half a screen each.
        if PAYLOAD.get("toEnd"):
            run_tmux(["send-keys", "-t", target, "C-End"], socket)
        elif lines:
            _, height = tmux_pane_geometry(window_id, socket)
            pages = max(1, round(abs(lines) / max(1, height // 2)))
            key = "PPage" if lines < 0 else "NPage"
            for _ in range(min(pages, 8)):
                run_tmux(["send-keys", "-t", target, key], socket)
        text, _ = tmux_capture(window_id, socket, "screen", 0)
        return {
            "socket": socket,
            "windowId": window_id,
            "lines": lines,
            "text": text,
            "format": "ansi",
            "scrollOffset": 0,
            "alternateScreen": True,
        }
    if PAYLOAD.get("toEnd"):
        offset = 0
    else:
        offset = max(0, offset - lines)
    text, offset = tmux_capture(window_id, socket, "screen", offset)
    return {
        "socket": socket,
        "windowId": window_id,
        "lines": lines,
        "text": text,
        "format": "ansi",
        "scrollOffset": offset,
    }


def tmux_input(args, target, socket):
    # The dock's watcher is a read-only client, so this is how `td send` knows that
    # someone types here. A session option, because pane options need tmux 3.0.
    mark = ["set-option", "-t", target, "@td_input_until", str(int(time.time()) + 5)]
    run_tmux([*mark, ";", *args], socket)


def tmux_action_send_text():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    text = PAYLOAD.get("text") or ""
    target = tmux_pane_target(window_id)
    if text:
        # load-buffer keeps the text verbatim; paste-buffer -p brackets it when the
        # application asked for bracketed paste, matching kitty's `--bracketed-paste auto`.
        buffer_name = f"krd-{os.getpid()}"
        run_tmux(["load-buffer", "-b", buffer_name, "-"], socket, stdin_text=text)
        tmux_input(["paste-buffer", "-d", "-p", "-b", buffer_name, "-t", target], target, socket)
    if PAYLOAD.get("appendNewline"):
        tmux_input(["send-keys", "-t", target, "Enter"], target, socket)
    return {"socket": socket, "windowId": window_id, "sentLength": len(text)}


TMUX_KEY_NAMES = {
    "enter": "Enter",
    "return": "Enter",
    "escape": "Escape",
    "esc": "Escape",
    "tab": "Tab",
    "backspace": "BSpace",
    "delete": "DC",
    "insert": "IC",
    "space": "Space",
    "up": "Up",
    "down": "Down",
    "left": "Left",
    "right": "Right",
    "home": "Home",
    "end": "End",
    "page_up": "PgUp",
    "pageup": "PgUp",
    "page_down": "PgDn",
    "pagedown": "PgDn",
}


def tmux_key_name(key):
    # Translate kitty-style key names (ctrl+c, shift+left, alt+up) to tmux names.
    # A printable character keeps its case ("A" is typed as A); "+" is itself.
    raw = str(key or "enter").strip()
    parts = [part for part in raw.split("+") if part]
    if raw.endswith("+"):
        parts.append("+")
    if not parts:
        parts = ["enter"]
    base = parts[-1] if len(parts[-1]) == 1 else parts[-1].lower()
    modifiers = {part.lower() for part in parts[:-1]}
    if base == "tab" and "shift" in modifiers:
        modifiers.discard("shift")
        name = "BTab"
    elif base in TMUX_KEY_NAMES:
        name = TMUX_KEY_NAMES[base]
    elif base == ";":
        # A bare ";" argument ends a tmux command; "\;" is the literal key.
        name = "\\;"
        modifiers.discard("shift")
    elif len(base) == 1:
        name = base.upper() if "shift" in modifiers and base.isalpha() else base
        modifiers.discard("shift")
    elif base.startswith("f") and base[1:].isdigit():
        name = base.upper()
    else:
        raise RuntimeError(f"Unsupported key for tmux: {key}")
    prefix = ""
    if "ctrl" in modifiers or "control" in modifiers:
        prefix += "C-"
    if "alt" in modifiers or "opt" in modifiers or "meta" in modifiers:
        prefix += "M-"
    if "shift" in modifiers:
        prefix += "S-"
    return prefix + name


def tmux_action_send_key():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    keys = key_sequence()
    target = tmux_pane_target(window_id)
    send_key_sequence(lambda names: tmux_input(["send-keys", "-t", target, *names], target, socket), [tmux_key_name(key) for key in keys])
    return {"socket": socket, "windowId": window_id, "key": keys[0], "keys": keys, "repeat": len(keys)}


def tmux_action_focus_window():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    target = tmux_pane_target(window_id)
    run_tmux(["select-window", "-t", target], socket)
    run_tmux(["select-pane", "-t", target], socket)
    return {"socket": socket, "windowId": window_id}


def tmux_action_create_panel():
    kind = (PAYLOAD.get("kind") or "window").strip().lower()
    if kind == "window":
        # Without a running server this starts one: on the configured socket, or tmux's
        # default when sockets are discovered; a custom pattern names no socket to use.
        socket = PAYLOAD.get("socket") or DEFAULT_SOCKET
        if not socket and (discover_sockets() or PAYLOAD.get("socketPattern")):
            socket = resolve_socket()
        # Without -c the session would inherit this helper's cwd (the deck's own
        # directory locally, or wherever ssh landed); a fresh session starts at home.
        pane_id, socket = run_tmux(
            ["new-session", "-d", "-c", os.path.expanduser("~"), "-P", "-F", "#{pane_id} #{socket_path}"], socket
        ).strip().split(" ", 1)
        return {"socket": socket, "kind": kind, "windowId": tmux_numeric_id(pane_id)}

    socket = resolve_socket(PAYLOAD.get("socket") or "")

    source_window_id = optional_positive_int("sourceWindowId")
    if source_window_id is None:
        raise RuntimeError("sourceWindowId is required.")
    source = tmux_pane_target(source_window_id)
    info = run_tmux(
        [
            "display-message", "-p", "-t", source,
            TMUX_FIELD_SEPARATOR.join(["#{window_id}", "#{pane_width}", "#{pane_height}", "#{pane_current_path}"]),
        ],
        socket,
    ).rstrip("\n").split(TMUX_FIELD_SEPARATOR)
    source_window, width, height, cwd = (info + ["", "", "", ""])[:4]
    cwd_args = ["-c", cwd] if cwd else []

    if kind == "tab":
        # new-window takes a window target, not a pane; -a inserts after it.
        pane_id = run_tmux(
            ["new-window", "-a", "-t", source_window, *cwd_args, "-P", "-F", "#{pane_id}"],
            socket,
        ).strip()
        return {
            "socket": socket,
            "kind": kind,
            "sourceWindowId": source_window_id,
            "windowId": tmux_numeric_id(pane_id),
        }

    if kind == "split":
        tab_id = optional_positive_int("tabId")
        if tab_id is None:
            raise RuntimeError("tabId is required.")
        orientation = "-h" if int(width or 0) >= 2 * int(height or 1) else "-v"
        pane_id = run_tmux(
            ["split-window", orientation, "-t", source, *cwd_args, "-P", "-F", "#{pane_id}"],
            socket,
        ).strip()
        return {
            "socket": socket,
            "kind": kind,
            "tabId": tab_id,
            "sourceWindowId": source_window_id,
            "windowId": tmux_numeric_id(pane_id),
        }

    raise RuntimeError("kind must be one of: window, tab, split.")


def tmux_action_resize_window():
    # Match the pane to the browser's cell grid. Detached sessions resize freely;
    # attached ones only with force, which pins window-size to manual so the
    # attached client stops winning the size back.
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    columns = max(20, min(int(PAYLOAD.get("columns") or 0), 500))
    rows = max(5, min(int(PAYLOAD.get("rows") or 0), 300))
    force = bool(PAYLOAD.get("force"))
    target = tmux_pane_target(window_id)
    size_format = TMUX_FIELD_SEPARATOR.join(
        [
            "#{window_id}", "#{session_id}", "#{window_width}", "#{window_height}", "#{window-size}",
            "#{window_panes}", "#{window_zoomed_flag}", "#{pane_active}",
        ]
    )
    info = run_tmux(["display-message", "-p", "-t", target, size_format], socket).rstrip("\n").split(TMUX_FIELD_SEPARATOR)
    window, session_id, width, height, size_mode, pane_count, zoomed_flag, pane_active = (info + [""] * 8)[:8]
    attached = session_id in tmux_attached_session_ids(socket)
    pane_count = int(pane_count or 1)
    result = {
        "socket": socket,
        "windowId": window_id,
        "attached": attached,
        "columns": int(width or 0),
        "rows": int(height or 0),
        "requestedColumns": columns,
        "requestedRows": rows,
    }
    if attached and not force:
        result["skipped"] = True
        result["reason"] = "attached"
        return result
    if attached and size_mode != "manual":
        run_tmux(["set-option", "-w", "-t", window, "window-size", "manual"], socket)
    run_tmux(["resize-window", "-t", window, "-x", str(columns), "-y", str(rows)], socket)
    after = run_tmux(
        ["display-message", "-p", "-t", target, TMUX_FIELD_SEPARATOR.join(["#{window_width}", "#{window_height}", "#{window_zoomed_flag}"])],
        socket,
    ).rstrip("\n").split(TMUX_FIELD_SEPARATOR)
    result["columns"] = int((after + [""])[0] or 0)
    result["rows"] = int((after + ["", ""])[1] or 0)
    result["zoomed"] = (after + ["", "", ""])[2] == "1"
    result["paneCount"] = pane_count
    result["manualSize"] = attached
    return result


def tmux_action_toggle_zoom():
    # Same as prefix-z: zoom the pane, or unzoom the window if it is zoomed.
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    target = tmux_pane_target(window_id)
    run_tmux(["resize-pane", "-Z", "-t", target], socket)
    zoomed = run_tmux(["display-message", "-p", "-t", target, "#{window_zoomed_flag}"], socket).strip() == "1"
    return {"socket": socket, "windowId": window_id, "zoomed": zoomed}


def tmux_action_close_panel():
    kind = (PAYLOAD.get("kind") or "pane").strip().lower()
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    ident = int(PAYLOAD["id"])
    commands = {"session": ("kill-session", f"${ident}"), "tab": ("kill-window", f"@{ident}"), "pane": ("kill-pane", f"%{ident}")}
    if kind not in commands:
        raise RuntimeError(f"Unsupported close kind: {kind}")
    command, target = commands[kind]
    run_tmux([command, "-t", target], socket)
    return {"socket": socket, "kind": kind, "id": ident}


def tmux_action_describe_window():
    """Where a deck pane lives, for the server's control-mode watcher."""
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    fmt = TMUX_FIELD_SEPARATOR.join(["#{session_id}", "#{session_name}", "#{window_id}", "#{pane_id}"])
    info = run_tmux(["display-message", "-p", "-t", tmux_pane_target(window_id), fmt], socket).rstrip("\n").split(TMUX_FIELD_SEPARATOR)
    session_id, session_name, tmux_window, pane = (info + [""] * 4)[:4]
    return {
        "socket": socket,
        "windowId": window_id,
        "sessionId": session_id,
        "sessionName": session_name,
        "tmuxWindowId": tmux_window,
        "paneId": pane,
        "tmuxBinary": get_tmux_binary(),
    }


# ---------------------------------------------------------------------------
# Conversation of a Claude Code pane (Chat view)
#
# td-hook records each pane's session file, the JSONL Claude Code writes under
# ~/.claude/projects. It is parsed here, on the host, because files grow past
# 100 MB: only compact items leave, a page at a time, and one item's full text
# on request. The format is Claude Code's own and undocumented, so rows and
# blocks that are not recognised are skipped. Items are addressed by the byte
# offset of their row; the file is only ever appended to.
# ---------------------------------------------------------------------------

CONVERSATION_CHUNK = 4_000_000
CONVERSATION_SCAN_MAX = 80_000_000
CONVERSATION_PAGE = 120
CONVERSATION_TEXT_MAX = 20_000
CONVERSATION_PREVIEW_MAX = 600
CONVERSATION_ITEM_MAX = 400_000
CONVERSATION_PROMPTS_MAX = 1000
# What tmux calls a running Claude Code; the native build can show its version.
CONVERSATION_COMMAND = re.compile(r"^(claude|node|\d+\.\d+\.\d+\S*)$")
CONVERSATION_SCREEN_ROWS = 32
CONVERSATION_STATUS_ROWS = 5
# Rows worth parsing; most of a file is request bookkeeping.
CONVERSATION_MARKS = (b'"type":"user"', b'"type":"assistant"', b'"queued_command"', b'"queue-operation"', b'"compact_boundary"')


def conversation_file(window_id, socket):
    """(hook state, path) of the pane's running agent, or (None, reason)."""
    command = run_tmux(["display-message", "-p", "-t", tmux_pane_target(window_id), "#{pane_current_command}"], socket).strip()
    if not CONVERSATION_COMMAND.match(command):
        return None, "No Claude Code session is running in this pane."
    try:
        with open(os.path.expanduser(f"~/.local/state/terminal-dock/panes/{window_id}.json"), encoding="utf-8") as handle:
            state = json.load(handle)
    except (OSError, ValueError):
        return None, "This pane has not reported a session yet (td-hook writes it with the next prompt)."
    path = os.path.realpath(state.get("transcriptPath") or "")
    root = os.path.realpath(os.path.expanduser("~/.claude/projects"))
    if not path.startswith(root + os.sep) or not path.endswith(".jsonl") or not os.path.isfile(path):
        return None, "The session file of this pane is missing."
    return state, path


def clip(text, limit):
    text = str(text or "")
    return (text[:limit], True) if len(text) > limit else (text, False)


def content_text(content):
    if isinstance(content, str):
        return content
    return "\n".join(str(block.get("text") or "") for block in content or [] if isinstance(block, dict) and block.get("type") == "text")


def content_images(content):
    return sum(1 for block in content if isinstance(block, dict) and block.get("type") == "image") if isinstance(content, list) else 0


def tag_text(text, tag):
    start, end = text.find(f"<{tag}>"), text.find(f"</{tag}>")
    return text[start + len(tag) + 2:end].strip() if 0 <= start < end else ""


def tool_summary(name, tool_input):
    if not isinstance(tool_input, dict):
        return ""
    for key in ("description", "file_path", "notebook_path", "path", "pattern", "query", "url", "command", "skill", "prompt", "message"):
        value = tool_input.get(key)
        if isinstance(value, str) and value.strip():
            # Where a command runs says less than what it is.
            text = re.sub(r"^cd \S+\s*(?:;|&&)\s*(?=\S)", "", value.strip()) if key == "command" else value.strip()
            return text.split("\n")[0][:200]
    return next((value.strip().split("\n")[0][:200] for value in tool_input.values() if isinstance(value, str) and value.strip()), "")


def said_item(text, origin, meta):
    """An item for text that entered the conversation as a user turn; None to skip it."""
    kind = (origin or {}).get("kind") or ""
    stripped = text.strip()
    if kind == "peer":
        return {"kind": "message", "from": str(origin.get("name") or "another session"), "text": origin.get("body") or stripped}
    if kind == "task-notification" or stripped.startswith("<task-notification"):
        # The summary quotes the whole command; its start and the outcome are enough.
        note = " ".join(html.unescape(tag_text(stripped, "summary")).split())
        return {"kind": "note", "text": f"{note[:90]} … {note[-60:]}" if len(note) > 160 else note or "A background task finished"}
    if stripped.startswith("<command-name>") or stripped.startswith("<command-message>"):
        return {"kind": "command", "text": f"{tag_text(stripped, 'command-name')} {tag_text(stripped, 'command-args')}".strip()}
    if stripped.startswith("<local-command-stdout>"):
        output = tag_text(stripped, "local-command-stdout")
        return {"kind": "note", "text": output} if output else None
    if stripped.startswith("[Request interrupted"):
        return {"kind": "note", "text": "Interrupted"}
    if not stripped or meta or (kind and kind != "human") or stripped.startswith("<local-command-") or stripped.startswith("<system-reminder"):
        return None
    # Claude Code wraps pasted text in tags the user never typed.
    return {"kind": "prompt", "text": re.sub(r"</?pasted_content\b[^>]*>\n?", "", stripped).strip()}


def conversation_items(row, at):
    """The items of one row, in order."""
    if row.get("isSidechain"):
        return []
    kind = row.get("type")
    items = []
    if kind == "queue-operation":
        text = str(row.get("content") or "").strip()
        items.append({"kind": "queue", "op": str(row.get("operation") or ""), "text": text, "system": text.startswith(("<", "[SYSTEM"))})
    elif kind == "system" and row.get("subtype") == "compact_boundary":
        items.append({"kind": "compact", "text": "Conversation compacted"})
    elif kind == "attachment" and (row.get("attachment") or {}).get("type") == "queued_command":
        attachment = row["attachment"]
        prompt = attachment.get("prompt")
        origin = attachment.get("origin")
        items.append(said_item(content_text(prompt), origin, False))
    elif kind in ("user", "assistant"):
        content = (row.get("message") or {}).get("content")
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content or []
        if kind == "user":
            for block in blocks:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    body = content_text(block.get("content"))
                    text, more = clip(body.strip(), CONVERSATION_PREVIEW_MAX)
                    items.append({
                        "kind": "result", "tool": str(block.get("tool_use_id") or ""), "error": bool(block.get("is_error")),
                        "text": text, "more": more, "lines": body.count("\n") + 1 if body.strip() else 0,
                        "images": content_images(block.get("content")),
                    })
            if row.get("isCompactSummary"):
                items.append({"kind": "summary", "text": content_text(content).strip()})
            elif not items:
                item = said_item(content_text(content), row.get("origin"), row.get("isMeta"))
                images = content_images(content)
                if not item and images and not row.get("isMeta"):
                    item = {"kind": "prompt", "text": ""}
                if item and images:
                    item["images"] = images
                items.append(item)
        else:
            for block in blocks:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and str(block.get("text") or "").strip():
                    items.append({"kind": "note" if row.get("isApiErrorMessage") else "text", "text": block["text"].strip()})
                elif block.get("type") == "thinking" and str(block.get("thinking") or "").strip():
                    items.append({"kind": "thinking", "text": block["thinking"].strip()})
                elif block.get("type") == "tool_use":
                    items.append({
                        "kind": "tool", "tool": str(block.get("id") or ""), "name": str(block.get("name") or "tool"),
                        "text": tool_summary(block.get("name"), block.get("input")),
                    })
    result = []
    for index, item in enumerate(item for item in items if item):
        if "more" not in item:
            item["text"], item["more"] = clip(item.get("text"), CONVERSATION_TEXT_MAX)
        result.append({"id": f"{at}:{index}", "at": at, "time": str(row.get("timestamp") or ""), **item})
    return result


def parse_row(line, at):
    if not any(mark in line for mark in CONVERSATION_MARKS):
        return []
    try:
        row = json.loads(line)
    except ValueError:
        return []
    return conversation_items(row, at) if isinstance(row, dict) else []


def counts_for_page(items):
    return sum(1 for item in items if item["kind"] not in ("result", "queue"))


def whole_rows_end(handle, size):
    """Offset after the last complete row; one may be half written."""
    end = size
    while end > 0:
        start = max(0, end - CONVERSATION_CHUNK)
        handle.seek(start)
        cut = handle.read(end - start).rfind(b"\n")
        if cut >= 0:
            return start + cut + 1
        end = start
    return 0


def page_before(handle, end, limit):
    """Up to `limit` items that end at offset `end`: (start offset, items)."""
    pages, found, position, carry, start = [], 0, end, b"", end
    while position > 0 and found < limit and end - position < CONVERSATION_SCAN_MAX:
        base = max(0, position - CONVERSATION_CHUNK)
        handle.seek(base)
        data = handle.read(position - base) + carry
        position = base
        cut = data.find(b"\n") + 1 if base > 0 else 0
        if base > 0 and cut == 0:
            carry = data
            continue
        carry = data[:cut]
        rows, offset = [], base + cut
        for line in data[cut:].split(b"\n"):
            if line:
                rows.append((offset, line))
            offset += len(line) + 1
        for offset, line in reversed(rows):
            items = parse_row(line, offset)
            start = offset
            if items:
                pages.append(items)
                found += counts_for_page(items)
                if found >= limit:
                    break
    return start, [item for items in reversed(pages) for item in items]


def page_after(handle, start, size, limit):
    """Up to `limit` items from offset `start` on: (end offset, items)."""
    handle.seek(start)
    result, found, offset = [], 0, start
    while offset < size and found < limit and offset - start < CONVERSATION_SCAN_MAX:
        line = handle.readline()
        if not line.endswith(b"\n"):
            break
        items = parse_row(line, offset)
        offset += len(line)
        result.extend(items)
        found += counts_for_page(items)
    return offset, result


TERMINAL_ESCAPE = re.compile(r"\x1b\[[0-9;:]*m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")


# Dim text in the empty input box that is a hint of Claude Code's, not a prompt to send.
CONVERSATION_BOX_HINT = re.compile(r'Try "|Press up to edit |Message @|Type /\w')


def suggested_prompt(row):
    """The next prompt Claude Code suggests: the text of the input box's row when all of it is dim.
    It never wraps; a narrow pane gets it cut, with an ellipsis."""
    text = row.partition("❯")[2]
    typed = re.sub(r"\x1b\[2m(?:\x1b\[39m)?[^\x1b]*", "", text)
    if TERMINAL_ESCAPE.sub("", typed).strip():
        return ""
    text = TERMINAL_ESCAPE.sub("", text).strip()
    return "" if CONVERSATION_BOX_HINT.match(text) else text


def conversation_screen(window_id, socket, waiting):
    """What only the screen has: `dialog` (a prompt, question or picker is open: it takes the input
    box's place and ends with its keys), `screen` (its bottom), `mode` (permissions), `statusline`
    (the rows below the input box, with their colours) and `suggestion` (the next prompt it offers)."""
    colored = run_tmux(["capture-pane", "-e", "-p", "-t", tmux_pane_target(window_id)], socket).split("\n")
    rows = [TERMINAL_ESCAPE.sub("", line).rstrip() for line in colored]
    while rows and not rows[-1]:
        rows.pop()
    colored = colored[:len(rows)][-CONVERSATION_SCREEN_ROWS:]
    rows = rows[-CONVERSATION_SCREEN_ROWS:]
    keys = any(re.search(r"\besc to (?!interrupt)\w|\benter to (?:confirm|select|continue|save)", row, re.I) for row in [row for row in rows if row][-3:])
    mode = next((match.group(1) for match in (re.search(r"[⏵⏸]+\s*(.+?)(?: mode)? on\b", row) for row in rows[-3:]) if match), "")
    rules = [index for index, row in enumerate(rows) if row.startswith("─" * 8)]
    box = len(rules) > 1 and rows[rules[-2] + 1].startswith("❯")
    statusline = ""
    suggestion = suggested_prompt(colored[rules[-2] + 1]) if box and not keys else ""
    # Suggestions for a command or a file being typed take the status line's place.
    if box and not keys and not re.match(r"❯\s[/@?]", rows[rules[-2] + 1]):
        below = [index for index in range(rules[-1] + 1, len(rows)) if rows[index]]
        if len(below) <= CONVERSATION_STATUS_ROWS:
            statusline = "\n".join(re.sub(r" {4,}", "   ", colored[index].rstrip()) for index in below)
            rows = rows[:rules[-1] + 1]
    # The conversation above it is already in the chat.
    above = max((index for index, row in enumerate(rows[:-3]) if re.match(r"\s*[●⎿✻]", row)), default=-1)
    rows = rows[above + 1:]
    while rows and (not rows[0] or rows[0].startswith("─" * 8)):
        rows.pop(0)
    return {"dialog": keys or (waiting and not box), "screen": "\n".join(rows), "mode": mode, "statusline": statusline, "suggestion": suggestion}


def tmux_action_get_conversation():
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    state, path = conversation_file(window_id, socket)
    if state is None:
        return {"socket": socket, "windowId": window_id, "available": False, "reason": path, "items": []}
    limit = max(1, min(int(PAYLOAD.get("limit") or CONVERSATION_PAGE), 400))
    session = os.path.basename(path)[:-6]
    before, after = PAYLOAD.get("before"), PAYLOAD.get("after")
    # Another session took over the pane (/clear, resume): start from its end.
    reset = bool(PAYLOAD.get("session")) and PAYLOAD["session"] != session
    with open(path, "rb") as handle:
        size = whole_rows_end(handle, os.path.getsize(path))
        if after is not None and not reset and int(after) <= size:
            start = max(0, int(after))
            end, items = page_after(handle, start, size, limit)
        else:
            end = min(size, max(0, int(before))) if before is not None and not reset else size
            start, items = page_before(handle, end, limit)
    shown = conversation_screen(window_id, socket, state.get("status") == "waiting")
    if not shown["dialog"] and not PAYLOAD.get("screen"):
        shown["screen"] = ""
    return {
        "socket": socket, "windowId": window_id, "available": True, "session": session, "reset": reset,
        "start": start, "end": end, "size": size, "items": items,
        "status": str(state.get("status") or ""), **shown,
    }


def tmux_action_get_conversation_item():
    """Full input and output of the row at `at`, for an item that was opened."""
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    state, path = conversation_file(window_id, socket)
    if state is None:
        raise RuntimeError(path)
    if PAYLOAD.get("session") != os.path.basename(path)[:-6]:
        raise RuntimeError("The pane has moved on to another session.")
    with open(path, "rb") as handle:
        handle.seek(max(0, int(PAYLOAD["at"])))
        try:
            row = json.loads(handle.readline())
        except ValueError:
            raise RuntimeError("No conversation row at this offset.")
    blocks = []
    content = (row.get("message") or {}).get("content")
    if row.get("type") == "attachment":
        content = (row.get("attachment") or {}).get("prompt")
    for block in [{"type": "text", "text": content}] if isinstance(content, str) else content or []:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "tool_use":
            text, more = clip(json.dumps(block.get("input"), ensure_ascii=False), CONVERSATION_ITEM_MAX)
            blocks.append({"type": "input", "tool": str(block.get("id") or ""), "text": text, "more": more})
        elif block.get("type") == "tool_result":
            text, more = clip(content_text(block.get("content")), CONVERSATION_ITEM_MAX)
            blocks.append({"type": "result", "tool": str(block.get("tool_use_id") or ""), "text": text, "more": more})
        elif block.get("type") in ("text", "thinking"):
            text, more = clip(block.get(block["type"]), CONVERSATION_ITEM_MAX)
            blocks.append({"type": "text", "tool": "", "text": text, "more": more})
    return {"socket": socket, "windowId": window_id, "blocks": blocks}


def tmux_action_get_conversation_prompts():
    """Every prompt the user typed in this session (the newest ones), for History."""
    window_id = int(PAYLOAD["windowId"])
    socket = resolve_socket(PAYLOAD.get("socket") or "")
    state, path = conversation_file(window_id, socket)
    if state is None:
        return {"socket": socket, "windowId": window_id, "available": False, "session": "", "prompts": []}
    prompts, offset = [], 0
    with open(path, "rb") as handle:
        for line in handle:
            typed = (b'"type":"user"' in line and b'"tool_use_id"' not in line) or b'"queued_command"' in line
            if typed and line.endswith(b"\n"):
                prompts.extend(item for item in parse_row(line, offset) if item["kind"] == "prompt")
            offset += len(line)
    return {
        "socket": socket, "windowId": window_id, "available": True, "session": os.path.basename(path)[:-6],
        "prompts": [{"at": item["at"], "time": item["time"], "text": item["text"][:300]} for item in prompts[-CONVERSATION_PROMPTS_MAX:]],
    }


TMUX_ACTIONS = {
    "test": tmux_action_test,
    "get_conversation": tmux_action_get_conversation,
    "get_conversation_item": tmux_action_get_conversation_item,
    "get_conversation_prompts": tmux_action_get_conversation_prompts,
    "describe_window": tmux_action_describe_window,
    "resize_window": tmux_action_resize_window,
    "toggle_zoom": tmux_action_toggle_zoom,
    "close_panel": tmux_action_close_panel,
    "list_sessions": tmux_action_list_sessions,
    "get_screen": tmux_action_get_screen,
    "scroll_window": tmux_action_scroll_window,
    "send_text": tmux_action_send_text,
    "send_key": tmux_action_send_key,
    "focus_window": tmux_action_focus_window,
    "create_panel": tmux_action_create_panel,
}


# ---------------------------------------------------------------------------
# mock backend
#
# The reference implementation of the backend contract (server/backend_contract.js):
# no terminal, deterministic answers derived from the payload. It is what
# tests/backend_contract.test.mjs runs, and a target with backend "mock" lets the
# UI be driven without kitty or tmux. Each action is a fresh process, so the
# mock has no state beyond what the payload carries.
# ---------------------------------------------------------------------------

MOCK_LABELS = {
    "osWindow": "Session",
    "tab": "Window",
    "window": "Pane",
    "createWindow": "New Session",
    "createTab": "New Window",
    "createSplit": "New Split",
}
MOCK_SOCKET = "/tmp/terminal-dock-mock"
MOCK_LINES = 40
MOCK_ROWS = 24
MOCK_COLUMNS = 80


def mock_socket():
    return PAYLOAD.get("socket") or MOCK_SOCKET


def mock_window_id():
    return int(PAYLOAD["windowId"])


def mock_pane(pane_id, title, cwd, active=True, command="bash"):
    return {
        "id": pane_id,
        "index": 0,
        "title": title,
        "cwd": cwd,
        "pid": 1000 + pane_id,
        "is_active": active,
        "is_focused": active,
        "is_attached": False,
        "alternate_on": False,
        "zoomed": False,
        "pane_count": 1,
        "columns": MOCK_COLUMNS,
        "lines": MOCK_ROWS,
        "window_columns": MOCK_COLUMNS,
        "window_lines": MOCK_ROWS,
        "cmdline": [command],
        "foreground_processes": [{"cmdline": [command]}],
    }


def mock_tree():
    return [
        {
            "id": 0,
            "title": "mock",
            "is_focused": False,
            "tabs": [
                {
                    "id": 0,
                    "index": 0,
                    "title": "agent",
                    "is_focused": True,
                    "layout": "",
                    "columns": MOCK_COLUMNS,
                    "lines": MOCK_ROWS,
                    "zoomed": False,
                    "windows": [mock_pane(0, "\u2733 mock agent", os.path.expanduser("~"), command="claude")],
                },
                {
                    "id": 1,
                    "index": 1,
                    "title": "shell",
                    "is_focused": False,
                    "layout": "2 panes",
                    "columns": MOCK_COLUMNS,
                    "lines": MOCK_ROWS,
                    "zoomed": False,
                    "windows": [
                        mock_pane(1, "shell", "/tmp", active=True),
                        mock_pane(2, "logs", "/var/log", active=False, command="tail"),
                    ],
                },
            ],
        }
    ]


def mock_text(window_id, extent, offset=0):
    lines = [f"\x1b[32mmock pane %{window_id}\x1b[0m line {index}" for index in range(MOCK_LINES)]
    if extent == "all":
        return "\n".join(lines)
    end = MOCK_LINES - offset
    return "\n".join(lines[max(0, end - MOCK_ROWS):end])


def mock_action_test():
    tree = mock_tree()
    return {
        "host": "mock-host",
        "user": "mock",
        "backend": "mock",
        "socketPattern": SOCKET_PATTERN,
        "sockets": [MOCK_SOCKET],
        "selectedSocket": mock_socket(),
        "sessionCount": len(tree),
        "windowCount": count_windows(tree),
        "labels": MOCK_LABELS,
        "checkedAt": utc_now(),
    }


def mock_action_list_sessions():
    return {
        "backend": "mock",
        "labels": MOCK_LABELS,
        "sockets": [MOCK_SOCKET],
        "selectedSocket": mock_socket(),
        "tree": mock_tree(),
        "discoveredAt": utc_now(),
    }


def mock_action_get_screen():
    window_id = mock_window_id()
    extent = PAYLOAD.get("extent") or "screen"
    offset = max(0, min(int(PAYLOAD.get("scrollOffset") or 0), MOCK_LINES - MOCK_ROWS))
    result = {"socket": mock_socket(), "windowId": window_id, "text": mock_text(window_id, extent, offset), "format": "ansi", "scrollOffset": offset}
    if extent == "screen":
        half = MOCK_COLUMNS // 2
        result["window"] = {"columns": MOCK_COLUMNS, "rows": MOCK_ROWS, "zoomed": False}
        result["panes"] = [
            {"id": window_id, "left": 0, "top": 0, "columns": half, "rows": MOCK_ROWS, "active": True, "alternate_on": False, "title": "mock", "text": result["text"]},
            {"id": window_id + 100, "left": half + 1, "top": 0, "columns": MOCK_COLUMNS - half - 1, "rows": MOCK_ROWS, "active": False, "alternate_on": False, "title": "other", "text": mock_text(window_id + 100, "screen")},
        ]
    return result


def mock_action_scroll_window():
    window_id = mock_window_id()
    lines = int(PAYLOAD.get("lines") or 0)
    offset = 0 if PAYLOAD.get("toEnd") else max(0, min(int(PAYLOAD.get("scrollOffset") or 0) - lines, MOCK_LINES - MOCK_ROWS))
    return {"socket": mock_socket(), "windowId": window_id, "lines": lines, "text": mock_text(window_id, "screen", offset), "format": "ansi", "scrollOffset": offset}


def mock_action_send_text():
    return {"socket": mock_socket(), "windowId": mock_window_id(), "sentLength": len(PAYLOAD.get("text") or "")}


def mock_action_send_key():
    keys = key_sequence()
    return {"socket": mock_socket(), "windowId": mock_window_id(), "key": keys[0], "keys": keys, "repeat": len(keys)}


def mock_action_focus_window():
    return {"socket": mock_socket(), "windowId": mock_window_id()}


def mock_action_create_panel():
    kind = (PAYLOAD.get("kind") or "window").strip().lower()
    if kind not in ("window", "tab", "split"):
        raise RuntimeError("kind must be one of: window, tab, split.")
    result = {"socket": mock_socket(), "kind": kind, "windowId": 9}
    if kind != "window":
        source = optional_positive_int("sourceWindowId")
        if source is None:
            raise RuntimeError("sourceWindowId is required.")
        result["sourceWindowId"] = source
    if kind == "split":
        tab_id = optional_positive_int("tabId")
        if tab_id is None:
            raise RuntimeError("tabId is required.")
        result["tabId"] = tab_id
    return result


def mock_action_close_panel():
    kind = (PAYLOAD.get("kind") or "pane").strip().lower()
    if kind not in ("session", "tab", "pane"):
        raise RuntimeError(f"Unsupported close kind: {kind}")
    return {"socket": mock_socket(), "kind": kind, "id": int(PAYLOAD["id"])}


def mock_action_describe_window():
    window_id = mock_window_id()
    return {
        "socket": mock_socket(),
        "windowId": window_id,
        "sessionId": "$0",
        "sessionName": "mock",
        "tmuxWindowId": "@0",
        "paneId": f"%{window_id}",
        "tmuxBinary": "mock",
    }


def mock_action_resize_window():
    columns = max(20, min(int(PAYLOAD.get("columns") or 0), 500))
    rows = max(5, min(int(PAYLOAD.get("rows") or 0), 300))
    return {
        "socket": mock_socket(),
        "windowId": mock_window_id(),
        "attached": False,
        "columns": columns,
        "rows": rows,
        "requestedColumns": columns,
        "requestedRows": rows,
        "zoomed": False,
        "paneCount": 1,
        "manualSize": False,
    }


def mock_action_toggle_zoom():
    return {"socket": mock_socket(), "windowId": mock_window_id(), "zoomed": True}


def mock_conversation():
    return [
        {"id": "0:0", "at": 0, "time": "2026-01-01T00:00:00Z", "kind": "prompt", "text": "Check the **tests**", "more": False},
        {"id": "100:0", "at": 100, "time": "2026-01-01T00:00:01Z", "kind": "tool", "tool": "t1", "name": "Bash", "text": "Run the tests", "more": False},
        {"id": "200:0", "at": 200, "time": "2026-01-01T00:00:02Z", "kind": "result", "tool": "t1", "error": False, "text": "ok 1\nok 2", "more": False, "lines": 2, "images": 0},
        {"id": "300:0", "at": 300, "time": "2026-01-01T00:00:03Z", "kind": "text", "text": "Both pass:\n\n- `one`\n- `two`", "more": False},
    ]


def mock_action_get_conversation():
    items = [] if PAYLOAD.get("after") is not None else mock_conversation()
    return {
        "socket": mock_socket(), "windowId": mock_window_id(), "available": True, "session": "mock", "reset": False,
        "start": 0, "end": 400, "size": 400, "items": items, "status": "idle", "dialog": False, "screen": "", "mode": "plan",
        "statusline": "  \x1b[36mmock-model\x1b[0m │ ctx 10%\n  ⏸ plan mode on (shift+tab to cycle)",
        "suggestion": "Run them again",
    }


def mock_action_get_conversation_item():
    block = {"type": "input", "tool": "t1", "text": json.dumps({"command": "npm test"}), "more": False}
    if int(PAYLOAD["at"]) == 200:
        block = {"type": "result", "tool": "t1", "text": "ok 1\nok 2", "more": False}
    return {"socket": mock_socket(), "windowId": mock_window_id(), "blocks": [block]}


def mock_action_get_conversation_prompts():
    prompts = [{"at": item["at"], "time": item["time"], "text": item["text"]} for item in mock_conversation() if item["kind"] == "prompt"]
    return {"socket": mock_socket(), "windowId": mock_window_id(), "available": True, "session": "mock", "prompts": prompts}


MOCK_ACTIONS = {
    "test": mock_action_test,
    "get_conversation": mock_action_get_conversation,
    "get_conversation_item": mock_action_get_conversation_item,
    "get_conversation_prompts": mock_action_get_conversation_prompts,
    "list_sessions": mock_action_list_sessions,
    "get_screen": mock_action_get_screen,
    "scroll_window": mock_action_scroll_window,
    "send_text": mock_action_send_text,
    "send_key": mock_action_send_key,
    "focus_window": mock_action_focus_window,
    "create_panel": mock_action_create_panel,
    "close_panel": mock_action_close_panel,
    "describe_window": mock_action_describe_window,
    "resize_window": mock_action_resize_window,
    "toggle_zoom": mock_action_toggle_zoom,
}


def host_memory():
    # (total, available) in bytes. Linux: MemAvailable, what the kernel can
    # hand out without swapping. macOS: total minus app, wired and compressed
    # memory, the "Memory Used" Activity Monitor shows.
    try:
        info = {}
        with open("/proc/meminfo", encoding="utf-8") as handle:
            for line in handle:
                key, _, rest = line.partition(":")
                info[key] = int(rest.split()[0]) * 1024
        return info["MemTotal"], info.get("MemAvailable", info.get("MemFree", 0))
    except (OSError, KeyError, ValueError, IndexError):
        pass
    if sys.platform == "darwin":
        total = int(subprocess.run(["sysctl", "-n", "hw.memsize"], stdout=subprocess.PIPE, text=True, check=False).stdout.strip() or 0)
        output = subprocess.run(["vm_stat"], stdout=subprocess.PIPE, text=True, check=False).stdout
        page_size = 4096
        pages = {}
        for line in output.splitlines():
            if "page size of" in line:
                page_size = int(line.split("page size of")[1].split()[0])
                continue
            key, _, value = line.partition(":")
            value = value.strip().rstrip(".")
            if value.isdigit():
                pages[key.strip()] = int(value)
        app = pages.get("Anonymous pages", pages.get("Pages active", 0)) - pages.get("Pages purgeable", 0)
        used = (max(app, 0) + pages.get("Pages wired down", 0) + pages.get("Pages occupied by compressor", 0)) * page_size
        return total, max(total - used, 0)
    return 0, 0


def action_host_stats():
    # Memory and the disk that holds the home directory, for the top bar.
    mem_total, mem_available = host_memory()
    disk_path = os.path.expanduser("~")
    disk = shutil.disk_usage(disk_path)
    return {
        "host": socket_module.gethostname(),
        "memTotal": int(mem_total),
        "memAvailable": int(mem_available),
        "diskPath": disk_path,
        "diskTotal": int(disk.total),
        "diskFree": int(disk.free),
        "checkedAt": utc_now(),
    }


# Backend registry. SHARED_ACTIONS work on any host; a backend adds its own
# action table under its name, selected by PAYLOAD["backend"]. A new backend
# (zellij, screen, a plain PTY) is one more table here with the same action
# names and result shapes as tmux.
SHARED_ACTIONS = {
    "fetch_url": action_fetch_url,
    "fetch_url_resource": action_fetch_url_resource,
    "host_stats": action_host_stats,
}

KITTY_ACTIONS = {
    "test": action_test,
    "list_sessions": action_list_sessions,
    "get_screen": action_get_screen,
    "scroll_window": action_scroll_window,
    "send_text": action_send_text,
    "send_key": action_send_key,
    "focus_window": action_focus_window,
    "create_panel": action_create_panel,
    "close_panel": action_close_panel,
}

BACKENDS = {
    "kitty": KITTY_ACTIONS,
    "tmux": TMUX_ACTIONS,
    "mock": MOCK_ACTIONS,
}


if BACKEND not in BACKENDS:
    respond(False, error=f"Unsupported backend: {BACKEND}")
    sys.exit(0)

ACTIONS = {**SHARED_ACTIONS, **BACKENDS[BACKEND]}

try:
    if ACTION not in ACTIONS:
        raise RuntimeError(f"Unsupported action: {ACTION}")
    respond(True, ACTIONS[ACTION]())
except Exception as error:
    respond(False, error=str(error))
