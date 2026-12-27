import test from "node:test";
import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createPipeline } from "../src/pipeline/index.mjs";
import { openState } from "../src/state/index.mjs";
import { atomicWrite } from "../src/ports/index.mjs";
import { createFakeClock, createFakeHost, createFakeRandom } from "../src/testing/index.mjs";
import { scratch } from "./e2e/helpers.mjs";
import { DEFAULTS } from "../src/contract/index.mjs";

const input = (n, overrides = {}) => ({
  adapter: "example-source",
  instance: "main",
  account: "account-1",
  subject: "inbox",
  type: "created",
  dedupkey: `k${n}`,
  time: "2026-01-01T00:00:00.000Z",
  dataschema: "urn:example:change",
  data: { n },
  ...overrides,
});

const NO_JITTER = { baseMs: 1000, factor: 2, maxMs: 60000, jitter: 0 };

async function setup(t, { replies, maxAttempts = 3, dir, stateOptions } = {}) {
  const stateDir = dir ?? (join(await scratch(t), "state"));
  const state = await openState(stateDir, stateOptions);
  const host = createFakeHost({ replies });
  const clock = createFakeClock();
  const pipeline = createPipeline({ state, host, clock, random: createFakeRandom(), backoff: NO_JITTER, maxAttempts });
  return { stateDir, state, host, clock, pipeline };
}

// A state whose write or remove fails, as if the process was killed there.
const killer = (stateDir, { onWrite = () => false, onRemove = () => false }) => {
  let writes = 0;
  let removes = 0;
  return openState(stateDir, {
    write: async (path, data) => {
      writes += 1;
      if (onWrite(writes, path)) throw new Error("killed");
      return atomicWrite(path, data);
    },
    remove: async (path) => {
      removes += 1;
      if (onRemove(removes, path)) throw new Error("killed");
      await rm(path, { force: true });
    },
  });
};

test("accept fills in the envelope, saves it, and tick delivers it and clears the journal", async (t) => {
  const { state, host, pipeline } = await setup(t);
  const { event } = await pipeline.accept(input(1));
  assert.equal(event.specversion, "1.0");
  assert.equal(event.sequence, 0);
  assert.equal(event.recordedtime, "2026-01-01T00:00:00.000Z");
  assert.equal(event.source, "unpoll://example-source/main/account-1");
  assert.deepEqual([event.truncated, event.untrusted, event.datacontenttype], [false, true, "application/json"]);
  assert.equal("meta" in event, false);
  assert.equal((await state.listEntries()).entries.length, 1);
  assert.equal(host.delivered.length, 0);
  const result = await pipeline.tick();
  assert.equal(result.delivered, 1);
  assert.deepEqual(host.delivered, [event]);
  assert.equal((await state.listEntries()).entries.length, 0);
  assert.equal((await pipeline.accept(input(2))).event.sequence, 1);
});

test("accept refuses an event that breaks the contract and saves nothing", async (t) => {
  const { state, pipeline } = await setup(t);
  await assert.rejects(pipeline.accept(input(1, { time: "yesterday" })), (err) => {
    assert.equal(err.code, "invalid-event");
    assert.equal(err.issues[0].path, "time");
    return true;
  });
  await assert.rejects(pipeline.accept({ ...input(1), instance: undefined }), { code: "invalid-event" });
  await assert.rejects(pipeline.accept(input(1, { adapter: undefined })), (err) => {
    assert.equal(err.code, "invalid-event");
    assert.deepEqual(err.issues.map((i) => i.path), ["source"]);
    assert.match(err.message, /adapter, instance and account/);
    return true;
  });
  assert.equal((await state.listEntries()).entries.length, 0);
});

test("the same dedup key is accepted once, even after delivery", async (t) => {
  const { host, pipeline } = await setup(t);
  assert.equal((await pipeline.accept(input(1))).duplicate, false);
  assert.equal((await pipeline.accept(input(1))).duplicate, true);
  await pipeline.tick();
  assert.equal((await pipeline.accept(input(1))).duplicate, true);
  await pipeline.tick();
  assert.equal(host.delivered.length, 1);
});

test("events of one instance are delivered in order", async (t) => {
  const { host, pipeline } = await setup(t);
  for (const n of [1, 2, 3]) await pipeline.accept(input(n));
  await pipeline.tick();
  assert.deepEqual(host.delivered.map((e) => e.data.n), [1, 2, 3]);
});

