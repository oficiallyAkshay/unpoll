import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { composeConfig, loadSource, startUnpoll } from "../../src/index.mjs";
import { validateEvent } from "../../src/contract/validate.mjs";
import { recorder, scratch, until, writeProgram } from "./helpers.mjs";

const kit = (name) => fileURLToPath(new URL(`../../src/testing/kit/${name}`, import.meta.url));
const TOKEN = "made-up-test-token";

// The whole path with nothing outside this machine: two reference sources
// loaded by path from the settings, delivery to a command, a push over a
// loopback socket, an alert command, and a clean stop.
test("end to end: a polled change and a pushed change reach the command, then it stops cleanly", async (t) => {
  const dir = await scratch(t);
  const delivered = join(dir, "delivered.jsonl");
  const alerted = join(dir, "alerts.jsonl");
  const handler = await writeProgram(dir, "handler.mjs", recorder(delivered));
  const alarm = await writeProgram(dir, "alarm.mjs", recorder(alerted));

  const config = composeConfig({
    file: {
      stateDir: join(dir, "state"),
      port: 0,
      pollIntervalMs: 5,
      jitter: 0,
      sources: [
        { name: "feed", instance: "feed", module: kit("poll-only.mjs"), options: { items: { a: { n: 1 } } } },
        { name: "group", instance: "group", module: kit("push-group.mjs") },
      ],
    },
  });
  const created = {};
  const load = async (entry, opts) => (created[entry.name] = await loadSource(entry, opts));
  const run = await startUnpoll({
    config,
    command: [process.execPath, handler],
    alertCommand: [process.execPath, alarm],
    token: TOKEN,
    load,
  });
  t.after(() => run.stop());
  assert.equal(typeof run.port, "number");
  const lines = async () => (await readFile(delivered, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));

  // The listener answers its health check, and refuses a push with the wrong token.
  const url = `http://127.0.0.1:${run.port}`;
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  const body = JSON.stringify({ sentAt: "2026-01-01T00:00:00.000Z", changes: [{ instance: "group-a", id: "m1", rev: 1 }] });
  const post = (token, text = body) => fetch(`${url}${config.path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: text });
  assert.equal((await post("wrong-token")).status, 401);
  assert.equal((await post(TOKEN, "not a push")).status, 400);
  assert.deepEqual(await lines(), []);

  // A change found by polling is delivered after the first poll saved the feed.
  await until(() => run.state.get("snapshot", "feed"));
  created.feed.setItems({ a: { n: 2 } });
  await until(async () => (await lines()).length === 1);

  // A pushed change is delivered, and the same push again is dropped.
  assert.equal((await post(TOKEN)).status, 204);
  assert.equal((await post(TOKEN)).status, 204);
  await until(async () => (await lines()).length === 2);

  const [polled, pushed] = await lines();
  for (const event of [polled, pushed]) assert.equal(validateEvent(event).ok, true);
  assert.deepEqual([polled.source, polled.instance, polled.type, polled.sequence], ["unpoll://poll-only/feed/account-1", "feed", "updated", 0]);
  assert.deepEqual([pushed.source, pushed.instance, pushed.dedupkey, pushed.sequence], ["unpoll://push-group/group-a/account-1", "group-a", "push-group:group-a:m1:1", 0]);
  assert.equal(polled.untrusted, true);
  await until(async () => (await run.pipeline.status()).pending === 0);

  // Stopping is clean: exit 0, the port is closed, the lock is free, nothing is left to deliver.
  await run.stop();
  assert.deepEqual((await run.exited).code, 0);
  await assert.rejects(fetch(`${url}/healthz`));
  await assert.rejects(stat(join(config.stateDir, "unpoll.lock")), { code: "ENOENT" });
  assert.equal((await lines()).length, 2);
  assert.equal(await readFile(alerted, "utf8").catch(() => ""), "");
});

test("end to end: a permanent sign-in failure runs the alert command once with code auth, then exits 4", async (t) => {
  const dir = await scratch(t);
  const alerted = join(dir, "alerts.jsonl");
  const handler = await writeProgram(dir, "handler.mjs", recorder(join(dir, "delivered.jsonl")));
  const alarm = await writeProgram(dir, "alarm.mjs", recorder(alerted));
  const config = composeConfig({
    file: { stateDir: join(dir, "state"), port: 0, pollIntervalMs: 5, jitter: 0, sources: [{ name: "feed", instance: "feed", module: "unused" }] },
  });
  const load = async () => ({
    name: "feed",
    poll: async () => {
      throw Object.assign(new Error("raw provider text"), { code: "auth", transient: false });
    },
    toEvent: () => ({}),
  });
  const run = await startUnpoll({ config, command: [process.execPath, handler], alertCommand: [process.execPath, alarm], load });
  assert.equal((await run.exited).code, 4);
  const lines = (await readFile(alerted, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].code, "auth");
  assert.ok(!JSON.stringify(lines[0]).includes("raw provider text"));
});

test("end to end: a command that fails is retried until it works, with the same event", async (t) => {
  const dir = await scratch(t);
  const marker = join(dir, "attempts.txt");
  const handler = await writeProgram(
    dir,
    "flaky.mjs",
    `import { appendFileSync, readFileSync } from "node:fs";
let input = ""; process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  appendFileSync(${JSON.stringify(marker)}, input);
  process.exit(readFileSync(${JSON.stringify(marker)}, "utf8").split("\\n").filter(Boolean).length < 2 ? 1 : 0);
});`,
  );
  const config = composeConfig({
    file: {
      stateDir: join(dir, "state"),
      pollIntervalMs: 5,
      jitter: 0,
      backoff: { baseMs: 5, factor: 1, maxMs: 5, jitter: 0 },
      sources: [{ name: "feed", instance: "feed", module: kit("poll-only.mjs") }],
    },
  });
  const created = {};
  const run = await startUnpoll({
    config,
    command: [process.execPath, handler],
    load: async (entry, opts) => (created.feed = await loadSource(entry, opts)),
  });
  t.after(() => run.stop());
  await until(() => run.state.get("snapshot", "feed"));
  created.feed.setItems({ x: { n: 1 } });
  await until(async () => (await run.pipeline.status()).pending === 0 && (await readFile(marker, "utf8").catch(() => "")).includes("\n"));
  const tries = (await readFile(marker, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(tries.length, 2);
  assert.equal(tries[0].id, tries[1].id);
  await run.stop();
});
