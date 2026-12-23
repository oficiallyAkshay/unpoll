import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { runDoctor } from "../../src/cli/doctor.mjs";
import { composeConfig } from "../../src/config/index.mjs";
import { atomicWrite } from "../../src/ports/atomic-write.mjs";
import { systemRandom } from "../../src/ports/random.mjs";
import { installShutdown, startUnpoll, STOP_ALERT_RESET_MS } from "../../src/run/index.mjs";
import { createFakeClock, createFakeHost } from "../../src/testing/index.mjs";
import * as pollOnly from "../../src/testing/kit/poll-only.mjs";
import * as cursorFeed from "../../src/testing/kit/cursor-feed.mjs";
import { countReactions, scratch, until } from "./helpers.mjs";

const FAST = { baseMs: 5, factor: 1, maxMs: 5, jitter: 0 };

async function setup(t, { sources = [{ name: "feed", instance: "main", module: "unused" }], extra = {} } = {}) {
  const dir = await scratch(t);
  const config = composeConfig({
    file: { stateDir: join(dir, "state"), pollIntervalMs: 5, jitter: 0, port: 0, backoff: FAST, sources, ...extra },
  });
  const created = {};
  const load = async (entry) => (created[entry.instance] = pollOnly.create({ items: { a: { n: 1 } } }));
  return { dir, config, created, load, host: createFakeHost() };
}

// The first poll saves the feed as it is; only changes after that become events.
const baseline = (run, instance = "main") => until(() => run.state.get("snapshot", instance));

const lockExists =(config) =>
  stat(join(config.stateDir, "unpoll.lock")).then(
    () => true,
    () => false,
  );

test("stop() ends the run with code 0 and frees the lock for the next process", async (t) => {
  const { config, load, host } = await setup(t);
  const run = await startUnpoll({ config, deliver: host.deliver, load });
  assert.equal(run.port, null);
  assert.equal(await lockExists(config), true);
  await run.stop();
  assert.deepEqual(await run.exited, { code: 0, reason: "stopped" });
  assert.equal(await lockExists(config), false);
  const again = await startUnpoll({ config, deliver: host.deliver, load });
  await again.stop();
  assert.equal((await again.exited).code, 0);
});

test("a second process on the same state folder is refused and the first goes on", async (t) => {
  const { config, load, host, created } = await setup(t);
  const run = await startUnpoll({ config, deliver: host.deliver, load });
  await assert.rejects(startUnpoll({ config, deliver: host.deliver, load }), { code: "locked" });
  assert.equal(await lockExists(config), true);
  await baseline(run);
  created.main.setItems({ a: { n: 2 } });
  await until(() => host.delivered.length === 1);
  await run.stop();
});

test("a change is delivered, a retry is tried again, and nothing repeats", async (t) => {
  const { config, load, created } = await setup(t);
  const host = createFakeHost({ replies: [{ status: "retry", reason: "busy" }] });
  const run = await startUnpoll({ config, deliver: host.deliver, load });
  await baseline(run);
  created.main.setItems({ a: { n: 2 } });
  await until(() => host.delivered.length === 2);
  assert.equal(host.delivered[0].id, host.delivered[1].id);
  assert.equal(host.delivered[0].type, "updated");
  await run.stop();
  assert.equal(host.delivered.length, 2);
  assert.deepEqual((await run.pipeline.status()).pending, 0);
});

test("reading the status while changes are being saved does not fail a write", async (t) => {
  const { config, load, created } = await setup(t);
  const host = createFakeHost();
  const run = await startUnpoll({ config, deliver: host.deliver, load });
  await baseline(run);
  let reading = true;
  const reads = (async () => {
    while (reading) await run.pipeline.status();
  })();
  for (let n = 2; n < 40; n += 1) {
    created.main.setItems({ a: { n } });
    await until(() => host.delivered.length === n - 1);
  }
  reading = false;
  await reads;
  assert.deepEqual((await run.pipeline.status()).fatal, []);
  await run.stop();
  assert.equal((await run.exited).code, 0);
});

