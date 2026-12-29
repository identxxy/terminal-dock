---
name: project-member
description: Start a co-session (a long-lived Claude Code or Codex session in tmux that the user directs and that reports to the user) for one part of a project, give it its role, brief and team, and record it in the project's agents/ folder and Terminal Dock's Sessions list. Use when the user asks to set up co-sessions or a project team, add a session for some part of a project ("建个 co-session 负责 eval", "开 S1 S2 S3", "拉一个 session 做 X"), or to record existing sessions as members of a project.
---

# Co-sessions

A co-session is a long-lived session that owns one part of a complex problem.
The user talks to it directly; it reports to the user and to the project's
manager (usually the session running this skill). The rules for co-sessions
(channels, message format, reporting) are in `~/.codex/AGENTS.md`, section
"Co-sessions"; this skill sets them up.

Two records, each with one job:

- **`<project>/agents/`** (the project's own record): the team table in
  `agents/README.md`, one brief per co-session in `agents/sessions/<name>.md`,
  each session's results in `agents/exp/<name>.md`. Create it with
  `agents-init` if it is missing.
- **Terminal Dock** (display only): who belongs to the project, a one-line
  role, and where the roadmap is. The dock's Sessions list shows the team with
  each agent's state (busy, waiting, idle), links the roadmap with the number
  of decisions it lists as pending, and opens everything side by side. Written
  with `project-admin.js` **of the machine you are running on**. Every dock
  keeps its own registry, so never write to another machine's dock.

```bash
A() { node ~/terminal-dock/scripts/project-admin.js "$@"; }
td() { if [ -x ~/.local/bin/td ]; then ~/.local/bin/td "$@"; else ~/terminal-dock/scripts/td "$@"; fi; }

A ls                                   # projects
A show NAME                            # members: host:%pane, session, program, title, role
A set NAME --about "one line" --roots local:/path/to/proj,vox-ht:/home/vox/proj
A set NAME --roadmap local:file:///path/to/reports/NAME-roadmap/index.html
A add NAME HOST:TARGET --role "one line"   # TARGET: %12, a session name, or /TITLE
A remove NAME HOST:%12
```

HOST is `local`, or `USER@local` for another user of this machine that `td ls`
lists. Sessions on another machine belong in the projects of that machine's dock;
`A add` refuses them. In `--roots` any host may appear.

If this machine has no `~/terminal-dock` (`td` alone is not a dock), skip every
`A` step, keep the records in `agents/`, and tell the user that the team does not
show in a dock.

## 1. The project and the manager

- `agents/` exists in the project's main checkout (else `agents-init`).
- `A ls`; if the project is missing, `A set` it: a short name, one line about
  its goal, its folder on each host.
- Record yourself as the manager: `A add NAME HOST:$TMUX_PANE --role "manager: ..."`
  and a row in the team table of `agents/README.md`.
- As manager you keep the roadmap (html-report skill, roadmap section). Create
  it now if the project has none, put its `file://` URL in
  `agents/README.md`, and record it with `A set NAME --roadmap HOST:URL` (HOST
  is the machine the file is on).

## 2. What the co-session is

From the user's request work out, and ask only for what is missing:

- **Name and role**: a short name (`S1`, `eval`) and one line saying what it
  owns. Roles must not overlap.
- **Where**: folder, and branch/worktree if sessions must not share a checkout.
  The session runs on this machine unless the user names another one, and runs
  GPU work over SSH where needed (u26, vox-ht, vox-iadc, s2, ...).
- **Program**: Claude Code (`claude`) by default; Codex (`codex`) if asked.
- **tmux session name**: `<project>-<name>`; it must not exist yet
  (`td ls local`).
- **Questions and deliverables**: what it should answer, in priority order,
  with dates.

Starting a session costs money and tokens: start only the co-sessions the
user asked for.

## 3. The brief

Write `agents/sessions/<name>.md` from `~/.codex/templates/agents/sessions/example.md`
(owns, known facts with links, questions with decision rules, deliverables),
add its row to the team table, and create its empty `agents/exp/<name>.md`.

## 4. The opening prompt

Short, in English; the brief carries the substance:

```
You are co-session <name> of the project "<NAME>" (<about>), working in <DIR> on <HOST>.
Your role: <ROLE>. Your manager is <manager session> (<how to reach it:
SendMessage name, or td send HOST:%PANE>).

Read <ROOT>/agents/README.md and your brief <ROOT>/agents/sessions/<name>.md
first, and follow "Co-sessions" in ~/.codex/AGENTS.md: log results in
<ROOT>/agents/exp/<name>.md, message the manager at results and when blocked.
The current team: `<show command>`.

<first task, or: Read the brief and the project, then wait for instructions.>
```

`<show command>` is `node ~/terminal-dock/scripts/project-admin.js show NAME`,
run on the machine whose dock holds the project; leave the line out if there is
no dock.
`<ROOT>` is the absolute path of the main checkout as seen from that host.

## 5. Start the session

Put the prompt and a launcher in a temporary folder on the co-session's host
and start a detached tmux session that runs it. The launcher runs in a login,
interactive shell so `claude` and `codex` are on PATH, and leaves a shell when
the agent exits. Starting a session with a command is the only tmux write
here: never type into a pane with `send-keys` or paste buffers.

```bash
# on the co-session's host (wrap in ssh HOST '...' for another host)
D=$(mktemp -d)
cat > "$D/prompt.md" <<'EOF'
...opening prompt...
EOF
cat > "$D/run.sh" <<EOF
prompt=\$(cat "$D/prompt.md"); rm -rf "$D"
claude "\$prompt"
exec "\$SHELL" -l
EOF
tmux new-session -d -s SESSION -c DIR "\$SHELL -li $D/run.sh"
```

For Codex use `codex "\$prompt"` in the launcher.

## 6. Record and check

- `A add NAME HOST:SESSION --role "<name>: <role>"` (the part before the colon
  is what the dock shows).
- `A show NAME` lists every member as live, not stale.
- After a few seconds, `td cat HOST:SESSION`: a new Claude Code
  may wait on the folder trust prompt or its first permission prompt. Do not
  answer it; tell the user, who can answer in the dock.
- Add the co-session to the roadmap's `sessions`.
- Tell the user its name, role and tmux session, and where to look: the dock
  has no separate Projects page. The project is a group in the **Sessions**
  list, above Other sessions, and appears within about 10 seconds; its `⋯` menu
  has **Open all**, which shows every member as split views.

## Existing sessions

To record sessions that already run, write their brief and team row and `add`
them; to drop one, `remove` it and mark its row in the team table as ended.
Tell an existing session about its role with SendMessage or `td send` only
when the user asks.
