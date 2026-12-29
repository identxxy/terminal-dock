import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";

import peer from "../server/local_peer.js";

test("the socket's owner is read from netstat, also with spaces in the process name", () => {
  const rows = [
    "Proto Recv-Q Send-Q  Local Address  Foreign Address  (state)  rxbytes  txbytes  rhiwat  shiwat  process:pid  state",
    "tcp4       0      0  127.0.0.1.3040         127.0.0.1.51488        ESTABLISHED  1  2  3  4  node:54744  00102 00000104",
    "tcp4       0      0  127.0.0.1.51488        127.0.0.1.3040         ESTABLISHED  1  2  3  4  Google Chrome He:468  00182 00000008"
  ].join("\n");
  assert.equal(peer.pidFromNetstat(rows, "127.0.0.1.51488", "127.0.0.1.3040"), 468);
  assert.equal(peer.pidFromNetstat(rows, "127.0.0.1.3040", "127.0.0.1.51488"), 54744);
  assert.equal(peer.pidFromNetstat(rows, "127.0.0.1.5148", "127.0.0.1.3040"), 0);
});

test("the socket's owner is read from /proc/net/tcp", () => {
  const rows = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:0BE0 0100007F:C920 01 00000000:00000000 00:00000000 00000000  1000        0 1 1",
    "   1: 0100007F:C920 0100007F:0BE0 01 00000000:00000000 00:00000000 00000000  1001        0 2 1"
  ].join("\n");
  assert.equal(peer.uidFromProcNet(rows, peer.procAddress("127.0.0.1", 51488), peer.procAddress("127.0.0.1", 3040)), 1001);
  assert.equal(peer.uidFromProcNet(rows, peer.procAddress("127.0.0.1", 1), peer.procAddress("127.0.0.1", 3040)), null);
});

test("a real connection belongs to this process's account", { skip: !["darwin", "linux"].includes(process.platform) }, async () => {
  for (const host of ["127.0.0.1", "::1"]) {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, host, resolve));
    const accepted = new Promise((resolve) => server.once("connection", resolve));
    const client = net.connect(server.address().port, host);
    assert.equal(await peer.peerUid(await accepted), process.getuid(), host);
    client.destroy();
    server.close();
  }
});