test("a source that needs a new sign-in ends the run with code 4", async (t) => {
  const { config, host } = await setup(t);
  const load = async () => ({
    name: "feed",
    poll: async () => {
      throw Object.assign(new Error("sign in again"), { code: "auth", transient: false });
    },
    toEvent: () => ({}),
  });
  const run = await startUnpoll({ config, deliver: host.deliver, alert: (a) => host.alert(a), load });
  assert.deepEqual(await run.exited, { code: 4, reason: "sign in again" });
  assert.equal(await lockExists(config), false);
  assert.equal(host.alerts.length, 1);
  assert.equal(host.alerts[0].code, "auth");
  assert.equal(host.alerts[0].message, "a source needs a new sign-in");
  assert.ok(!JSON.stringify(host.alerts[0]).includes("sign in again"));
});

test("two sources that both need a new sign-in raise one alert", async (t) => {
  const two = [
    { name: "feed", instance: "one", module: "unused" },
    { name: "feed", instance: "two", module: "unused" },
  ];
  const { config, host } = await setup(t, { sources: two });
  const load = async () => ({
    name: "feed",
    poll: async () => {
      throw Object.assign(new Error("raw provider text"), { code: "auth", transient: false });
    },
    toEvent: () => ({}),
  });
  const run = await startUnpoll({ config, deliver: host.deliver, alert: (a) => host.alert(a), load });
  assert.equal((await run.exited).code, 4);
  assert.equal(host.alerts.length, 1);
});

test("a source whose poll hangs does not keep a sign-in stop from finishing", { timeout: 20000 }, async (t) => {
  const two = [
    { name: "feed", instance: "stuck", module: "unused" },
    { name: "feed", instance: "signedout", module: "unused" },
  ];
  const { config, host } = await setup(t, { sources: two });
  let hung = false;
  const load = async (entry) => ({
    name: "feed",
    poll: async () => {
      if (entry.instance === "stuck") {
        hung = true;
        return new Promise(() => {});
      }
      await until(() => hung);
      throw Object.assign(new Error("sign in again"), { code: "auth", transient: false });
    },
    toEvent: () => ({}),
  });
  const run = await startUnpoll({ config, deliver: host.deliver, load });
  assert.equal((await run.exited).code, 4);
});

test("a stop that cannot be saved is logged and the run still ends with its code", async (t) => {
  const { config, host } = await setup(t);
  const load = async () => ({
    name: "feed",
    poll: async () => {
      throw Object.assign(new Error("sign in again"), { code: "auth", transient: false });
    },
    toEvent: () => ({}),
  });
  const logs = [];
  const write = (path, data) =>
    data.includes('"stopped"') ? Promise.reject(new Error("disk full")) : atomicWrite(path, data, { random: systemRandom });
  const run = await startUnpoll({ config, deliver: host.deliver, load, stateOptions: { write }, log: (l) => logs.push(l) });
  assert.equal((await run.exited).code, 4);
  assert.ok(logs.some((l) => l.message === "the stop could not be saved" && l.fields.error === "disk full"));
  assert.equal(await lockExists(config), false);
});

test("an alert that throws does not keep a run with a sign-in failure alive", async (t) => {
  const { config, host } = await setup(t);
  const load = async () => ({
    name: "feed",
    poll: async () => {
      throw Object.assign(new Error("sign in again"), { code: "auth", transient: false });
    },
    toEvent: () => ({}),
  });
  const run = await startUnpoll({
    config,
    deliver: host.deliver,
    alert: async () => {
      throw new Error("alert failed");
    },
    load,
  });
  // The run ends; the alert was not sent, so with 7 in place of 4.
  assert.equal((await run.exited).code, 7);
});

