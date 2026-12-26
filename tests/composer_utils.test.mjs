import assert from "node:assert/strict";
import test from "node:test";

import composerUtils from "../public/modules/composer-utils.js";

const {
  SPECIAL_KEY_GROUPS,
  flattenSpecialKeys,
  getSpecialKeyById,
  specialKeysFor,
  shouldSendWithoutEnterOnKeydown,
  getLiveKeyOnKeydown,
  getPassthroughKeyOnKeydown,
  isSuggestionKey,
  shouldSubmitOnKeydown
} = composerUtils;

test("live keys turn one keydown into one send-key name", () => {
  const down = (key, overrides = {}) => ({ key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false, ...overrides });
  assert.equal(getLiveKeyOnKeydown(down("a")), "a");
  // Shift on a printable key is already in event.key, so "A" stays "A" and "!" stays "!".
  assert.equal(getLiveKeyOnKeydown(down("A", { shiftKey: true })), "A");
  assert.equal(getLiveKeyOnKeydown(down("!", { shiftKey: true })), "!");
  assert.equal(getLiveKeyOnKeydown(down("+", { shiftKey: true })), "+");
  assert.equal(getLiveKeyOnKeydown(down(" ")), "space");
  assert.equal(getLiveKeyOnKeydown(down("Enter")), "enter");
  assert.equal(getLiveKeyOnKeydown(down("Escape")), "escape");
  assert.equal(getLiveKeyOnKeydown(down("Backspace")), "backspace");
  assert.equal(getLiveKeyOnKeydown(down("ArrowUp")), "up");
  assert.equal(getLiveKeyOnKeydown(down("PageDown")), "page_down");
  assert.equal(getLiveKeyOnKeydown(down("F5")), "f5");
  assert.equal(getLiveKeyOnKeydown(down("c", { ctrlKey: true })), "ctrl+c");
  assert.equal(getLiveKeyOnKeydown(down("C", { ctrlKey: true, shiftKey: true })), "ctrl+shift+c");
  assert.equal(getLiveKeyOnKeydown(down("Tab", { shiftKey: true })), "shift+tab");
  assert.equal(getLiveKeyOnKeydown(down("ArrowLeft", { altKey: true })), "alt+left");
  assert.equal(getLiveKeyOnKeydown(down("x", { ctrlKey: true, altKey: true })), "ctrl+alt+x");
  // Cmd combos, IME composition and lone modifiers stay with the browser.
  assert.equal(getLiveKeyOnKeydown(down("v", { metaKey: true })), null);
  assert.equal(getLiveKeyOnKeydown(down("a", { isComposing: true })), null);
  for (const key of ["Shift", "Control", "Alt", "Meta", "CapsLock", "Dead", "Unidentified", "Process", "F13"]) {
    assert.equal(getLiveKeyOnKeydown(down(key)), null, key);
  }
});

test("Enter submits, Shift+Enter inserts a newline, Alt+Enter sends without Enter", () => {
  const key = (overrides) => ({ key: "Enter", shiftKey: false, altKey: false, isComposing: false, ...overrides });
  assert.equal(shouldSubmitOnKeydown(key({})), true);
  assert.equal(shouldSubmitOnKeydown(key({ shiftKey: true })), false);
  assert.equal(shouldSubmitOnKeydown(key({ altKey: true })), false);
  assert.equal(shouldSubmitOnKeydown(key({ isComposing: true })), false);
  assert.equal(shouldSendWithoutEnterOnKeydown(key({ altKey: true })), true);
  assert.equal(shouldSendWithoutEnterOnKeydown(key({})), false);
  assert.equal(shouldSendWithoutEnterOnKeydown(key({ altKey: true, isComposing: true })), false);
});

test("special key menu groups agent keys by program and keeps terminal controls", () => {
  const keys = flattenSpecialKeys(SPECIAL_KEY_GROUPS);
  const ids = keys.map((item) => item.id);

  assert.deepEqual(SPECIAL_KEY_GROUPS.map((group) => group.label), ["Claude Code", "Codex", "Terminal", "Line editing", "Navigation"]);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  // Claude Code keys lead because they are the most used on phones.
  assert.deepEqual(ids.slice(0, 4), ["claude-shift-tab", "claude-esc-esc", "claude-ctrl-b", "claude-send-now"]);
  for (const id of ["codex-shift-tab", "codex-tab", "codex-shift-left", "escape", "tab", "ctrl-c", "ctrl-d", "ctrl-d-twice",
    "backspace", "delete", "ctrl-a", "ctrl-e", "ctrl-k", "ctrl-l", "ctrl-u", "ctrl-w", "arrow-up", "arrow-down"]) {
    assert.ok(ids.includes(id), id);
  }
  for (const item of keys) {
    assert.ok(item.keys ? Array.isArray(item.keys) && item.keys.length > 1 && !item.key : typeof item.key === "string", item.id);
  }
});

