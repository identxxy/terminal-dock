import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { inputNeedle, locateInputs } = require("../public/modules/input-history.js");

test("input needle is the first non-empty line, collapsed and capped", () => {
  assert.equal(inputNeedle("\n\n  fix   the\ttest\nsecond line"), "fix the test");
  assert.equal(inputNeedle("x".repeat(80)).length, 40);
  assert.equal(inputNeedle("   \n  "), "");
});

test("inputs are located in order, repeated prompts included", () => {
  const lines = [
    "$ claude",
    "> fix the failing test in tests/api.test.mjs please",
    "Working on it…",
    "> 继续",
    "Done.",
    "> 继续",
    "More.",
    ""
  ];
  const entries = [
    { text: "fix the failing test in tests/api.test.mjs please" },
    { text: "继续" },
    { text: "继续" },
    { text: "never sent to this pane" }
  ];
  assert.deepEqual(locateInputs(lines, entries), [1, 3, 5, -1]);
});

test("a prompt is found at any width it was wrapped at", () => {
  const entries = [{ text: "检查一下 window resize 之后 history 栏为什么找不到输入位置" }, { text: "please refactor the renderer so paragraphs survive" }];
  const lines = [
    "❯ 检查一下 window",
    "  resize 之后 history",
    "  栏为什么找不到输入位置",
    "● ok",
    "❯ please refactor the rend",
    "erer so paragraphs survive",
    "● ok"
  ];
  assert.deepEqual(locateInputs(lines, entries), [0, 4]);
});

test("an older entry that scrolled off does not block later ones", () => {
  const lines = ["> second", "> third"];
  assert.deepEqual(locateInputs(lines, [{ text: "first" }, { text: "second" }, { text: "third" }]), [-1, 0, 1]);
});

test("after a redraw printed the transcript again the last copy counts", () => {
  const lines = ["> second", "● b", "> first", "● a", "> second", "● b"];
  assert.deepEqual(locateInputs(lines, [{ text: "first" }, { text: "second" }]), [2, 4]);
});

test("only typed text counts, not a quote of it or a longer input", () => {
  const lines = ["● You asked: run the tests", "$ yarn test", "vox@host:~$ run the tests", "In [3]: y", "● y"];
  assert.deepEqual(locateInputs(lines, [{ text: "run the tests" }, { text: "y" }]), [2, 3]);
});

test("colours and hyperlinks in the capture do not hide an echo", () => {
  const lines = [
    "\x1b[38;5;246m❯ \x1b[39m\x1b[48;5;237mcompare \x1b[1mboth\x1b[0m runs   \x1b[49m",
    "● \x1b]8;;https://example.com/#run\x1b\\run\x1b]8;;\x1b\\"
  ];
  assert.deepEqual(locateInputs(lines, [{ text: "compare both runs" }, { text: "run" }]), [0, -1]);
});