test("a sign-in problem that may pass does not end the run", async (t) => {
  const { config, host } = await setup(t);
  let polls = 0;
  const load = async () => ({
    name: "feed",
    poll: async () => {
      polls += 1;
      throw Object.assign(new Error("try later"), { code: "auth", transient: true });
    },
    toEvent: () => ({}),
  });
  const logs = [];
  const run = await startUnpoll({ config, deliver: host.deliver, load, log: (l) => logs.push(l) });
  await until(() => polls >= 3);
  await run.stop();
  assert.equal((await run.exited).code, 0);
  assert.ok(logs.some((l) => l.message === "a poll failed"));
});

test("an instance that stopped after a failed write ends the run with code 6, after its alerts", async (t) => {
  const { config, load, created } = await setup(t);
  const host = createFakeHost();
  let broken = false;
  const write = (path, data) =>
    broken && path.includes("journal") ? Promise.reject(new Error("disk full")) : atomicWrite(path, data, { random: systemRandom });
  const run = await startUnpoll({
    config,
    deliver: host.deliver,
    alert: (a) => host.alert(a),
    load,
    stateOptions: { write },
    healthIntervalMs: 5,
  });
  await baseline(run);
  broken = true;
  created.main.setItems({ a: { n: 2 } });
  assert.deepEqual((await run.exited).code, 6);
  assert.deepEqual(host.alerts.map((a) => a.code).sort(), ["state-write-failed", "unhealthy"]);
  assert.equal(await lockExists(config), false);
});

test("a push source with no token to trust it is a settings error and frees the lock", async (t) => {
  const { config, host } = await setup(t, { sources: [{ name: "group", instance: "pusher", module: "unused" }] });
  const load = async () => (await import("../../src/testing/kit/push-group.mjs")).create();
  await assert.rejects(startUnpoll({ config, deliver: host.deliver, load }), { code: "config", message: /token/ });
  assert.equal(await lockExists(config), false);
});

test("a source with neither poll nor push is a settings error", async (t) => {
  const { config, host } = await setup(t);
  await assert.rejects(startUnpoll({ config, deliver: host.deliver, load: async () => ({ name: "x" }) }), { code: "config" });
  assert.equal(await lockExists(config), false);
});

test("a source with half a pair is refused, even beside a whole one", async (t) => {
  const { config, host } = await setup(t);
  const load = async () => ({ ...pollOnly.create(), parse: () => ({}) });
  const started = startUnpoll({ config, deliver: host.deliver, load });
  // Should it start after all, stop it, so that a failure ends the test run.
  t.after(() => started.then((run) => run.stop(), () => {}));
  await assert.rejects(started, { code: "config", message: /parse\(\) and toInputs\(\) go together/ });
  assert.equal(await lockExists(config), false);
  const report = await runDoctor({ config, command: [process.execPath], load });
  assert.deepEqual(
    report.checks.filter((c) => !c.ok).map((c) => [c.name, c.detail, c.code]),
    [["source feed", "parse() and toInputs() go together", 3]],
  );
});

test("a cursor source runs on its own pollIntervalMs beside a polling source on the global one", async (t) => {
  const sources = [
    { name: "feed", instance: "main", module: "unused" },
    { name: "rows", instance: "chat", module: "unused", pollIntervalMs: 10 },
  ];
  const { config, host } = await setup(t, { sources, extra: { pollIntervalMs: 60 * 60 * 1000 } });
  const reads = { main: 0, chat: 0 };
  const created = {};
  const load = async (entry) => {
    const made = entry.instance === "chat" ? cursorFeed.create() : pollOnly.create({ items: { a: { n: 1 } } });
    const count = (name) => async (...args) => {
      reads[entry.instance] += 1;
      return made[name](...args);
    };
    return (created[entry.instance] = entry.instance === "chat" ? { ...made, readAfter: count("readAfter") } : { ...made, poll: count("poll") });
  };
  const clock = createFakeClock();
  const run = await startUnpoll({ config, deliver: host.deliver, load, clock });
  t.after(() => run.stop());
  await until(() => reads.chat === 1 && reads.main === 1);
  // Both source loops and the health check sleep on the clock before it moves.
  await until(() => clock.pending() >= 3);
  created.chat.add({ text: "hi" });
  await clock.advance(10);
  await until(() => host.delivered.length === 1);
  assert.equal(host.delivered[0].source, "unpoll://cursor-feed/chat/account-1");
  assert.deepEqual(reads, { main: 1, chat: 2 });
  await run.stop();
});

