import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const { validateResult } = require("../server/backend_contract.js");
const { createHelperInvocation } = require("../server/helper_runner.js");
const run = promisify(execFile);
const SOURCE = await readFile(new URL("../server/remote_helper.py", import.meta.url), "utf8");

// A home with one session file, and a tmux that names the pane's command and shows a screen.
async function fakeHost(t, rows, { command = "claude", screen = "", status = "busy" } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "td-conversation-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, ".claude/projects/p/s1.jsonl");
  const states = path.join(home, ".local/state/terminal-dock/panes");
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(states, { recursive: true });
  await writeFile(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  await writeFile(path.join(states, "3.json"), JSON.stringify({ status, transcriptPath: file }));
  await writeFile(path.join(states, "4.json"), JSON.stringify({ status: "busy", transcriptPath: "/etc/hostname" }));
  const tmuxBinary = path.join(home, "tmux");
  await writeFile(tmuxBinary, `#!/bin/sh\ncase "$*" in *capture-pane*) cat "${home}/screen" ;; *) echo ${command} ;; esac\n`);
  await writeFile(path.join(home, "screen"), screen);
  // The helper wants the socket to exist; without it, it would look for a real tmux server.
  await writeFile(path.join(home, "sock"), "");
  await chmod(tmuxBinary, 0o755);
  const call = async (action, payload) => {
    const invocation = createHelperInvocation({ transport: "local", backend: "tmux", tmuxBinary }, action, { socket: path.join(home, "sock"), windowId: 3, ...payload }, SOURCE);
    const child = run(invocation.command, invocation.args, { env: { ...process.env, HOME: home }, maxBuffer: 4 * 1024 * 1024 });
    child.child.stdin.end(invocation.stdin);
    const reply = JSON.parse((await child).stdout);
    assert.equal(reply.ok, true, reply.error);
    assert.deepEqual(validateResult(action, reply.data), []);
    return reply.data;
  };
  return { call, file };
}

const user = (content, extra = {}) => ({ type: "user", timestamp: "t", message: { role: "user", content }, ...extra });
const assistant = (...content) => ({ type: "assistant", timestamp: "t", message: { role: "assistant", content } });

test("a session file becomes conversation items; unknown and internal rows are skipped", async (t) => {
  const { call } = await fakeHost(t, [
    { type: "mode", mode: "x" },
    user("first", { origin: { kind: "human" } }),
    user("caveat", { isMeta: true }),
    user("from a subagent", { isSidechain: true }),
    assistant({ type: "thinking", thinking: "" }),
    assistant({ type: "tool_use", id: "a", name: "Bash", input: { command: "ls", description: "List" } }),
    user([{ type: "tool_result", tool_use_id: "a", is_error: true, content: [{ type: "text", text: "x".repeat(900) }] }]),
    { type: "attachment", timestamp: "t", attachment: { type: "queued_command", prompt: "sent meanwhile", origin: { kind: "human" } } },
    user("<command-name>/compact</command-name>\n<command-args>now</command-args>"),
    { type: "system", subtype: "compact_boundary", timestamp: "t" },
    user("the summary", { isCompactSummary: true }),
    user('<pasted_content id="1">\npasted\n</pasted_content>\nmine'),
    user(`<task-notification><summary>Background command "a &lt; b &amp;&amp;\n${"x ".repeat(200)}" completed (exit code 0)</summary></task-notification>`, { origin: { kind: "task-notification" } }),
    assistant({ type: "new_block" }, { type: "text", text: "**done**" })
  ]);
  const page = await call("get_conversation", {});
  assert.deepEqual(page.items.map((item) => [item.kind, item.text.slice(0, 20)]), [
    ["prompt", "first"], ["tool", "List"], ["result", "x".repeat(20)], ["prompt", "sent meanwhile"], ["command", "/compact now"],
    ["compact", "Conversation compact"], ["summary", "the summary"], ["prompt", "pasted\nmine"],
    ["note", "Background command \""], ["text", "**done**"]
  ]);
  const note = page.items.find((item) => item.kind === "note").text;
  assert.ok(note.startsWith('Background command "a < b && x') && note.endsWith('completed (exit code 0)') && note.length < 170, note);
  const result = page.items[2];
  assert.deepEqual([result.error, result.more, result.text.length], [true, true, 600]);
  const whole = await call("get_conversation_item", { session: "s1", at: result.at });
  assert.equal(whole.blocks[0].text.length, 900);
  const prompts = await call("get_conversation_prompts", {});
  assert.deepEqual(prompts.prompts.map((item) => item.text), ["first", "sent meanwhile", "pasted\nmine"]);
});

test("pages walk the file both ways, and a half-written row waits", async (t) => {
  const { call, file } = await fakeHost(t, Array.from({ length: 50 }, (_, index) => user(`p${index}`)));
  const newest = await call("get_conversation", { limit: 20 });
  assert.deepEqual([newest.items.length, newest.items.at(-1).text, newest.end], [20, "p49", newest.size]);
  const older = await call("get_conversation", { limit: 20, session: "s1", before: newest.start });
  assert.deepEqual([older.items[0].text, older.items.at(-1).text, older.end], ["p10", "p29", newest.start]);
  const row = `${JSON.stringify(user("late"))}\n`;
  await writeFile(file, row.slice(0, 30), { flag: "a" });
  assert.equal((await call("get_conversation", { session: "s1", after: newest.end })).items.length, 0);
  await writeFile(file, row.slice(30), { flag: "a" });
  assert.deepEqual((await call("get_conversation", { session: "s1", after: newest.end })).items.map((item) => item.text), ["late"]);
  const other = await call("get_conversation", { session: "gone", after: 10 });
  assert.deepEqual([other.reset, other.items.at(-1).text], [true, "late"]);
});

test("only the pane's own session file is read", async (t) => {
  const { call } = await fakeHost(t, [user("x")]);
  assert.equal((await call("get_conversation", { windowId: 4 })).available, false, "a path outside ~/.claude/projects");
  assert.equal((await call("get_conversation", { windowId: 9 })).available, false, "no state");
  const shell = await fakeHost(t, [user("x")], { command: "bash" });
  assert.equal((await shell.call("get_conversation", {})).available, false, "the agent has exited");
});

test("a dialog is recognised on the screen and sent with it", async (t) => {
  const rule = "─".repeat(40);
  const idle = `● done\n${rule}\n❯ esc to cancel is only typed here\n${rule}\n  Haiku │ ~/p\n  auto mode on · esc to interrupt\n\n\n`;
  const ask = `● earlier reply\n  ⎿  Waiting…\n${rule}\n Bash command\n touch x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n tab to amend · esc to cancel\n`;
  const screenOf = async (screen, payload = {}, status = "busy") => {
    const page = await (await fakeHost(t, [user("x")], { screen, status })).call("get_conversation", payload);
    return [page.dialog, page.screen.split("\n")[0]];
  };
  assert.deepEqual(await screenOf(idle), [false, ""]);
  assert.deepEqual(await screenOf(idle, { screen: true }), [false, "❯ esc to cancel is only typed here"]);
  assert.deepEqual(await screenOf(idle, {}, "waiting"), [false, ""], "the hook's status is out of date once the input box is back");
  assert.deepEqual(await screenOf(ask), [true, " Bash command"]);
  const modeOf = async (line) => (await (await fakeHost(t, [user("x")], { screen: `${rule}\n❯ \n${rule}\n  Haiku\n${line}\n`, status: "idle" })).call("get_conversation", {})).mode;
  assert.equal(await modeOf("  ⏵⏵ accept edits on (shift+tab to cycle)"), "accept edits");
  assert.equal(await modeOf("  ⏸ plan mode on (shift+tab to cycle)"), "plan");
  assert.equal(await modeOf("  ? for shortcuts"), "");


  const statusOf = async (input, below) => (await (await fakeHost(t, [user("x")], { screen: `● done\n${rule}\n${input}\n${rule}\n${below}\n\n`, status: "idle" })).call("get_conversation", {})).statusline;
  const line = "\u001b[39m  \u001b[36mOpus\u001b[0m │ ctx 60%";
  assert.equal(await statusOf("❯ ", `${line}                      ✔ Update installed\n  ⏵⏵ auto mode on`), `${line}   ✔ Update installed\n  ⏵⏵ auto mode on`, "with its colours; padding shrinks");
  const link = "  \u001b]8;;https://example.com\u001b\\PR 12\u001b]8;;\u001b\\";
  assert.equal(await statusOf("❯ ", link), link, "links stay");
  assert.equal(await statusOf("❯ /mo", "  /model   Set the model\n  /mobile  Phone app"), "", "suggestions are not a status line");
  assert.deepEqual(await screenOf(" Pick one\n ❯ a\n", {}, "waiting"), [true, " Pick one"], "no known keys, but the hook says so");
});

test("the suggested next prompt is the dim text of the empty input box", async (t) => {
  const rule = "─".repeat(40);
  const suggestionOf = async (box) => (await (await fakeHost(t, [user("x")], { screen: `● done\n${rule}\n${box}\n${rule}\n  Haiku\n`, status: "idle" })).call("get_conversation", {})).suggestion;
  assert.equal(await suggestionOf("\u001b[39m❯\u00a0\u001b[2m把改动\u001b[0m \u001b[2mcommit\u001b[0m \u001b[2m一下\u001b[0m"), "把改动 commit 一下");
  assert.equal(await suggestionOf("\u001b[39m❯\u00a0"), "", "nothing suggested");
  assert.equal(await suggestionOf("\u001b[39m❯\u00a0commit it"), "", "a draft");
  assert.equal(await suggestionOf("\u001b[39m❯\u00a0run \u001b[2m(hint)\u001b[0m"), "", "a draft with a hint behind it");
  assert.equal(await suggestionOf("\u001b[38;5;248m❯\u00a0\u001b[2m\u001b[39mPress up to edit queued messages\u001b[0m"), "");
  assert.equal(await suggestionOf('\u001b[39m❯\u00a0\u001b[2mTry "write a test for <filepath>"\u001b[0m'), "");
});