test("a retry reply waits out the backoff, holds later events of that instance and then delivers", async (t) => {
  const { host, clock, pipeline } = await setup(t, { replies: [{ status: "retry", reason: "busy" }] });
  await pipeline.accept(input(1));
  await pipeline.accept(input(2));
  await pipeline.accept(input(3, { instance: "other" }));
  const first = await pipeline.tick();
  assert.deepEqual([first.delivered, first.retried, first.nextDueAt], [1, 1, clock.now() + 1000]);
  assert.deepEqual(host.delivered.map((e) => e.data.n), [1, 3]);
  await clock.advance(999);
  assert.equal((await pipeline.tick()).delivered, 0);
  await clock.advance(1);
  assert.equal((await pipeline.tick()).delivered, 2);
  assert.deepEqual(host.delivered.map((e) => e.data.n), [1, 3, 1, 2]);
});

test("the delay grows with each attempt, and a longer retryAfterMs from the host wins", async (t) => {
  const { host, clock, pipeline } = await setup(t, {
    maxAttempts: 9,
    replies: [{ status: "retry" }, { status: "retry" }, { status: "retry", retryAfterMs: 30000 }],
  });
  await pipeline.accept(input(1));
  const waits = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await pipeline.tick();
    waits.push(r.nextDueAt - clock.now());
    await clock.advance(r.nextDueAt - clock.now());
  }
  assert.deepEqual(waits, [1000, 2000, 30000]);
  await pipeline.tick();
  assert.equal(host.delivered.length, 4);
});

test("a thrown error or a reply outside the contract counts as a retry", async (t) => {
  const { host, clock, pipeline, state } = await setup(t, { replies: [new Error("socket hang up"), { status: "mystery" }] });
  await pipeline.accept(input(1));
  await pipeline.tick();
  assert.equal((await state.listEntries()).entries[0].lastError, "socket hang up");
  await clock.advance(1000);
  await pipeline.tick();
  assert.match((await state.listEntries()).entries[0].lastError, /reply/);
  await clock.advance(2000);
  await pipeline.tick();
  assert.equal(host.delivered.length, 3);
  assert.equal((await state.listEntries()).entries.length, 0);
});

test("an event that keeps failing is quarantined after maxAttempts, with one alert, and the next event goes on", async (t) => {
  const { host, clock, pipeline, state } = await setup(t, {
    maxAttempts: 2,
    replies: [{ status: "retry", reason: "no" }, { status: "retry", reason: "still no" }],
  });
  await pipeline.accept(input(1));
  await pipeline.accept(input(2));
  await pipeline.tick();
  await clock.advance(1000);
  const r = await pipeline.tick();
  assert.deepEqual([r.quarantined, r.delivered], [1, 1]);
  assert.deepEqual(host.delivered.map((e) => e.data.n), [1, 1, 2]);
  const held = await state.listQuarantine();
  assert.deepEqual([held.length, held[0].attempts, held[0].lastError], [1, 2, "still no"]);
  assert.equal(host.alerts.length, 1);
  assert.equal(host.alerts[0].code, "quarantined");
  assert.equal((await state.listEntries()).entries.length, 0);
});

test("a permanent reply quarantines at once", async (t) => {
  const { host, pipeline, state } = await setup(t, { replies: [{ status: "permanent", reason: "bad shape" }] });
  await pipeline.accept(input(1));
  assert.equal((await pipeline.tick()).quarantined, 1);
  assert.equal(host.delivered.length, 1);
  assert.equal((await state.listQuarantine())[0].lastError, "bad shape");
});

test("status counts pending, retrying and quarantined events", async (t) => {
  const { clock, pipeline } = await setup(t, { replies: [{ status: "retry" }, { status: "permanent" }] });
  assert.deepEqual(await pipeline.status(), { pending: 0, retrying: 0, quarantined: 0, oldestPendingAt: null, nextDueAt: null, fatal: [], capped: 0 });
  await pipeline.accept(input(1));
  await pipeline.accept(input(2, { instance: "other" }));
  await pipeline.tick();
  assert.deepEqual(await pipeline.status(), {
    pending: 1,
    retrying: 1,
    quarantined: 1,
    oldestPendingAt: clock.now(),
    nextDueAt: clock.now() + 1000,
    fatal: [],
    capped: 0,
  });
});