test("a push to a source that reads a cursor feed starts its next read at once, with no input of its own", async (t) => {
  const sources = [{ name: "rows", instance: "chat", module: "unused" }];
  const { config, host } = await setup(t, { sources, extra: { pollIntervalMs: 60 * 60 * 1000 } });
  let reads = 0;
  let made;
  const load = async () => {
    made = cursorFeed.create();
    const readAfter = made.readAfter;
    return Object.assign(made, {
      readAfter: (...args) => ((reads += 1), readAfter(...args)),
      parse: (body) => JSON.parse(body),
      toInputs: () => [],
    });
  };
  const clock = createFakeClock();
  const run = await startUnpoll({ config, deliver: host.deliver, load, clock, token: "made-up-token" });
  t.after(() => run.stop());
  await until(() => reads === 1 && clock.pending() >= 2);
  made.add({ text: "hi" });
  const res = await fetch(`http://127.0.0.1:${run.port}${config.path}`, { method: "POST", headers: { authorization: "Bearer made-up-token" }, body: "{}" });
  assert.equal(res.status, 204);
  await until(() => host.delivered.length === 1);
  assert.equal(reads, 2);
  assert.equal(host.delivered[0].source, "unpoll://cursor-feed/chat/account-1");
  await run.stop();
});

test("the delivery loop sleeps until a retry is due, and not at all while nothing is pending", async (t) => {
  const dir = await scratch(t);
  const day = 24 * 60 * 60 * 1000;
  const due = 5 * 60 * 1000;
  const config = composeConfig({ file: { stateDir: join(dir, "state"), backoff: { baseMs: due, factor: 1, maxMs: due, jitter: 0 } } });
  const fake = createFakeClock();
  const sleeps = [];
  const clock = { now: fake.now, sleep: (ms) => (sleeps.push(ms), fake.sleep(ms)) };
  const host = createFakeHost({ replies: [{ status: "retry" }] });
  const run = await startUnpoll({ config, deliver: host.deliver, clock, healthIntervalMs: day });
  t.after(() => run.stop());
  await until(() => sleeps.length === 1);
  await fake.advance(10000);
  // Only the health check sleeps: with nothing pending the delivery loop has no timer.
  assert.deepEqual(sleeps, [day]);
  // An accept through the handle wakes the loop.
  await run.pipeline.accept({
    adapter: "feed",
    instance: "main",
    account: "account-1",
    subject: "inbox",
    type: "created",
    dedupkey: "k1",
    time: "2026-01-01T00:00:00.000Z",
    dataschema: "urn:example:change",
    data: {},
  });
  await until(() => host.delivered.length === 1 && sleeps.length >= 2);
  assert.deepEqual(sleeps, [day, due]);
  await fake.advance(due - 1);
  assert.equal(host.delivered.length, 1);
  await fake.advance(1);
  await until(() => host.delivered.length === 2);
  await run.stop();
  assert.deepEqual(sleeps, [day, due]);
});

test("one of deliver and command is required", async (t) => {
  const { config, load } = await setup(t);
  await assert.rejects(startUnpoll({ config, load }), TypeError);
  assert.equal(await lockExists(config), false);
});

