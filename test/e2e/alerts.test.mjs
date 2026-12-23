import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAlerts, createCommandSink } from "../../src/alerts/index.mjs";
import { createFakeClock } from "../../src/testing/index.mjs";
import { recorder, scratch, writeProgram } from "./helpers.mjs";

const alert = (over = {}) => ({ code: "quarantined", message: "event e1 moved", instance: "main", ...over });

test("an alert goes to the sink and to the log", async () => {
  const sent = [];
  const logs = [];
  const alerts = createAlerts({ sink: (a) => sent.push(a), log: (l) => logs.push(l) });
  assert.equal(await alerts.raise(alert()), true);
  assert.deepEqual(sent, [alert()]);
  assert.equal(logs[0].level, "warn");
  assert.match(logs[0].message, /alert quarantined: event e1 moved/);
});

test("the same alert is passed on once per window, a different one at once", async () => {
  const clock = createFakeClock();
  const sent = [];
  const alerts = createAlerts({ sink: (a) => sent.push(a), clock, repeatMs: 1000 });
  assert.equal(await alerts.raise(alert()), true);
  assert.equal(await alerts.raise(alert()), false);
  assert.equal(await alerts.raise(alert({ message: "event e2 moved" })), true);
  await clock.advance(999);
  assert.equal(await alerts.raise(alert()), false);
  await clock.advance(1);
  assert.equal(await alerts.raise(alert()), true);
  assert.equal(sent.length, 3);
});

test("a sink or log hook that throws does not stop an alert", async () => {
  const logs = [];
  const alerts = createAlerts({
    sink: async () => {
      throw new Error("sink is down");
    },
    log: (l) => {
      logs.push(l);
      if (l.level === "warn") throw new Error("log is down");
    },
  });
  assert.equal(await alerts.raise(alert()), true);
  assert.equal(logs.at(-1).level, "error");
  assert.match(logs.at(-1).fields.error, /sink is down/);
});

test("an alert without a sink is still logged, and a bare value does not throw", async () => {
  const logs = [];
  const alerts = createAlerts({ log: (l) => logs.push(l) });
  assert.equal(await alerts.raise(alert()), true);
  assert.equal(await alerts.raise(undefined), true);
  assert.equal(logs.length, 2);
});

test("a command sink gets the alert as one line of JSON, and a failure is reported", async (t) => {
  const dir = await scratch(t);
  const out = join(dir, "alerts.txt");
  const ok = await writeProgram(dir, "ok.mjs", recorder(out));
  await createCommandSink({ argv: [process.execPath, ok] })(alert());
  assert.equal(await readFile(out, "utf8"), `${JSON.stringify(alert())}\n`);

  const bad = await writeProgram(dir, "bad.mjs", recorder(out, { code: 1 }));
  const failures = [];
  await createCommandSink({ argv: [process.execPath, bad], onFailure: (r) => failures.push(r) })(alert());
  assert.match(failures[0], /exited with code 1/);
});
