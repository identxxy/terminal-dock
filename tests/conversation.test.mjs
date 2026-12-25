import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { agentState, buildBlocks, createConversation, describeInput, mergePage, queuedPrompts, statusRows, trimOldest } = require("../public/modules/conversation.js");

const item = (at, kind, extra = {}) => ({ id: `${at}:0`, at, time: "", kind, text: "", more: false, ...extra });
const page = (start, end, items, extra = {}) => ({ session: "s", start, end, size: 100, items, status: "busy", ...extra });

test("pages merge in file order, overlap once, and a new session replaces them", () => {
  const conversation = createConversation();
  assert.equal(mergePage(conversation, page(40, 60, [item(40, "prompt"), item(50, "text")])), true);
  assert.equal(mergePage(conversation, page(60, 80, [item(70, "text")])), true);
  assert.equal(mergePage(conversation, page(10, 40, [item(10, "prompt"), item(20, "text")])), true);
  assert.equal(mergePage(conversation, page(60, 80, [item(70, "text")])), false, "nothing new");
  assert.deepEqual(conversation.items.map((entry) => entry.at), [10, 20, 40, 50, 70]);
  assert.deepEqual([conversation.start, conversation.end], [10, 80]);
  mergePage(conversation, page(0, 5, [item(0, "prompt")]));
  assert.deepEqual(conversation.items.map((entry) => entry.at), [0], "a page apart from the loaded range replaces it");
  mergePage(conversation, page(90, 95, [item(90, "prompt")], { session: "t" }));
  assert.deepEqual([conversation.session, conversation.items.length], ["t", 1]);
});

test("consecutive tool calls form one block with their results", () => {
  const blocks = buildBlocks([
    item(1, "prompt", { text: "go" }),
    item(2, "tool", { tool: "a", name: "Bash" }),
    item(3, "thinking", { text: "hm" }),
    item(4, "tool", { tool: "b", name: "Edit" }),
    item(5, "result", { tool: "a", error: true }),
    item(6, "tool", { tool: "c", name: "Bash" }),
    item(7, "text", { text: "done" }),
    item(8, "tool", { tool: "d", name: "Agent" })
  ]);
  assert.deepEqual(blocks.map((block) => block.kind), ["prompt", "tools", "text", "tools"]);
  assert.equal(blocks[1].label, "2 commands · 1 edit");
  assert.equal(blocks[1].errors, 1);
  assert.equal(blocks[1].tools[0].result.at, 5);
  assert.equal(blocks[1].tools.at(-1).result, null);
});

test("queued prompts show until the agent takes them", () => {
  const enqueue = (at, text, system = false) => item(at, "queue", { op: "enqueue", text, system });
  const items = [item(0, "queue", { op: "dequeue" }), enqueue(1, "<task-notification>", true), enqueue(2, "first"), enqueue(3, "second")];
  assert.deepEqual(queuedPrompts(items).map((entry) => entry.text), ["first", "second"]);
  items.push(item(4, "queue", { op: "dequeue" }), item(5, "queue", { op: "remove", text: "first" }));
  assert.deepEqual(queuedPrompts(items).map((entry) => entry.text), ["second"]);
  items.push(item(6, "prompt", { text: "second" }));
  assert.deepEqual(queuedPrompts(items), []);
});

test("a dialog on the screen means waiting; an answered one does not", () => {
  const conversation = createConversation();
  mergePage(conversation, page(0, 10, [item(1, "tool", { tool: "q", name: "Bash" })], { dialog: true, screen: "1. Yes" }));
  assert.equal(agentState(conversation), "waiting");
  assert.equal(mergePage(conversation, page(10, 10, [], { dialog: false, status: "waiting" })), true, "the change is drawn");
  assert.deepEqual([agentState(conversation), conversation.screen], ["busy", ""]);
  mergePage(conversation, page(10, 10, [], { status: "idle" }));
  assert.equal(agentState(conversation), "idle");
});

test("the tail is known, and an interrupt ends the turn", () => {
  const conversation = createConversation();
  mergePage(conversation, page(80, 100, [item(80, "prompt"), item(90, "text")]));
  assert.equal(conversation.tail, true);
  mergePage(conversation, page(60, 80, [item(70, "text")]));
  assert.equal(conversation.tail, true, "older rows do not change it");
  mergePage(conversation, page(100, 110, [item(100, "note", { text: "Interrupted" })], { size: 130 }));
  assert.equal(conversation.tail, false, "more rows follow");
  assert.equal(agentState(conversation), "idle");
  trimOldest(conversation, 2);
  assert.deepEqual([conversation.start, conversation.items.length], [90, 2]);
});

test("tool input is shown by its parts", () => {
  assert.deepEqual(describeInput("Bash", '{"command":"ls","description":"List","timeout":5}').map((part) => [part.label, part.text]), [["command", "ls"], ["timeout", "5"]]);
  assert.deepEqual(describeInput("Edit", '{"file_path":"/a","old_string":"x","new_string":"y"}').map((part) => part.style), ["", "removed", "added"]);
  assert.deepEqual(describeInput("Bash", '{"command":"cut'), [{ label: "input", text: '{"command":"cut', style: "" }]);
});

test("the status line keeps its rows and drops the hints Chat has buttons for", () => {
  const line = "  \u001b[36mOpus\u001b[0m │ ctx 60%";
  assert.deepEqual(statusRows(`${line}\n  \u001b[33m⏵⏵ auto mode on \u001b[38;5;248m(shift+tab to cycle) · esc to interrupt · 1 shell · ← 1 agent\u001b[39m`), [line, "1 shell · ← 1 agent\u001b[39m"]);
  assert.deepEqual(statusRows(`${line}\n  ⏵⏵ auto mode on (shift+tab to cycle)`), [line]);
  assert.deepEqual(statusRows("  ? for shortcuts"), []);
  assert.deepEqual(statusRows(""), []);
});