test("crash point: killed after the journal write and before delivery, recovery delivers once and loses nothing", async (t) => {
  const stateDir = join(await scratch(t), "state");
  const state = await killer(stateDir, { onWrite: (n, path) => n === 3 && path.includes("journal") });
  const host = createFakeHost();
  const first = createPipeline({ state, host, clock: createFakeClock(), random: createFakeRandom(), backoff: NO_JITTER });
  await first.accept(input(1));
  const r = await first.tick();
  assert.equal(host.delivered.length, 0);
  assert.equal(r.delivered, 0);
  assert.deepEqual((await first.status()).fatal, ["main"]);

  const second = await setup(t, { dir: stateDir });
  assert.deepEqual(await second.pipeline.recover(), { pending: 1, quarantined: 0, damaged: 0 });
  await second.pipeline.tick();
  assert.deepEqual(second.host.delivered.map((e) => e.data.n), [1]);
  assert.equal((await second.state.listEntries()).entries.length, 0);
});

test("crash point: killed after delivery and before the journal is cleared, recovery delivers again and loses nothing", async (t) => {
  const stateDir = join(await scratch(t), "state");
  const state = await killer(stateDir, { onRemove: () => true });
  const host = createFakeHost();
  const first = createPipeline({ state, host, clock: createFakeClock(), random: createFakeRandom(), backoff: NO_JITTER });
  await first.accept(input(1));
  await first.tick();
  assert.equal(host.delivered.length, 1);

  const second = await setup(t, { dir: stateDir });
  await second.pipeline.recover();
  await second.pipeline.tick();
  assert.equal(second.host.delivered.length, 1);
  assert.equal(second.host.delivered[0].id, host.delivered[0].id);
  assert.equal((await second.state.listEntries()).entries.length, 0);
  assert.equal((await second.pipeline.accept(input(1))).duplicate, true);
});

test("crash point: killed after the journal write and before the sequence record, recovery repairs the record", async (t) => {
  const stateDir = join(await scratch(t), "state");
  const state = await killer(stateDir, { onWrite: (n, path) => path.includes("instance") });
  const first = createPipeline({ state, host: createFakeHost(), clock: createFakeClock(), random: createFakeRandom() });
  await assert.rejects(first.accept(input(1)), /killed/);

  const second = await setup(t, { dir: stateDir });
  await second.pipeline.recover();
  assert.equal((await second.pipeline.accept(input(1))).duplicate, true);
  const next = await second.pipeline.accept(input(2));
  assert.equal(next.event.sequence, 1);
  await second.pipeline.tick();
  assert.deepEqual(second.host.delivered.map((e) => e.data.n), [1, 2]);
});

test("crash point: killed between quarantine write and journal drop, recovery finishes the quarantine", async (t) => {
  const stateDir = join(await scratch(t), "state");
  const state = await killer(stateDir, { onRemove: () => true });
  const host = createFakeHost({ replies: [{ status: "permanent", reason: "bad" }] });
  const first = createPipeline({ state, host, clock: createFakeClock(), random: createFakeRandom(), backoff: NO_JITTER });
  await first.accept(input(1));
  await first.tick();
  assert.equal((await state.listQuarantine()).length, 1);
  assert.equal((await state.listEntries()).entries.length, 1);

  const second = await setup(t, { dir: stateDir });
  assert.deepEqual(await second.pipeline.recover(), { pending: 0, quarantined: 1, damaged: 0 });
  assert.equal((await second.state.listEntries()).entries.length, 0);
  await second.pipeline.tick();
  assert.equal(second.host.delivered.length, 0);
});

test("recovery quarantines an entry that already used its attempts, and reports a damaged file", async (t) => {
  const { stateDir, state, host, pipeline } = await setup(t, { maxAttempts: 2 });
  await pipeline.accept(input(1));
  const [entry] = (await state.listEntries()).entries;
  await state.putEntry({ ...entry, attempts: 2, lastError: "killed during delivery" });
  await (await import("node:fs/promises")).writeFile(join(stateDir, "journal", "main", "000000000009.json"), "{ half");
  const restarted = await setup(t, { dir: stateDir, maxAttempts: 2 });
  assert.deepEqual(await restarted.pipeline.recover(), { pending: 0, quarantined: 1, damaged: 1 });
  assert.deepEqual(restarted.host.alerts.map((a) => a.code).sort(), ["damaged", "quarantined"]);
  assert.equal(host.delivered.length, 0);
});