test("special key lookup returns kitty key payloads, chords and repeats", () => {
  assert.equal(getSpecialKeyById("tab").key, "tab");
  assert.equal(getSpecialKeyById("ctrl-a").key, "ctrl+a");
  assert.equal(getSpecialKeyById("arrow-left").key, "left");
  assert.equal(getSpecialKeyById("codex-shift-left").key, "shift+left");
  assert.equal(getSpecialKeyById("claude-ctrl-b").key, "ctrl+b");
  assert.deepEqual(getSpecialKeyById("claude-send-now").keys, ["ctrl+x", "ctrl+s"]);
  assert.deepEqual(getSpecialKeyById("claude-kill-agents").keys, ["ctrl+x", "ctrl+k"]);
  assert.deepEqual([getSpecialKeyById("claude-esc-esc").key, getSpecialKeyById("claude-esc-esc").repeat], ["escape", 2]);
  assert.equal(getSpecialKeyById("ctrl-d-twice").repeat, 2);
  assert.equal(getSpecialKeyById("missing"), null);
});

test("a pane's keys are those of its program; the rest is one step away", () => {
  const ids = (groups) => groups.flatMap((group) => group.keys.map((item) => item.id));
  const claude = specialKeysFor("claude");
  assert.deepEqual(claude.quick.map((item) => [item.id, item.short, item.key]), [["escape", "Stop", "escape"], ["claude-shift-tab", "Mode", "shift+tab"]]);
  assert.deepEqual(claude.main.map((group) => group.label), ["Claude Code"]);
  assert.deepEqual(claude.more.map((group) => group.label), ["Terminal", "Line editing", "Navigation"]);
  assert.ok(!ids(claude.main).includes("claude-shift-tab"), "a quick key is not repeated in the menu");

  const chat = specialKeysFor("claude", { chat: true });
  const hidden = ids(claude.main).filter((id) => !ids(chat.main).includes(id));
  assert.deepEqual(hidden.sort(), ["claude-ctrl-o", "claude-ctrl-r", "claude-ctrl-t"]);

  const shell = specialKeysFor("");
  assert.deepEqual(shell.main.map((group) => group.label), ["Terminal"]);
  assert.ok(ids(shell.more).includes("claude-ctrl-b") && ids(shell.more).includes("codex-tab"), "an agent behind ssh stays reachable");
  assert.deepEqual(specialKeysFor("other").main.map((group) => group.label), ["Terminal"]);
});

test("arrow keys and Esc pass through to the pane only while the composer is empty and unmodified", () => {
  const key = (name, overrides = {}) => ({ key: name, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...overrides });
  assert.equal(getPassthroughKeyOnKeydown(key("ArrowUp"), ""), "up");
  assert.equal(getPassthroughKeyOnKeydown(key("ArrowDown"), ""), "down");
  assert.equal(getPassthroughKeyOnKeydown(key("ArrowLeft"), ""), "left");
  assert.equal(getPassthroughKeyOnKeydown(key("ArrowRight"), ""), "right");
  assert.equal(getPassthroughKeyOnKeydown(key("ArrowUp"), "draft"), null);
  assert.equal(getPassthroughKeyOnKeydown(key("ArrowUp", { shiftKey: true }), ""), null);
  assert.equal(getPassthroughKeyOnKeydown(key("ArrowUp", { isComposing: true }), ""), null);
  assert.equal(getPassthroughKeyOnKeydown(key("Escape"), ""), "escape");
  assert.equal(getPassthroughKeyOnKeydown(key("Escape"), "draft"), null);
  assert.equal(getPassthroughKeyOnKeydown(key("Tab"), ""), null);
});

test("Tab and → take over a suggested prompt only while the composer is empty", () => {
  const key = (name, overrides = {}) => ({ key: name, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false, ...overrides });
  assert.equal(isSuggestionKey(key("Tab"), ""), true);
  assert.equal(isSuggestionKey(key("ArrowRight"), ""), true);
  assert.equal(isSuggestionKey(key("Tab"), "draft"), false);
  assert.equal(isSuggestionKey(key("Tab", { shiftKey: true }), ""), false);
  assert.equal(isSuggestionKey(key("Tab", { isComposing: true }), ""), false);
  assert.equal(isSuggestionKey(key("Enter"), ""), false);
});
