"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Supervised } = require("../src/supervisor");

const node = process.execPath;
const quiet = () => {};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("restarts a crashing process with backoff", async () => {
  const s = new Supervised({ name: "crash", command: node, args: ["-e", "process.exit(3)"], env: process.env, minBackoffMs: 20, output: quiet });
  s.start();
  await wait(400);
  await s.stop(1000);
  assert.ok(s.restarts >= 2, `expected restarts, got ${s.restarts}`);
  assert.ok(s.logs.some((l) => l.includes("exited (code 3)")), s.logs.join("|"));
});

test("does not restart after a fatal exit code", async () => {
  const s = new Supervised({ name: "fatal", command: node, args: ["-e", "process.exit(78)"], env: process.env, minBackoffMs: 20, fatalExitCodes: [78], output: quiet });
  s.start();
  await wait(300);
  assert.equal(s.restarts, 0);
  assert.match(s.status().fatal, /78/);
  assert.equal(s.status().running, false);
});

test("stop() terminates a long-running child; restart() starts a new one", async () => {
  const s = new Supervised({ name: "long", command: node, args: ["-e", "setInterval(()=>{},1000)"], env: process.env, output: quiet });
  s.start();
  await wait(100);
  const pid1 = s.status().pid;
  await s.restart(1000);
  await wait(50);
  const pid2 = s.status().pid;
  assert.ok(pid1 && pid2 && pid1 !== pid2);
  await s.stop(1000);
  assert.equal(s.status().running, false);
  await wait(100);
  assert.equal(s.status().running, false, "must not respawn after stop()");
});

test("captures output lines with a prefix", async () => {
  const s = new Supervised({ name: "echo", command: node, args: ["-e", "console.log('a\\nb'); setInterval(()=>{},1000)"], env: process.env, output: quiet });
  s.start();
  await wait(200);
  await s.stop(1000);
  assert.ok(s.logs.includes("[echo] a") && s.logs.includes("[echo] b"), s.logs.join("|"));
});
