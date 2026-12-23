import test from "node:test";
import assert from "node:assert/strict";
import { validateEvent, validateReply } from "../src/contract/index.mjs";
import { createBackoff } from "../src/ports/index.mjs";
import * as testing from "../src/testing/index.mjs";
import {
  createFakeAtomicWrite,
  createFakeClock,
  createFakeHost,
  createFakeRandom,
  makeEvent,
} from "../src/testing/fakes/index.mjs";

test("the testing entry re-exports every fake", () => {
  for (const name of ["createFakeAtomicWrite", "createFakeClock", "createFakeHost", "createFakeRandom", "makeEvent"]) {
    assert.equal(typeof testing[name], "function", name);
  }
});

test("the fake clock only moves when told to", async () => {
  const clock = createFakeClock(1000);
  assert.equal(clock.now(), 1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clock.now(), 1000);
  await clock.advance(250);
  assert.equal(clock.now(), 1250);
});

test("the fake clock wakes sleepers in due order, only once due", async () => {
  const clock = createFakeClock(0);
  const woke = [];
  const a = clock.sleep(300).then(() => woke.push(["a", clock.now()]));
  const b = clock.sleep(100).then(() => woke.push(["b", clock.now()]));
  const c = clock.sleep(100).then(() => woke.push(["c", clock.now()]));
  assert.equal(clock.pending(), 3);
  await clock.advance(99);
  assert.deepEqual(woke, []);
  await clock.advance(1);
  assert.deepEqual(woke, [["b", 100], ["c", 100]]);
  await clock.advance(500);
  await Promise.all([a, b, c]);
  assert.deepEqual(woke[2], ["a", 300]);
  assert.equal(clock.now(), 600);
  assert.equal(clock.pending(), 0);
});

test("a sleep whose signal aborts is dropped and never wakes", async () => {
  const clock = createFakeClock(0);
  const controller = new AbortController();
  let woke = false;
  clock.sleep(10, controller.signal).then(() => (woke = true));
  controller.abort();
  clock.sleep(10, controller.signal).then(() => (woke = true));
  assert.equal(clock.pending(), 0);
  await clock.advance(20);
  assert.equal(woke, false);
});

test("a sleeper that sleeps again is woken within the same advance", async () => {
  const clock = createFakeClock(0);
  let laps = 0;
  (async () => {
    for (let i = 0; i < 3; i += 1) {
      await clock.sleep(10);
      laps += 1;
    }
  })();
  await clock.advance(30);
  assert.equal(laps, 3);
});

test("the fake random cycles its floats and counts uuids", () => {
  const random = createFakeRandom({ floats: [0.1, 0.9] });
  assert.deepEqual([random.float(), random.float(), random.float()], [0.1, 0.9, 0.1]);
  const [first, second] = [random.uuid(), random.uuid()];
  assert.notEqual(first, second);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(createFakeRandom().float(), 0.5);
});

test("the fake random drives backoff to a known delay", () => {
  const backoff = createBackoff({ baseMs: 100, factor: 2, maxMs: 1000, jitter: 0.5 }, createFakeRandom({ floats: [0] }));
  assert.equal(backoff.delay(1), 50);
});

test("the fake host records deliveries and answers delivered by default", async () => {
  const host = createFakeHost();
  const event = makeEvent();
  assert.deepEqual(await host.deliver(event), { status: "delivered" });
  assert.deepEqual(host.delivered, [event]);
});

test("the fake host plays scripted replies, throws scripted errors, then falls back", async () => {
  const retry = { status: "retry", retryAfterMs: 5 };
  const host = createFakeHost({ replies: [retry, new Error("hook crashed"), { status: "permanent", reason: "no" }] });
  const event = makeEvent();
  assert.equal(validateReply(await host.deliver(event)).ok, true);
  await assert.rejects(host.deliver(event), /hook crashed/);
  assert.deepEqual(await host.deliver(event), { status: "permanent", reason: "no" });
  assert.deepEqual(await host.deliver(event), { status: "delivered" });
  assert.equal(host.delivered.length, 4);
});

test("the fake host records alerts and log entries", () => {
  const host = createFakeHost();
  host.alert({ code: "unhealthy", message: "silent channel" });
  host.log({ level: "info", message: "started" });
  assert.deepEqual(host.alerts, [{ code: "unhealthy", message: "silent channel" }]);
  assert.deepEqual(host.logs, [{ level: "info", message: "started" }]);
});

test("the fake atomic write keeps files in memory and can fail once", async () => {
  const fake = createFakeAtomicWrite();
  await fake.write("/notebook", "one");
  await fake.write("/notebook", Buffer.from("two"));
  assert.equal(fake.files.get("/notebook"), "two");
  fake.failNext(new Error("disk full"));
  await assert.rejects(fake.write("/notebook", "three"), /disk full/);
  assert.equal(fake.files.get("/notebook"), "two");
  await fake.write("/notebook", "three");
  assert.equal(fake.files.get("/notebook"), "three");
  fake.failNext();
  await assert.rejects(fake.write("/x", "y"), /write failed/);
});

test("makeEvent builds a valid envelope and applies overrides", () => {
  assert.equal(validateEvent(makeEvent()).ok, true);
  const event = makeEvent({ id: "other", data: [1] });
  assert.equal(event.id, "other");
  assert.deepEqual(event.data, [1]);
  assert.equal(validateEvent(makeEvent({ sequence: -1 })).ok, false);
  assert.notEqual(makeEvent().data, makeEvent().data);
});