test("shutdown stops once on the first signal and forces an exit on a second", async () => {
  const proc = new EventEmitter();
  const stops = [];
  const exits = [];
  const timers = [];
  const shutdown = installShutdown({
    stop: async (name) => stops.push(name),
    proc,
    exit: (code) => exits.push(code),
    setTimer: (fn) => (timers.push(fn), { unref() {} }),
    clearTimer: () => {},
  });
  proc.emit("SIGTERM");
  assert.deepEqual(stops, ["SIGTERM"]);
  assert.deepEqual(exits, []);
  proc.emit("SIGINT");
  assert.deepEqual(exits, [1]);
  assert.deepEqual(stops, ["SIGTERM"]);
  timers[0]();
  assert.deepEqual(exits, [1, 1]);
  shutdown.dispose();
  assert.equal(proc.listenerCount("SIGTERM") + proc.listenerCount("SIGINT"), 0);
});

test("shutdown forces an exit when stop fails, and needs a stop function", async () => {
  const proc = new EventEmitter();
  const exits = [];
  installShutdown({ stop: () => Promise.reject(new Error("stuck")), proc, exit: (c) => exits.push(c) });
  proc.emit("SIGTERM");
  await until(() => exits.length === 1);
  assert.deepEqual(exits, [1]);
  assert.throws(() => installShutdown({}), TypeError);
});

test("the delivery and health loops keep their memory flat: many passes hang no growing reactions on one promise", async (t) => {
  const dir = await scratch(t);
  const config = composeConfig({ file: { stateDir: join(dir, "state") } });
  const clock = createFakeClock();
  const host = createFakeHost();
  const reactions = countReactions();
  const run = await startUnpoll({ config, deliver: host.deliver, clock, healthIntervalMs: 10 });
  t.after(() => run.stop());
  await until(() => clock.pending() === 1);
  reactions.mark();
  for (let pass = 1; pass <= 100; pass += 1) {
    await run.pipeline.accept({
      adapter: "feed",
      instance: "main",
      account: "account-1",
      subject: "inbox",
      type: "created",
      dedupkey: `k${pass}`,
      time: "2026-01-01T00:00:00.000Z",
      dataschema: "urn:example:change",
      data: {},
    });
    await until(() => host.delivered.length === pass);
    await clock.advance(10);
    await until(() => clock.pending() === 1);
  }
  await run.stop();
  assert.ok(reactions.most() < 50, "a promise gained a reaction on every pass");
});

test("a run that stays healthy for an hour starts the count of failed stop alerts again; a shorter one does not", async (t) => {
  const { config, load, host } = await setup(t);
  const clock = createFakeClock();
  const run = await startUnpoll({ config, deliver: host.deliver, load, clock, healthIntervalMs: STOP_ALERT_RESET_MS });
  t.after(() => run.stop());
  await run.state.put("health", "stop-alert", { tries: 3 });
  await until(() => run.state.get("health", "status"));
  await clock.advance(STOP_ALERT_RESET_MS - 1);
  assert.deepEqual(await run.state.get("health", "stop-alert"), { tries: 3 });
  await clock.advance(1);
  await until(async () => (await run.state.get("health", "stop-alert"))?.tries === 0);
});

test("a stop that is not an unhealthy or sign-in stop starts the count of failed stop alerts again", async (t) => {
  const { config, load, host } = await setup(t);
  const run = await startUnpoll({ config, deliver: host.deliver, load });
  await run.state.put("health", "stop-alert", { tries: 3 });
  await run.stop();
  assert.deepEqual(await run.state.get("health", "stop-alert"), { tries: 0 });
});

test("a source started from the settings file gets the run's log, so its own warnings reach it", async (t) => {
  const { config, host } = await setup(t);
  const logged = [];
  const seen = [];
  const load = (entry, opts) => {
    seen.push(opts.log);
    return pollOnly.create({ items: { a: { n: 1 } } });
  };
  const run = await startUnpoll({ config, deliver: host.deliver, alert: (a) => host.alert(a), load, log: (line) => logged.push(line) });
  await until(() => seen.length > 0);
  assert.equal(typeof seen[0], "function");
  seen[0]({ level: "warn", message: "from a source", fields: {} });
  assert.deepEqual(logged.at(-1).message, "from a source");
  await run.stop();
});
