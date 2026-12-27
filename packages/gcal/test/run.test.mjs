// unpoll runs the Calendar source from a settings file alone: no embedder code.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeConfig, readConfigFile, runCli, startUnpoll } from "unpoll";
import { createFakeHost } from "unpoll/testing";
import { ev } from "./helpers.mjs";
import pkg from "../package.json" with { type: "json" };

const TOKEN_ENV = "GCAL_TEST_REFRESH_TOKEN";

// Wait for a state, never for a length of time: the deadline only ends a test that would hang.
async function until(check, deadlineMs = 15000) {
  const end = Date.now() + deadlineMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("the awaited state never came");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// A Calendar API and token endpoint on 127.0.0.1. A listing with a sync token
// returns the events added since that token was given.
async function fakeCalendarServer() {
  const events = [];
  const calls = { token: 0, list: 0, unauthorised: 0 };
  const send = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/token") {
      calls.token += 1;
      return send(res, 200, { access_token: "made-up-access", expires_in: 3600 });
    }
    if (req.headers.authorization !== "Bearer made-up-access") {
      calls.unauthorised += 1;
      return send(res, 401, {});
    }
    if (req.method === "GET" && url.pathname === "/calendar/v3/calendars/primary/events") {
      calls.list += 1;
      const from = Number(url.searchParams.get("syncToken") ?? 0);
      return send(res, 200, { items: events.slice(from), nextSyncToken: String(events.length) });
    }
    return send(res, 404, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    tokenUrl: `${base}/token`,
    apiBase: `${base}/calendar/v3`,
    add: (event) => events.push(event),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function settingsFile(t, options) {
  const dir = await mkdtemp(join(tmpdir(), "gcal-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = {
    stateDir: join(dir, "state"),
    pollIntervalMs: 5,
    jitter: 0,
    sources: [{ name: "gcal", instance: "work", module: pkg.name, options }],
  };
  const file = join(dir, "settings.json");
  await writeFile(file, JSON.stringify(settings));
  return { dir, file };
}

test("unpoll run with this package named in a settings file delivers a new calendar event as one event", async (t) => {
  const calendar = await fakeCalendarServer();
  t.after(() => calendar.close());
  process.env[TOKEN_ENV] = "made-up-refresh";
  t.after(() => delete process.env[TOKEN_ENV]);
  const { dir, file } = await settingsFile(t, {
    account: "work",
    oauth: { clientId: "made-up-client", refreshTokenEnv: TOKEN_ENV },
    apiBase: calendar.apiBase,
    tokenUrl: calendar.tokenUrl,
  });
  const host = createFakeHost();
  // No address is set, so the source takes no pushes and the run needs no push token.
  const run = await startUnpoll({
    config: composeConfig({ file: await readConfigFile(file) }),
    deliver: host.deliver,
    baseDir: dir,
  });
  t.after(() => run.stop());

  await until(() => calendar.calls.list >= 2);
  calendar.add(ev("e1", "etag-1"));
  await until(() => host.delivered.length === 1);
  const lists = calendar.calls.list;
  await until(() => calendar.calls.list >= lists + 3);
  await run.stop();

  assert.equal(host.delivered.length, 1);
  const [event] = host.delivered;
  assert.equal(event.instance, "work");
  assert.equal(event.subject, "primary");
  assert.equal(event.dedupkey, "primary/e1@etag-1");
  assert.equal(event.data.eventId, "e1");
  assert.equal(calendar.calls.token, 1);
  assert.equal(calendar.calls.unauthorised, 0);

  // The same settings with an address take pushes, so a run with no token is refused.
  const pushing = await settingsFile(t, {
    account: "work",
    oauth: { clientId: "made-up-client", refreshTokenEnv: TOKEN_ENV },
    apiBase: calendar.apiBase,
    tokenUrl: calendar.tokenUrl,
    address: "https://example.org/hooks/gcal",
  });
  await assert.rejects(
    startUnpoll({
      config: composeConfig({ file: await readConfigFile(pushing.file) }),
      deliver: createFakeHost().deliver,
      baseDir: pushing.dir,
    }),
    /a token is needed to trust them/,
  );
});

test("unpoll doctor names the missing refresh token variable", async (t) => {
  const missing = "GCAL_TEST_UNSET_TOKEN";
  delete process.env[missing];
  const { file } = await settingsFile(t, { oauth: { clientId: "made-up-client", refreshTokenEnv: missing } });
  const out = [];
  const code = await runCli(["doctor", "--config", file, "--deliver-command", JSON.stringify([process.execPath])], {
    env: { PATH: process.env.PATH },
    stdout: { write: (s) => out.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 3);
  assert.match(out.join(""), new RegExp(`FAIL source gcal: .*${missing}`));
});
