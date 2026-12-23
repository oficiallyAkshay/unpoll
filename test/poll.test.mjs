import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createPoller } from "../src/poll/index.mjs";
import { createHealth } from "../src/health/index.mjs";
import { createPipeline } from "../src/pipeline/index.mjs";
import { openState } from "../src/state/index.mjs";
import { atomicWrite } from "../src/ports/index.mjs";
import { createFakeClock, createFakeHost, createFakeRandom } from "../src/testing/index.mjs";
import * as cursorFeed from "../src/testing/kit/cursor-feed.mjs";
import { countReactions, scratch } from "./e2e/helpers.mjs";

// A source whose items the test sets.
function fakeSource() {
  const source = {
    name: "example-source",
    items: {},
    calls: 0,
    failWith: null,
    async poll() {
      source.calls += 1;
      if (source.failWith) throw source.failWith;
      return structuredClone(source.items);
    },
    toEvent: (change) => ({
      account: "account-1",
      subject: "inbox",
      dataschema: "urn:example:change",
      data: change.value ?? { id: change.id },
    }),
  };
  return source;
}

async function setup(t, { stateDir, stateOptions, pollerOptions, floats } = {}) {
  const dir = stateDir ?? (join(await scratch(t), "state"));
  const state = await openState(dir, stateOptions);
  const clock = createFakeClock();
  const random = createFakeRandom({ floats });
  const host = createFakeHost();
  const pipeline = createPipeline({ state, host, clock, random });
  const source = fakeSource();
  const poller = createPoller({ source, instance: "main", state, pipeline, clock, random, intervalMs: 1000, ...pollerOptions });
  return { dir, state, clock, random, host, pipeline, source, poller };
}

test("the first poll records what is there and reports nothing new", async (t) => {
  const { poller, source, state, host, pipeline } = await setup(t);
  source.items = { a: { n: 1 } };
  assert.deepEqual(await poller.pollOnce(), { ok: true, changes: 0 });
  assert.deepEqual(Object.keys((await state.get("snapshot", "main")).items), ["a"]);
  await pipeline.tick();
  assert.equal(host.delivered.length, 0);
});

test("created, updated and deleted items become events with the source and instance filled in", async (t) => {
  const { poller, source, pipeline, host, clock } = await setup(t);
  source.items = { a: { n: 1 }, b: { n: 1 } };
  await poller.pollOnce();
  source.items = { a: { n: 2 }, c: { n: 1 } };
  assert.equal((await poller.pollOnce()).changes, 3);
  await pipeline.tick();
  assert.deepEqual(host.delivered.map((e) => [e.type, e.data.id ?? e.data.n]).sort(), [["created", 1], ["deleted", "b"], ["updated", 2]]);
  const [first] = host.delivered;
  assert.deepEqual([first.source, first.instance, first.untrusted], ["unpoll://example-source/main/account-1", "main", true]);
  assert.equal(first.time, new Date(clock.now()).toISOString());
});

test("polling again without a change reports nothing, and a delete is reported once", async (t) => {
  const { poller, source, pipeline, host } = await setup(t);
  source.items = { a: 1 };
  await poller.pollOnce();
  source.items = {};
  assert.equal((await poller.pollOnce()).changes, 1);
  assert.equal((await poller.pollOnce()).changes, 0);
  await pipeline.tick();
  assert.equal(host.delivered.filter((e) => e.type === "deleted").length, 1);
});

test("an item deleted and then back is told as deleted and then created", async (t) => {
  const { poller, source, pipeline, host } = await setup(t);
  source.items = { a: 1 };
  await poller.pollOnce();
  source.items = {};
  await poller.pollOnce();
  source.items = { a: 1 };
  await poller.pollOnce();
  await pipeline.tick();
  assert.deepEqual(host.delivered.map((e) => e.type), ["deleted", "created"]);
});

test("a poll that finds no change writes nothing to the state folder", async (t) => {
  const written = [];
  const { poller, source } = await setup(t, {
    stateOptions: {
      write: async (path, data) => {
        written.push(path);
        return atomicWrite(path, data);
      },
    },
  });
  source.items = { a: 1 };
  await poller.pollOnce();
  written.length = 0;
  assert.deepEqual(await poller.pollOnce(), { ok: true, changes: 0 });
  assert.deepEqual(written, []);
});

