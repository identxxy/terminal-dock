import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import runner from "../server/helper_runner.js";
import watcher from "../server/tmux_watcher.js";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

test("input reaches a pane whose only client is the dock's read-only watcher", { skip: !hasTmux }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "krd-in-"));
  const socket = path.join(dir, "s");
  const tmux = (...args) => execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], { encoding: "utf8" }).trim();
  const paneId = tmux("new-session", "-d", "-P", "-F", "#{pane_id}", "-x", "80", "-y", "24", "cat");
  const [command, ...args] = watcher.controlClientArgv({ transport: "local" }, { socket, sessionId: tmux("display-message", "-p", "-t", paneId, "#{session_id}") });
  const client = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
  try {
    while (tmux("list-clients", "-F", "#{client_readonly}") !== "1") {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const helperSource = await readFile(new URL("../server/remote_helper.py", import.meta.url), "utf8");
    const act = (action, payload) => runner.runHelperAction({ transport: "local", backend: "tmux" }, action, { socket, windowId: Number(paneId.slice(1)), ...payload }, { helperSource });
    await act("send_text", { text: "typed", appendNewline: true });
    await act("send_key", { keys: ["x", "enter"], repeat: 1 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    // cat repeats each line it gets, so a line shows twice once Enter arrived.
    const lines = tmux("capture-pane", "-p", "-t", paneId).split("\n").filter(Boolean);
    assert.deepEqual(lines, ["typed", "typed", "x", "x"]);
  } finally {
    client.kill();
    tmux("kill-server");
    await rm(dir, { recursive: true, force: true });
  }
});
