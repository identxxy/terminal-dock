import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createTargetStore, dockTarget, hostAlias, hostTarget, normalizeTarget } from "../server/targets.js";

async function withStore(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "krd-targets-"));
  try {
    await run(createTargetStore(path.join(dir, "targets.json")), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("normalizeTarget infers ssh transport from sshTarget", () => {
  const target = normalizeTarget({ name: "gpu", sshTarget: "gpu-box", backend: "tmux" });
  assert.equal(target.transport, "ssh");
  assert.equal(target.socketPattern, "");
  assert.throws(() => normalizeTarget({ sshTarget: "x" }), /name is required/);
  assert.throws(() => normalizeTarget({ name: "x", transport: "ssh" }), /SSH target is required/);
});

test("a new store seeds one local target and keeps a local target when none is saved", async () => {
  await withStore(async (store, dir) => {
    const seeded = await store.read();
    assert.equal(seeded.targets.length, 1);
    assert.equal(seeded.targets[0].transport, "local");
    assert.equal(seeded.lastSelectedTargetId, "local");

    await store.write({ lastSelectedTargetId: "gpu", targets: [{ id: "gpu", name: "gpu", sshTarget: "gpu-box", backend: "tmux" }] });
    const repaired = await store.read();
    assert.deepEqual(repaired.targets.map((target) => target.id), ["local", "gpu"]);
    assert.equal(JSON.parse(await readFile(path.join(dir, "targets.json"), "utf8")).targets.length, 2);
  });
});

test("upsert, select and resolve round-trip through the file", async () => {
  await withStore(async (store) => {
    const created = await store.upsert({ name: "gpu", sshTarget: "gpu-box", backend: "tmux" });
    assert.match(created.id, /^target-/);
    const updated = await store.upsert({ id: created.id, name: "gpu 2", sshTarget: "gpu-box", backend: "tmux" });
    assert.equal(updated.id, created.id);
    const read = await store.read();
    assert.equal(read.targets.find((target) => target.id === created.id).name, "gpu 2");
    assert.equal(read.lastSelectedTargetId, "local", "saving settings does not switch the dock");

    await store.select("local");
    assert.equal((await store.read()).lastSelectedTargetId, "local");
    await assert.rejects(store.select("nope"), /Target not found/);

    assert.equal((await store.resolve({ targetId: created.id })).name, "gpu 2");
    assert.equal((await store.resolve({ target: { name: "adhoc" } })).name, "adhoc");
    await assert.rejects(store.resolve({ targetId: "missing" }), /was not found/);
    await assert.rejects(store.resolve({}), /targetId or target payload/);
  });
});

test("a local target can belong to another account on the machine", async () => {
  const other = normalizeTarget({ id: "o", name: "other", backend: "tmux", user: " other-user " });
  assert.equal(other.user, "other-user");
  assert.equal(normalizeTarget({ name: "me", user: os.userInfo().username }).user, "", "the dock's own account needs no ssh");
  assert.equal(normalizeTarget({ name: "gpu", sshTarget: "gpu-box", user: "x" }).user, "");
  assert.throws(() => normalizeTarget({ name: "x", user: "-oProxyCommand=x" }), /Invalid user name/);

  const own = normalizeTarget({ id: "me", name: "me", backend: "tmux" });
  const gpu = normalizeTarget({ id: "gpu", name: "gpu", sshTarget: "gpu-box", backend: "tmux" });
  for (const target of [own, other, gpu]) {
    const alias = hostAlias(target);
    assert.equal(dockTarget([own, other, gpu], alias).id, target.id);
    assert.equal(hostAlias(hostTarget(alias)), alias);
  }
  assert.equal(hostAlias(other), "other-user@local");

  await withStore(async (store) => {
    await store.write({ targets: [other] });
    assert.deepEqual((await store.read()).targets.map((target) => target.id), ["local", "o"]);
  });
});

test("kitty targets of older versions are left out", async () => {
  await withStore(async (store) => {
    const kitty = { id: "local", name: "Local Kitty", transport: "local", backend: "kitty" };
    await store.write({ lastSelectedTargetId: "local", targets: [kitty] });
    const fresh = await store.read();
    assert.deepEqual(fresh.targets.map((target) => [target.id, target.backend]), [["local", "tmux"]]);

    await store.write({ lastSelectedTargetId: "local", targets: [kitty, { id: "t", name: "tmux", transport: "local", backend: "tmux" }] });
    const kept = await store.read();
    assert.deepEqual([kept.targets.map((target) => target.id), kept.lastSelectedTargetId], [["t"], "t"]);
  });
});
