import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS } from "../src/contract/index.mjs";
import { createFileStore, createMemoryStore } from "../src/ports/file-store.mjs";
import { atomicWrite, createBackoff, systemClock, systemRandom } from "../src/ports/index.mjs";
import { pause } from "../src/ports/clock.mjs";
import { createFakeClock } from "../src/testing/index.mjs";
import { scratch } from "./e2e/helpers.mjs";

const fixedFloat = (value) => ({ float: () => value, uuid: () => "fixed" });

test("systemClock reports epoch milliseconds and sleeps", async () => {
  const before = Date.now();
  const now = systemClock.now();
  assert.ok(now >= before && now <= Date.now());
  assert.equal(await systemClock.sleep(1), undefined);
});

test("a systemClock sleep whose signal aborts never resolves", async () => {
  const controller = new AbortController();
  let woke = 0;
  systemClock.sleep(1, controller.signal).then(() => (woke += 1));
  controller.abort();
  systemClock.sleep(1, controller.signal).then(() => (woke += 1));
  // A later sleep of a longer time ends after both would have.
  await systemClock.sleep(20);
  assert.equal(woke, 0);
});

test("systemRandom gives floats in [0, 1) and uuids", () => {
  for (let i = 0; i < 50; i += 1) {
    const f = systemRandom.float();
    assert.ok(f >= 0 && f < 1);
  }
  assert.match(systemRandom.uuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("backoff doubles from the base and stops at the cap when jitter is off", () => {
  const backoff = createBackoff({ baseMs: 1000, factor: 2, maxMs: 5000, jitter: 0 }, fixedFloat(0.3));
  assert.deepEqual([1, 2, 3, 4, 5, 50].map((n) => backoff.delay(n)), [1000, 2000, 4000, 5000, 5000, 5000]);
});

test("backoff spreads the delay by the jitter fraction and never passes the cap", () => {
  const options = { baseMs: 1000, factor: 2, maxMs: 5000, jitter: 0.5 };
  assert.equal(createBackoff(options, fixedFloat(0)).delay(1), 500);
  assert.equal(createBackoff(options, fixedFloat(0.5)).delay(1), 1000);
  assert.equal(createBackoff(options, fixedFloat(0.75)).delay(1), 1250);
  assert.equal(createBackoff(options, fixedFloat(0.75)).delay(4), 5000);
});

test("backoff treats attempts below 1 or not a number as the first attempt", () => {
  const backoff = createBackoff({ jitter: 0 }, fixedFloat(0));
  const first = backoff.delay(1);
  assert.equal(first, DEFAULTS.backoff.baseMs);
  for (const attempt of [0, -3, NaN]) assert.equal(backoff.delay(attempt), first);
  assert.equal(backoff.delay(Infinity), DEFAULTS.backoff.maxMs);
});

test("backoff with no options uses the contract defaults and the system random", () => {
  const delay = createBackoff().delay(1);
  const { baseMs, jitter } = DEFAULTS.backoff;
  assert.ok(delay >= baseMs * (1 - jitter) && delay <= baseMs * (1 + jitter));
});

test("backoff refuses options that cannot make sense", () => {
  for (const bad of [
    { baseMs: 0 },
    { baseMs: -1 },
    { factor: 0.5 },
    { jitter: -0.1 },
    { jitter: 1.1 },
    { baseMs: 5000, maxMs: 1000 },
    { baseMs: NaN },
  ]) {
    assert.throws(() => createBackoff(bad), RangeError, JSON.stringify(bad));
  }
});

test("atomicWrite creates a file and replaces it whole", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "notebook.json");
  await atomicWrite(file, "first");
  assert.equal(await readFile(file, "utf8"), "first");
  await atomicWrite(file, Buffer.from("second, longer"));
  assert.equal(await readFile(file, "utf8"), "second, longer");
  await atomicWrite(file, "x");
  assert.equal(await readFile(file, "utf8"), "x");
});

test("atomicWrite leaves no temporary file and keeps the file private", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "notebook.json");
  await atomicWrite(file, "data");
  assert.deepEqual(await readdir(dir), ["notebook.json"]);
  assert.equal((await stat(file)).mode & 0o077, 0);
});

test("atomicWrite uses the injected random for its temporary name", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "notebook.json");
  const seen = [];
  await atomicWrite(file, "data", { random: { float: () => 0, uuid: () => { seen.push(1); return "fixed"; } } });
  assert.equal(seen.length, 1);
});

test("atomicWrite rejects, cleans up and keeps the old content when the swap fails", async (t) => {
  const dir = await scratch(t);
  const target = join(dir, "occupied");
  await mkdir(target);
  await writeFile(join(target, "keep.txt"), "old");
  await assert.rejects(atomicWrite(target, "new"));
  assert.deepEqual(await readdir(dir), ["occupied"]);
  assert.equal(await readFile(join(target, "keep.txt"), "utf8"), "old");
});

test("atomicWrite rejects when the folder does not exist", async (t) => {
  const dir = await scratch(t);
  await assert.rejects(atomicWrite(join(dir, "missing", "f.json"), "x"), { code: "ENOENT" });
});

test("pause ends on its timer, a stop or a wake, and then leaves no sleeper behind", async () => {
  const clock = createFakeClock();
  const controller = new AbortController();
  const timed = pause(clock, 10, controller.signal);
  assert.equal(clock.pending(), 1);
  await clock.advance(10);
  await timed.done;

  const woken = pause(clock, 10, controller.signal);
  woken.wake();
  await woken.done;
  assert.equal(clock.pending(), 0);

  const untimed = pause(clock, null, controller.signal);
  assert.equal(clock.pending(), 0);
  const stopped = pause(clock, 10, controller.signal);
  controller.abort();
  await Promise.all([untimed.done, stopped.done]);
  assert.equal(clock.pending(), 0);

  await pause(clock, 10, controller.signal).done;
  assert.equal(clock.pending(), 0);
});

test("the file store sets an existing folder to mode 700 and the file to 600, and reads null when absent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "store-"));
  try {
    const folder = join(dir, "state");
    await mkdir(folder);
    await chmod(folder, 0o755);
    const store = createFileStore({ path: join(folder, "s.json") });
    assert.equal(await store.read(), null);
    await store.write({ a: 1 });
    assert.deepEqual(await store.read(), { a: 1 });
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(join(folder, "s.json"))).mode & 0o777, 0o600);
    const memory = createMemoryStore();
    await memory.write({ b: 2 });
    assert.deepEqual(await memory.read(), { b: 2 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