test("a failing source returns the error, reports to health, and changes nothing", async (t) => {
  const seen = [];
  const { poller, source, state } = await setup(t, { pollerOptions: { health: { recordPoll: (...args) => seen.push(args) } } });
  source.items = { a: 1 };
  await poller.pollOnce();
  source.failWith = new Error("timeout");
  const result = await poller.pollOnce();
  assert.deepEqual([result.ok, result.error.message], [false, "timeout"]);
  assert.deepEqual(seen, [["main", true, undefined], ["main", false, "timeout"]]);
  assert.deepEqual(Object.keys((await state.get("snapshot", "main")).items), ["a"]);
});

test("crash point: killed after the events are saved and before the snapshot is committed, the next poll loses nothing and doubles nothing", async (t) => {
  const stateDir = join(await scratch(t), "state");
  const killing = await setup(t, {
    stateDir,
    stateOptions: {
      write: async (path, data) => {
        if (path.includes("/snapshot/") && killing.armed) throw new Error("killed");
        return atomicWrite(path, data);
      },
    },
  });
  killing.source.items = { a: 1 };
  await killing.poller.pollOnce();
  killing.source.items = { a: 2, b: 1 };
  killing.armed = true;
  await assert.rejects(killing.poller.pollOnce(), /killed/);

  const next = await setup(t, { stateDir });
  next.source.items = { a: 2, b: 1 };
  await next.pipeline.recover();
  assert.equal((await next.poller.pollOnce()).changes, 2);
  await next.pipeline.tick();
  assert.deepEqual(next.host.delivered.map((e) => e.data).sort(), [1, 2]);
  assert.equal((await next.poller.pollOnce()).changes, 0);
});

test("the wait before the next poll is the interval spread by the jitter", async (t) => {
  const low = await setup(t, { pollerOptions: { jitter: 0.5 }, floats: [0] });
  assert.equal(low.poller.nextDelay(), 500);
  const mid = await setup(t, { pollerOptions: { jitter: 0.5 }, floats: [0.5] });
  assert.equal(mid.poller.nextDelay(), 1000);
  const high = await setup(t, { pollerOptions: { jitter: 0.5 }, floats: [0.999] });
  assert.ok(high.poller.nextDelay() >= 1499 && high.poller.nextDelay() <= 1500);
  const none = await setup(t, { pollerOptions: { jitter: 0 }, floats: [0.3] });
  assert.equal(none.poller.nextDelay(), 1000);
});

test("jitter draws a fresh value each time, so polls do not line up", async (t) => {
  const { poller } = await setup(t, { pollerOptions: { jitter: 0.5 }, floats: [0, 0.5, 1 - Number.EPSILON] });
  const delays = [poller.nextDelay(), poller.nextDelay(), poller.nextDelay()];
  assert.equal(new Set(delays).size, 3);
});

test("run polls on the fixed interval, keeps going after a failure, and stops when told", async (t) => {
  const { poller, source, clock } = await setup(t, { pollerOptions: { jitter: 0 } });
  const controller = new AbortController();
  const asleep = async (calls) => {
    while (!(source.calls === calls && clock.pending() === 1)) await new Promise((resolve) => setImmediate(resolve));
  };
  source.items = { a: 1 };
  const running = poller.run({ signal: controller.signal });
  await asleep(1);
  source.failWith = new Error("down");
  await clock.advance(1000);
  await asleep(2);
  await clock.advance(1000);
  await asleep(3);
  controller.abort();
  await running;
  await clock.advance(5000);
  assert.equal(source.calls, 3);
});