test("a journal entry that cannot be delivered goes to the quarantine with an alert, and the rest go on", async (t) => {
  const { stateDir, state, host, pipeline } = await setup(t, { maxAttempts: 2 });
  await pipeline.accept(input(1));
  const { event } = await pipeline.accept(input(2));
  await pipeline.accept(input(3, { instance: "other" }));
  const { entries } = await state.listEntries();
  const first = entries.find((e) => e.instance === "main" && e.sequence === 0);
  const other = entries.find((e) => e.instance === "other");
  await state.putEntry({ ...first, event: null });
  // Spent and broken: recovery must not trip on it.
  await state.putEntry({ ...other, event: { ...other.event, time: "yesterday" }, attempts: 5 });
  const restarted = await setup(t, { dir: stateDir, maxAttempts: 2 });
  assert.deepEqual(await restarted.pipeline.recover(), { pending: 1, quarantined: 2, damaged: 0 });
  const r = await restarted.pipeline.tick();
  assert.deepEqual([r.delivered, r.quarantined], [1, 0]);
  assert.deepEqual(restarted.host.delivered, [event]);
  assert.equal((await state.listEntries()).entries.length, 0);
  assert.equal(await state.countQuarantine(), 2);
  assert.deepEqual(restarted.host.alerts.map((a) => a.code), ["quarantined", "quarantined"]);
  assert.deepEqual((await restarted.pipeline.status()).fatal, []);
  assert.equal(host.delivered.length, 0);
});

test("an entry that breaks while the pipeline runs is quarantined on the next pass, not delivered", async (t) => {
  const { state, host, pipeline } = await setup(t);
  await pipeline.accept(input(1));
  const { event } = await pipeline.accept(input(2));
  const [first] = (await state.listEntries()).entries;
  await state.putEntry({ ...first, attempts: "many" });
  const r = await pipeline.tick();
  assert.deepEqual([r.delivered, r.quarantined], [1, 1]);
  assert.deepEqual(host.delivered, [event]);
  assert.match(host.alerts[0].message, /attempts/);
  assert.deepEqual((await pipeline.status()).fatal, []);
});

test("a failed commit makes that instance fatal, alerts once, and leaves other instances running", async (t) => {
  const stateDir = join(await scratch(t), "state");
  let failing = false;
  const state = await killer(stateDir, { onWrite: (n, path) => failing && path.includes("/journal/main/") });
  const host = createFakeHost();
  const pipeline = createPipeline({ state, host, clock: createFakeClock(), random: createFakeRandom(), backoff: NO_JITTER });
  await pipeline.accept(input(1));
  await pipeline.accept(input(2, { instance: "other" }));
  failing = true;
  const r = await pipeline.tick();
  assert.equal(r.delivered, 1);
  assert.deepEqual(host.delivered.map((e) => e.instance), ["other"]);
  assert.deepEqual((await pipeline.status()).fatal, ["main"]);
  assert.equal(host.alerts.filter((a) => a.code === "state-write-failed").length, 1);
  await pipeline.tick();
  assert.equal(host.alerts.filter((a) => a.code === "state-write-failed").length, 1);
  await assert.rejects(pipeline.accept(input(3)), { code: "processing-failed" });
  await pipeline.accept(input(4, { instance: "other" }));
});

