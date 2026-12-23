// unpoll runs the Gmail source from a settings file alone: no embedder code.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeConfig, readConfigFile, startUnpoll } from "unpoll";
import { createFakeHost } from "unpoll/testing";
import { addr, fakeGmailServer } from "./helpers.mjs";
import pkg from "../package.json" with { type: "json" };

const TOKEN_ENV = "GMAIL_TEST_REFRESH_TOKEN";

// Wait for a state, never for a length of time: the deadline only ends a test that would hang.
async function until(check, deadlineMs = 15000) {
  const end = Date.now() + deadlineMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("the awaited state never came");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function startFromSettings(t, gmail, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "gmail-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env[TOKEN_ENV] = "made-up-refresh";
  t.after(() => delete process.env[TOKEN_ENV]);
  const settings = {
    stateDir: join(dir, "state"),
    pollIntervalMs: 5,
    jitter: 0,
    sources: [
      {
        name: "gmail",
        instance: "inbox",
        module: pkg.name,
        options: {
          account: addr("owner"),
          oauth: { clientId: "made-up-client", refreshTokenEnv: TOKEN_ENV },
          apiBase: gmail.apiBase,
          tokenUrl: gmail.tokenUrl,
          acceptFilter: "keep-everything",
          ...extra,
        },
      },
    ],
  };
  const file = join(dir, "settings.json");
  await writeFile(file, JSON.stringify(settings));
  const host = createFakeHost();
  const run = await startUnpoll({ config: composeConfig({ file: await readConfigFile(file) }), deliver: host.deliver, baseDir: dir });
  t.after(() => run.stop());
  // The first read saves the starting cursor; mail after it becomes events.
  await until(async () => (await run.state.get("cursor", "inbox")) !== null);
  return { run, host };
}

test("unpoll run with this package named in a settings file delivers a new inbox message as one event", async (t) => {
  const gmail = await fakeGmailServer();
  t.after(() => gmail.close());
  const { run, host } = await startFromSettings(t, gmail);

  gmail.deliver("m1");
  await until(() => host.delivered.length === 1);
  const reads = gmail.calls.history;
  await until(() => gmail.calls.history >= reads + 3);
  await run.stop();

  assert.equal(host.delivered.length, 1);
  const [event] = host.delivered;
  assert.equal(event.type, "gmail.message.added");
  assert.equal(event.instance, "inbox");
  assert.equal(event.dedupkey, "message.added:m1");
  assert.equal(event.data.messageId, "m1");
  assert.equal(gmail.calls.token, 1);
});

test("a backlog larger than one read's bound is delivered over several reads, with no loss and no repeat", async (t) => {
  const gmail = await fakeGmailServer({ pageSize: 2 });
  t.after(() => gmail.close());
  const { run, host } = await startFromSettings(t, gmail, { maxMessagesPerRead: 3 });

  const backlog = Array.from({ length: 10 }, (_, i) => `b${i}`);
  for (const id of backlog) gmail.deliver(id);
  await until(() => host.delivered.length === backlog.length);
  const reads = gmail.calls.history;
  await until(() => gmail.calls.history >= reads + 3);
  await run.stop();

  assert.deepEqual(
    host.delivered.map((e) => e.data.messageId),
    backlog,
  );
  // Each message was fetched once: a read resumes where the last one stopped.
  assert.deepEqual(gmail.calls.messages, backlog);
});