test("wake() ends the wait before the next poll, and a wake during a poll starts the next one at once", async (t) => {
  const { source, state, pipeline, clock } = await setup(t);
  let polls = 0;
  let wakeNow = false;
  const counted = {
    ...source,
    poll: async () => {
      polls += 1;
      if (wakeNow) {
        wakeNow = false;
        poller.wake();
      }
      return source.poll();
    },
  };
  const poller = createPoller({ source: counted, instance: "main", state, pipeline, clock, intervalMs: 60000, jitter: 0 });
  const controller = new AbortController();
  const running = poller.run({ signal: controller.signal });
  while (clock.pending() === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(polls, 1);
  wakeNow = true;
  poller.wake();
  while (polls < 3 || clock.pending() === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(polls, 3);
  controller.abort();
  await running;
});

test("run survives a failed write of the state: the pass is reported and the next one still happens", async (t) => {
  let writes = 0;
  const results = [];
  const { poller, source, clock } = await setup(t, {
    pollerOptions: { jitter: 0, onPolled: (r) => results.push(r.ok) },
    stateOptions: {
      write: async (path, data) => {
        writes += 1;
        if (writes === 1) throw new Error("disk full");
        return atomicWrite(path, data);
      },
    },
  });
  const controller = new AbortController();
  const settled = async (count) => {
    while (!(results.length === count && clock.pending() === 1)) await new Promise((resolve) => setImmediate(resolve));
  };
  const running = poller.run({ signal: controller.signal });
  await settled(1);
  assert.deepEqual(results, [false]);
  await clock.advance(1000);
  await settled(2);
  assert.deepEqual(results, [false, true]);
  assert.equal(source.calls, 2);
  controller.abort();
  await running;
});

test("run does not start when it is already stopped, and onPolled sees each result", async (t) => {
  const polled = [];
  const { poller, source } = await setup(t, { pollerOptions: { onPolled: (r) => polled.push(r.ok) } });
  const stopped = AbortSignal.abort();
  await poller.run({ signal: stopped });
  assert.equal(source.calls, 0);
  await poller.pollOnce();
  assert.deepEqual(polled, [true]);
});

// A source whose poll() never settles.
const hang = (source) => {
  source.poll = () => {
    source.calls += 1;
    return new Promise(() => {});
  };
};
// Let the poller run until its source was called `calls` times and it waits on the
// clock. The test's own time limit ends the wait if that state never comes.
const waiting = async (t, source, clock, calls) => {
  while (!(source.calls === calls && clock.pending() === 1)) {
    t.signal.throwIfAborted();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

test("a poll that never settles is a failed poll, and health is degraded after three intervals", { timeout: 20000 }, async (t) => {
  const { state, clock, host, pipeline, source, random } = await setup(t);
  hang(source);
  const health = createHealth({ getStatus: () => pipeline.status(), state, host, clock });
  const poller = createPoller({ source, instance: "main", state, pipeline, clock, random, intervalMs: 60000, health });
  const controller = new AbortController();
  const running = poller.run({ signal: controller.signal });
  for (let calls = 1; calls <= 3; calls += 1) {
    await waiting(t, source, clock, calls);
    assert.equal((await health.tick()).status, "ok");
    await clock.advance(60000);
  }
  await waiting(t, source, clock, 4);
  const report = await health.tick();
  assert.equal(report.status, "degraded");
  assert.match(report.reasons[0], /main: the last 3 polls failed \(the poll did not finish in time\)/);
  // Stopping does not wait for the hung poll, and leaves no timer behind.
  controller.abort();
  await running;
  assert.equal(clock.pending(), 0);
});

test("a short interval still gives a poll thirty seconds", { timeout: 20000 }, async (t) => {
  const { poller, source, clock } = await setup(t);
  hang(source);
  let result = null;
  const polled = poller.pollOnce().then((r) => (result = r));
  await waiting(t, source, clock, 1);
  await clock.advance(29999);
  assert.equal(result, null);
  await clock.advance(1);
  await polled;
  assert.deepEqual([result.ok, result.error.message], [false, "the poll did not finish in time"]);
});

test("a poll that runs out of time aborts the signal the source was given", { timeout: 20000 }, async (t) => {
  const { poller, source, clock } = await setup(t);
  hang(source);
  const signals = [];
  const hung = source.poll;
  source.poll = (options) => {
    signals.push(options?.signal);
    return hung();
  };
  const polled = poller.pollOnce();
  await waiting(t, source, clock, 1);
  assert.equal(signals[0].aborted, false);
  await clock.advance(29999);
  assert.equal(signals[0].aborted, false);
  await clock.advance(1);
  assert.equal((await polled).error.timedOut, true);
  assert.equal(signals[0].aborted, true);
});

test("a stop aborts the signal of the poll in progress", { timeout: 20000 }, async (t) => {
  const { poller, source, clock } = await setup(t);
  hang(source);
  let signal = null;
  const hung = source.poll;
  source.poll = (options) => {
    signal = options.signal;
    return hung();
  };
  const controller = new AbortController();
  const polled = poller.pollOnce({ signal: controller.signal });
  await waiting(t, source, clock, 1);
  assert.equal(signal.aborted, false);
  controller.abort();
  assert.deepEqual(await polled, { ok: false, stopped: true });
  assert.equal(signal.aborted, true);
});

test("a stop before the source is asked asks nothing and is not a failed poll", async (t) => {
  const polled = [];
  const { poller, source } = await setup(t, { pollerOptions: { onPolled: (r) => polled.push(r) } });
  assert.deepEqual(await poller.pollOnce({ signal: AbortSignal.abort() }), { ok: false, stopped: true });
  assert.deepEqual([source.calls, polled], [0, []]);
});

test("createPoller refuses settings that cannot work", async (t) => {
  const { state, pipeline, clock, source } = await setup(t);
  const base = { source, instance: "main", state, pipeline, clock };
  assert.throws(() => createPoller({ ...base, intervalMs: 0 }), RangeError);
  assert.throws(() => createPoller({ ...base, intervalMs: 1000, jitter: 1.5 }), RangeError);
  assert.throws(() => createPoller({ ...base, instance: "", intervalMs: 1000 }), TypeError);
  assert.throws(() => createPoller({ ...base, source: {}, intervalMs: 1000 }), TypeError);
});

async function setupCursor(t, { stateDir, stateOptions, source = cursorFeed.create({ rows: [{ n: 0 }] }) } = {}) {
  const state = await openState(stateDir ?? join(await scratch(t), "state"), stateOptions);
  const clock = createFakeClock();
  const random = createFakeRandom();
  const host = createFakeHost();
  const pipeline = createPipeline({ state, host, clock, random });
  const poller = createPoller({ source, instance: "main", state, pipeline, clock, random, intervalMs: 1000 });
  return { state, host, pipeline, source, poller };
}

test("a cursor feed saves its first cursor, then turns each batch past it into events", async (t) => {
  const { poller, source, state, host, pipeline } = await setupCursor(t);
  assert.deepEqual(await poller.pollOnce(), { ok: true, changes: 0 });
  assert.deepEqual(await state.get("cursor", "main"), { last: 1 });
  source.add({ n: 1 });
  source.add({ n: 2 });
  assert.deepEqual(await poller.pollOnce(), { ok: true, changes: 2 });
  assert.deepEqual(await state.get("cursor", "main"), { last: 3 });
  await pipeline.tick();
  assert.deepEqual(host.delivered.map((e) => [e.data.n, e.instance, e.source, e.dedupkey]), [
    [1, "main", "unpoll://cursor-feed/main/account-1", "cursor-feed:2"],
    [2, "main", "unpoll://cursor-feed/main/account-1", "cursor-feed:3"],
  ]);
  assert.deepEqual(await poller.pollOnce(), { ok: true, changes: 0 });
});

test("crash point: killed after a batch is saved and before its cursor is, the next read repeats it and the dedup ring drops it", async (t) => {
  const stateDir = join(await scratch(t), "state");
  const source = cursorFeed.create();
  const killing = await setupCursor(t, {
    stateDir,
    source,
    stateOptions: {
      write: async (path, data) => {
        if (path.includes("/cursor/") && killing.armed) throw new Error("killed");
        return atomicWrite(path, data);
      },
    },
  });
  await killing.poller.pollOnce();
  source.add({ n: 1 });
  killing.armed = true;
  await assert.rejects(killing.poller.pollOnce(), /killed/);

  const next = await setupCursor(t, { stateDir, source });
  await next.pipeline.recover();
  assert.deepEqual(await next.poller.pollOnce(), { ok: true, changes: 0 });
  await next.pipeline.tick();
  assert.deepEqual(next.host.delivered.map((e) => e.data.n), [1]);
});

test("a cursor read that gives no cursor or no list is a failed poll and keeps the old cursor", async (t) => {
  const base = cursorFeed.create();
  for (const readAfter of [async () => ({ inputs: [] }), async () => ({ cursor: { last: 9 } })]) {
    const { poller, state } = await setupCursor(t, { source: { ...base, readAfter } });
    const result = await poller.pollOnce();
    assert.equal(result.ok, false);
    assert.match(result.error.message, /readAfter\(\) must give \{ inputs, cursor \}/);
    assert.deepEqual(await state.get("cursor", "main"), { last: 0 });
  }
  const { poller } = await setupCursor(t, { source: { ...base, startCursor: async () => null } });
  assert.match((await poller.pollOnce()).error.message, /startCursor\(\) gave no cursor/);
});

test("createPoller takes a cursor source, and refuses one with half the pair", async (t) => {
  const { state, pipeline } = await setupCursor(t);
  const base = { instance: "main", state, pipeline, intervalMs: 1000 };
  assert.ok(createPoller({ ...base, source: cursorFeed.create() }));
  assert.throws(() => createPoller({ ...base, source: { name: "x", readAfter() {} } }), TypeError);
});

test("run keeps its memory flat: many passes hang no growing reactions on one promise", async (t) => {
  const { poller, source, clock } = await setup(t, { pollerOptions: { jitter: 0 } });
  const controller = new AbortController();
  const asleep = async (calls) => {
    while (!(source.calls === calls && clock.pending() === 1)) await new Promise((resolve) => setImmediate(resolve));
  };
  const reactions = countReactions();
  const running = poller.run({ signal: controller.signal });
  await asleep(1);
  for (let pass = 2; pass <= 200; pass += 1) {
    await clock.advance(1000);
    await asleep(pass);
  }
  controller.abort();
  await running;
  assert.ok(reactions.most() < 20, "a promise gained a reaction on every pass");
  assert.equal(clock.pending(), 0);
});

test("a change that breaks the contract goes to the quarantine with its reason, and the good ones and the snapshot go on", async (t) => {
  const { poller, source, state, host, pipeline } = await setup(t);
  const toEvent = source.toEvent;
  source.toEvent = (change) => {
    const fields = toEvent(change);
    if (change.id === "bad") delete fields.dataschema;
    return fields;
  };
  source.items = { a: 1 };
  await poller.pollOnce();
  source.items = { a: 2, bad: 1, c: 1 };
  assert.deepEqual(await poller.pollOnce(), { ok: true, changes: 2, quarantined: 1 });
  const held = await state.listQuarantine();
  assert.equal(held.length, 1);
  assert.equal(held[0].instance, "main");
  assert.equal(held[0].input.dedupkey.startsWith("main:bad:created:"), true);
  assert.match(held[0].lastError, /dataschema/);
  assert.deepEqual(host.alerts.map((a) => [a.code, a.instance]), [["quarantined", "main"]]);
  assert.match(host.alerts[0].message, /dataschema/);
  assert.deepEqual(Object.keys((await state.get("snapshot", "main")).items).sort(), ["a", "bad", "c"]);
  await pipeline.tick();
  assert.deepEqual(host.delivered.map((e) => e.type).sort(), ["created", "updated"]);
  // The next poll does not see the broken change again.
  assert.deepEqual(await poller.pollOnce(), { ok: true, changes: 0 });
  assert.equal(host.alerts.length, 1);
  assert.equal((await pipeline.status()).quarantined, 1);
});

test("a cursor input that breaks the contract goes to the quarantine, and the good ones and the cursor go on", async (t) => {
  const base = cursorFeed.create();
  const readAfter = async (cursor, opts) => {
    const batch = await base.readAfter(cursor, opts);
    return { ...batch, inputs: batch.inputs.map(({ dataschema, ...input }) => (input.data.n === 2 ? input : { ...input, dataschema })) };
  };
  const { poller, state, host, pipeline } = await setupCursor(t, { source: { ...base, readAfter } });
  await poller.pollOnce();
  base.add({ n: 1 });
  base.add({ n: 2 });
  base.add({ n: 3 });
  assert.deepEqual(await poller.pollOnce(), { ok: true, changes: 2, quarantined: 1 });
  assert.deepEqual(await state.get("cursor", "main"), { last: 3 });
  const held = await state.listQuarantine();
  assert.deepEqual(held.map((h) => h.input.data.n), [2]);
  assert.match(held[0].lastError, /dataschema/);
  assert.deepEqual(host.alerts.map((a) => a.code), ["quarantined"]);
  await pipeline.tick();
  assert.deepEqual(host.delivered.map((e) => e.data.n), [1, 3]);
});

test("a good poll passes the source's held-back parts to health", async (t) => {
  const seen = [];
  const health = { recordPoll: () => {}, recordDegraded: (...args) => seen.push(args) };
  const { poller, source } = await setup(t, { pollerOptions: { health } });
  source.degraded = () => ["calendar work failed to sync on the last 3 polls"];
  await poller.pollOnce();
  assert.deepEqual(seen, [["main", ["calendar work failed to sync on the last 3 polls"]]]);
});