test("accept and tick may overlap without losing or doubling events", async (t) => {
  const { host, pipeline } = await setup(t);
  await Promise.all([1, 2, 3, 4, 5].map((n) => pipeline.accept(input(n))));
  await Promise.all([pipeline.tick(), pipeline.tick()]);
  assert.deepEqual(host.delivered.map((e) => e.data.n).sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual(new Set(host.delivered.map((e) => e.sequence)).size, 5);
});

test("the state folder holds no temporary files after normal work", async (t) => {
  const { stateDir, pipeline } = await setup(t);
  await pipeline.accept(input(1));
  await pipeline.tick();
  const all = await readdir(stateDir, { recursive: true });
  assert.ok(!all.some((f) => f.endsWith(".tmp")));
});

test("the seen list is bounded", async (t) => {
  const { state, pipeline } = await setup(t);
  for (let n = 0; n < 5; n += 1) await pipeline.accept(input(n));
  assert.equal((await state.get("instance", "main")).seen.length, 5);
  const small = createPipeline({ state, host: createFakeHost(), clock: createFakeClock(), random: createFakeRandom(), seenLimit: 2 });
  await small.recover();
  await small.accept(input(9));
  assert.equal((await state.get("instance", "main")).seen.length, 2);
});

test("createPipeline needs a state and a host", () => {
  assert.throws(() => createPipeline({}), TypeError);
});

test("status counts the quarantine by name, and reports a damaged journal file it sets aside", async (t) => {
  const stateDir = join(await scratch(t), "state");
  const state = await openState(stateDir);
  const host = createFakeHost();
  const pipeline = createPipeline({ state, host });
  const fs = await import("node:fs/promises");
  // Not JSON, so reading either file would throw.
  await fs.writeFile(join(stateDir, "quarantine", "main-000000000001.json"), "{ half");
  await fs.writeFile(join(stateDir, "quarantine", "damaged-main-000000000002.json"), "{ half");
  await fs.mkdir(join(stateDir, "journal", "main"));
  await fs.writeFile(join(stateDir, "journal", "main", "000000000003.json"), "{ half");
  assert.equal((await pipeline.status()).quarantined, 1);
  assert.deepEqual(host.alerts.map((a) => a.code), ["damaged"]);
});

test("with 3,000 events waiting behind a retry, a pass and the status read only the head of each instance", async (t) => {
  const { state, host, pipeline, clock } = await setup(t, { replies: [{ status: "retry" }] });
  for (let n = 0; n < 3000; n += 1) await pipeline.accept(input(n));
  await pipeline.accept(input("o", { instance: "other" }));
  const calls = {};
  for (const [name, fn] of Object.entries(state)) {
    if (typeof fn === "function") state[name] = (...args) => ((calls[name] = (calls[name] ?? 0) + 1), fn.apply(state, args));
  }
  const pass = await pipeline.tick();
  assert.deepEqual([pass.retried, pass.delivered], [1, 1]);
  assert.equal(host.delivered.length, 2);
  await pipeline.accept(input(3000));
  await pipeline.tick();
  assert.equal(host.delivered.length, 2);
  const status = await pipeline.status();
  assert.deepEqual(status, { pending: 3001, retrying: 1, quarantined: 0, oldestPendingAt: clock.now(), nextDueAt: clock.now() + 1000, fatal: [], capped: 0 });
  assert.equal(calls.listEntries, undefined);
  // Two passes and one status: each reads the head of "main", and the first one
  // also reads "other" (delivered, then nothing left behind it).
  assert.equal(calls.readEntry, 4);
});

test("a catch-up backlog of one sender, its events hours apart, is delivered in full: the cap counts by each event's own time", async (t) => {
  const { host, pipeline } = await setup(t);
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  const results = [];
  for (let n = 0; n < 30; n += 1) {
    const time = new Date(start + n * 3 * 3600000).toISOString();
    results.push(await pipeline.accept(input(n, { sender: "backlog@example.org", time })));
  }
  assert.equal(results.filter((r) => r.event).length, 30, "all 30 are saved, read in one burst");
  assert.equal((await pipeline.status()).capped, 0);
  assert.equal(host.alerts.filter((a) => a.code === "sender-capped").length, 0);
  assert.equal((await pipeline.tick()).delivered, 30);
});

test("30 events of one sender inside one 10-minute window of their own time are still capped past 20", async (t) => {
  const { host, pipeline } = await setup(t);
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  const results = [];
  for (let n = 0; n < 30; n += 1) {
    const time = new Date(start + n * 15000).toISOString();
    results.push(await pipeline.accept(input(n, { sender: "flood@example.org", time })));
  }
  assert.equal(results.filter((r) => r.event).length, 20);
  assert.equal(results.filter((r) => r.capped).length, 10);
  assert.equal((await pipeline.status()).capped, 10);
  assert.equal(host.alerts.filter((a) => a.code === "sender-capped").length, 1);
});

test("the sender cap does bounded work per event: each slot is swept at most once per window", async (t) => {
  // Count the work, not the time: every call of a filter over a slot's saved
  // times is counted. State is held in memory so no disk write is involved.
  const events = 8000;
  const senders = 400;
  const windowMs = 600000;
  const original = Array.prototype.filter;
  let slotFilters = 0;
  Array.prototype.filter = function (fn, ...rest) {
    if (typeof fn === "function" && String(fn).includes("acceptedAt")) slotFilters += 1;
    return original.call(this, fn, ...rest);
  };
  let windows;
  try {
    const state = await openState(join(await scratch(t), "state"), { write: async () => {}, remove: async () => {} });
    const clock = createFakeClock();
    const pipeline = createPipeline({ state, host: createFakeHost(), clock, random: createFakeRandom(), senderLimit: 100, senderWindowMs: windowMs });
    const began = clock.now();
    for (let n = 0; n < events; n += 1) {
      await pipeline.accept(input(n, { sender: `s${n % senders}@example.org` }));
      if (n % 500 === 499) await clock.advance(150000);
    }
    windows = Math.ceil((clock.now() - began) / windowMs) + 1;
  } finally {
    Array.prototype.filter = original;
  }
  assert.ok(slotFilters >= events, `the counter sees the slot filters (${slotFilters})`);
  // One filter for the event's own slot, plus every slot once per window. A sweep
  // of every slot on every accept would be about events x senders = 3,200,000.
  const bound = events + windows * senders;
  assert.ok(slotFilters <= bound, `${slotFilters} slot filters for ${events} events, bound ${bound}`);
});

test("a flood from one sender address is capped per window, counted and alerted, and other addresses go through", async (t) => {
  const stateDir = join(await scratch(t), "state");
  const state = await openState(stateDir);
  const host = createFakeHost();
  const clock = createFakeClock();
  const pipeline = createPipeline({ state, host, clock, random: createFakeRandom(), senderLimit: 5, senderWindowMs: 60000 });
  const flood = [];
  for (let n = 0; n < 40; n += 1) flood.push(await pipeline.accept(input(n, { sender: "flood@example.org" })));
  const other = await pipeline.accept(input("other", { sender: "friend@example.org" }));

  assert.equal(flood.filter((r) => r.event).length, 5, "the cap holds: 5 of the 40 are saved");
  assert.equal(flood.filter((r) => r.capped).length, 35, "the excess is counted, not dropped silently");
  assert.ok(other.event, "another address goes through");
  assert.equal(Object.hasOwn(other.event, "sender"), false, "the sender address is not an event member");
  assert.equal((await pipeline.status()).capped, 35);
  assert.equal((await pipeline.status()).pending, 6);
  const alerts = host.alerts.filter((a) => a.code === "sender-capped");
  assert.equal(alerts.length, 1, "one alert per address per window");
  assert.equal(alerts[0].sender, "flood@example.org");

  assert.equal((await pipeline.tick()).delivered, 6);
  await clock.advance(60000);
  assert.ok((await pipeline.accept(input(100, { sender: "flood@example.org" }))).event, "a new window lets the address through again");

  const off = createPipeline({ state, host, clock, random: createFakeRandom(), senderLimit: 0 });
  for (let n = 200; n < 230; n += 1) assert.ok((await off.accept(input(n, { instance: "other", sender: "flood@example.org" }))).event);
});

test("with the default settings a ten-minute delivery outage quarantines nothing", async (t) => {
  const state = await openState(join(await scratch(t), "state"));
  const clock = createFakeClock();
  const outageEnd = clock.now() + 10 * 60 * 1000;
  const delivered = [];
  const host = {
    alerts: [],
    logs: [],
    async deliver(event) {
      if (clock.now() < outageEnd) throw new Error("socket hang up");
      delivered.push(event.data.n);
      return { status: "delivered" };
    },
    alert(a) { host.alerts.push(a); },
    log() {},
  };
  const pipeline = createPipeline({
    state, host, clock, random: createFakeRandom(),
    backoff: { ...DEFAULTS.backoff, jitter: 0 }, maxAttempts: DEFAULTS.maxAttempts,
  });
  await pipeline.accept(input(1));
  await pipeline.accept(input(2));
  for (let i = 0; i < 60 && delivered.length < 2; i += 1) {
    const { nextDueAt } = await pipeline.tick();
    if (nextDueAt !== null && nextDueAt > clock.now()) await clock.advance(nextDueAt - clock.now());
  }
  assert.deepEqual(delivered, [1, 2]);
  assert.equal(await state.countQuarantine(), 0);
  assert.equal(host.alerts.filter((a) => a.code === "quarantined").length, 0);
});
