import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAlerts, createCommandSink, DEFAULT_REPEAT_MS } from "../src/alerts/index.mjs";
import { createHealth } from "../src/health/index.mjs";
import { openState } from "../src/state/index.mjs";
import { createFakeClock, createFakeHost } from "../src/testing/index.mjs";
import { recorder, scratch, writeProgram } from "./e2e/helpers.mjs";

const quiet = { pending: 0, retrying: 0, quarantined: 0, oldestPendingAt: null, nextDueAt: null, fatal: [] };

async function setup(t, status = quiet, options = {}) {
  const dir = await scratch(t);
  const state = await openState(join(dir, "state"));
  const host = createFakeHost();
  const clock = createFakeClock();
  const current = { status };
  const health = createHealth({ getStatus: async () => current.status, state, host, clock, ...options });
  return { state, host, clock, health, current };
}

test("an idle pipeline is ok and the report is saved", async (t) => {
  const { health, state, clock } = await setup(t);
  const report = await health.tick();
  assert.deepEqual([report.status, report.reasons], ["ok", []]);
  assert.equal(report.checkedAt, new Date(clock.now()).toISOString());
  assert.deepEqual(await state.get("health", "status"), report);
});

test("a quarantined event makes it degraded", async (t) => {
  const { health } = await setup(t, { ...quiet, quarantined: 2 });
  const report = await health.tick();
  assert.equal(report.status, "degraded");
  assert.match(report.reasons[0], /2 events in the quarantine/);
});

test("an event waiting longer than the limit makes it degraded", async (t) => {
  const { health, clock, current } = await setup(t, quiet, { stuckAfterMs: 1000 });
  current.status = { ...quiet, pending: 1, oldestPendingAt: clock.now() };
  assert.equal((await health.tick()).status, "ok");
  await clock.advance(1001);
  const report = await health.tick();
  assert.equal(report.status, "degraded");
  assert.match(report.reasons[0], /waiting/);
});

test("repeated poll failures make it degraded and one success clears them", async (t) => {
  const { health } = await setup(t, quiet, { pollFailureLimit: 2 });
  health.recordPoll("main", false, "timeout");
  assert.equal((await health.tick()).status, "ok");
  health.recordPoll("main", false, "timeout");
  const report = await health.tick();
  assert.equal(report.status, "degraded");
  assert.match(report.reasons[0], /main.*2 polls.*timeout/);
  health.recordPoll("main", true);
  assert.equal((await health.tick()).status, "ok");
});

test("a stopped instance makes it unhealthy, which outranks degraded", async (t) => {
  const { health } = await setup(t, { ...quiet, fatal: ["main"], quarantined: 1 });
  const report = await health.tick();
  assert.equal(report.status, "unhealthy");
  assert.equal(report.reasons.length, 2);
});

test("an alert is raised when the state changes and not while it stays the same", async (t) => {
  const { health, host, current } = await setup(t);
  await health.tick();
  assert.equal(host.alerts.length, 0);
  current.status = { ...quiet, quarantined: 1 };
  await health.tick();
  await health.tick();
  assert.deepEqual(host.alerts.map((a) => a.code), ["degraded"]);
  current.status = { ...quiet, fatal: ["main"] };
  await health.tick();
  assert.deepEqual(host.alerts.map((a) => a.code), ["degraded", "unhealthy"]);
  current.status = quiet;
  await health.tick();
  assert.deepEqual(host.alerts.map((a) => a.code), ["degraded", "unhealthy", "recovered"]);
});

test("the last saved state is remembered across a restart, so a restart does not repeat an alert", async (t) => {
  const { health, state, host, current } = await setup(t);
  current.status = { ...quiet, quarantined: 1 };
  await health.tick();
  const again = createHealth({ getStatus: async () => current.status, state, host, clock: createFakeClock() });
  await again.tick();
  assert.equal(host.alerts.length, 1);
});

test("the first healthy check after a stop raises recovered", async (t) => {
  const { health, host, state } = await setup(t);
  await state.put("health", "status", { status: "stopped", code: 4 });
  await health.tick();
  assert.deepEqual(host.alerts.map((a) => a.code), ["recovered"]);
});

// Health wired to the real alert layer, as a run wires them.
async function wired(t, sink) {
  const parts = await setup(t);
  const alerts = createAlerts({ sink, clock: parts.clock });
  const raised = [];
  const host = { alert: (a) => raised.push(alerts.raise(a)) };
  const health = createHealth({ getStatus: async () => parts.current.status, state: parts.state, host, clock: parts.clock });
  const tick = async () => {
    await health.tick();
    await Promise.all(raised);
  };
  return { ...parts, tick };
}

test("a fault, a recovery and the same fault inside one window send two fault alerts", async (t) => {
  const sent = [];
  const { tick, current, clock } = await wired(t, (a) => sent.push(a.code));
  for (const status of [{ ...quiet, quarantined: 1 }, quiet, { ...quiet, quarantined: 1 }, quiet]) {
    current.status = status;
    await tick();
    await clock.advance(1000);
  }
  assert.deepEqual(sent, ["degraded", "recovered", "degraded", "recovered"]);
});

test("a lasting fault whose first alert command fails sends it again, once per window", async (t) => {
  const dir = await scratch(t);
  const out = join(dir, "alerts.txt");
  const program = await writeProgram(dir, "fail.mjs", recorder(out, { code: 1 }));
  const failures = [];
  const sink = createCommandSink({ argv: [process.execPath, program], onFailure: (r) => failures.push(r) });
  const { tick, current, clock } = await wired(t, sink);
  const runs = async () => (await readFile(out, "utf8")).trim().split("\n").length;
  // The reason changes at every check, as a waiting event's age does.
  current.status = { ...quiet, pending: 1, oldestPendingAt: clock.now() - 2 * DEFAULT_REPEAT_MS };
  await tick();
  await clock.advance(DEFAULT_REPEAT_MS - 1);
  await tick();
  assert.deepEqual([await runs(), failures.length], [1, 1]);
  await clock.advance(1);
  await tick();
  await tick();
  assert.equal(await runs(), 2);
});

test("a report saved without an alert time raises its lasting fault once", async (t) => {
  const { health, state, host } = await setup(t, { ...quiet, quarantined: 1 });
  await state.put("health", "status", { status: "degraded" });
  await health.tick();
  await health.tick();
  assert.deepEqual(host.alerts.map((a) => a.code), ["degraded"]);
});

test("createHealth needs a way to read the status", () => {
  assert.throws(() => createHealth({}), TypeError);
});

test("a source that names a held-back part makes the health degraded, and clears when it stops", async (t) => {
  const { health, host } = await setup(t);
  health.recordDegraded("cal", ["calendar work failed to sync on the last 3 polls"]);
  const report = await health.tick();
  assert.equal(report.status, "degraded");
  assert.match(report.reasons[0], /cal: calendar work/);
  assert.deepEqual(host.alerts.map((a) => a.code), ["degraded"]);
  health.recordDegraded("cal", []);
  assert.equal((await health.tick()).status, "ok");
});
