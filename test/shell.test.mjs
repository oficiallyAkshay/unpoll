import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { DEFAULTS } from "../src/contract/index.mjs";
import {
  createBearerVerifier,
  createHandler,
  readBodyCapped,
  startReceiver,
} from "../src/shell/index.mjs";

const TOKEN = "test-token-value";
const GOOD = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const BODY = JSON.stringify({ change: 1 });

const closeServer = (server) =>
  new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });

async function boot(t, options = {}) {
  const seen = [];
  const logs = [];
  const handler = createHandler({
    verify: createBearerVerifier(TOKEN),
    onNotification: async (notification) => {
      seen.push(notification);
    },
    log: (entry) => logs.push(entry),
    ...options,
  });
  const server = await startReceiver({ port: 0, handler });
  t.after(() => closeServer(server));
  return { seen, logs, url: (path = DEFAULTS.path) => `http://127.0.0.1:${server.address().port}${path}` };
}

const post = (url, body = BODY, headers = GOOD) => fetch(url, { method: "POST", headers, body });

function fakeRes() {
  const res = {
    status: null,
    headers: null,
    body: "",
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers;
    },
    end(body, done) {
      res.body = body ?? "";
      done?.();
    },
  };
  return res;
}

function fakeReq({ method = "POST", url = DEFAULTS.path, headers = GOOD, chunks = [BODY] } = {}) {
  const req = Readable.from(chunks.map((c) => Buffer.from(c)));
  return Object.assign(req, { method, url, headers });
}

test("health check answers without a token", async (t) => {
  const { url } = await boot(t);
  const res = await fetch(url("/healthz"));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
});

test("any other method or path is a 404", async (t) => {
  const { url, seen } = await boot(t);
  for (const res of [await fetch(url()), await post(url("/other")), await fetch(url("/healthz"), { method: "POST", body: "x" })]) {
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { ok: false, error: "not-found" });
  }
  assert.deepEqual(seen, []);
});

test("a good token and body is handed over parsed and answered 204", async (t) => {
  const { url, seen } = await boot(t);
  const res = await post(url());
  assert.equal(res.status, 204);
  assert.deepEqual(seen, [{ change: 1 }]);
});

test("a missing or wrong token is a 401 and nothing is handed over", async (t) => {
  const { url, seen, logs } = await boot(t);
  for (const headers of [{}, { authorization: "Bearer nope" }, { authorization: "Basic abc" }, { authorization: "Bearer " }]) {
    const res = await post(url(), BODY, headers);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { ok: false, error: "unauthorized" });
  }
  assert.deepEqual(seen, []);
  assert.equal(logs.length, 4);
  assert.ok(logs.every((l) => l.level === "warn" && !JSON.stringify(l).includes(TOKEN)));
});

test("the body cap is checked before the token", async (t) => {
  const { url, seen } = await boot(t, { bodyLimitBytes: 16 });
  const big = "x".repeat(64);
  for (const headers of [{}, { authorization: "Bearer nope" }, GOOD]) {
    const res = await post(url(), big, headers);
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { ok: false, error: "body-too-large" });
  }
  assert.deepEqual(seen, []);
});

test("a body exactly at the cap is accepted", async (t) => {
  const { url, seen } = await boot(t, { bodyLimitBytes: Buffer.byteLength(BODY) });
  assert.equal((await post(url())).status, 204);
  assert.equal(seen.length, 1);
});

test("the token is checked before the body is parsed", async (t) => {
  const { url, seen } = await boot(t);
  assert.equal((await post(url(), "not json", { authorization: "Bearer nope" })).status, 401);
  const res = await post(url(), "not json");
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, error: "bad-envelope" });
  assert.deepEqual(seen, []);
});

test("an unreachable verifier is a 503, not a 401", async (t) => {
  const verify = async () => ({ ok: false, kind: "unavailable", reason: "lookup failed" });
  const { url, seen, logs } = await boot(t, { verify });
  const res = await post(url());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, error: "verifier-unavailable" });
  assert.deepEqual(seen, []);
  assert.equal(logs[0].level, "warn");
});

test("a verifier that throws is a 503 internal error", async (t) => {
  const { url, logs } = await boot(t, { verify: async () => { throw new Error("crash"); } });
  const res = await post(url());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, error: "internal" });
  assert.equal(logs[0].level, "error");
});

const SECRET_TOKEN = "aaaa1111.bbbb2222.cccc3333";
const secretParts = [SECRET_TOKEN, ...SECRET_TOKEN.split(".")];
const leaks = (logs) => secretParts.filter((part) => JSON.stringify(logs).includes(part));

test("verifier error text that holds the bearer token never reaches a log line", async (t) => {
  const headers = { authorization: `Bearer ${SECRET_TOKEN}` };
  const cases = [
    async () => { throw new Error(`Wrong number of segments in token: ${SECRET_TOKEN}`); },
    async () => ({ ok: false, kind: "invalid", reason: `Token used too late, ${SECRET_TOKEN}` }),
    async () => ({ ok: false, kind: "unavailable", reason: `lookup failed for ${SECRET_TOKEN}` }),
    async () => ({ ok: false, kind: `bad ${SECRET_TOKEN}`, reason: "x" }),
  ];
  for (const verify of cases) {
    const { url, logs } = await boot(t, { verify });
    const res = await post(url(), BODY, headers);
    assert.ok([401, 503].includes(res.status));
    assert.equal(logs.length, 1);
    assert.deepEqual(leaks(logs), []);
  }
});

test("a rejected push logs only a fixed reason code", async (t) => {
  for (const [headers, code] of [[{}, "missing"], [{ authorization: "Bearer nope" }, "invalid"]]) {
    const { url, logs } = await boot(t);
    await post(url(), BODY, headers);
    assert.deepEqual(logs[0].fields, { kind: code });
  }
  const { url, logs } = await boot(t, { verify: async () => ({ ok: false, kind: "unavailable", reason: "lookup failed" }) });
  await post(url());
  assert.deepEqual(logs[0].fields, { kind: "unavailable" });
});

test("a handoff that throws is a 503 so the sender retries", async (t) => {
  const { url, logs } = await boot(t, { onNotification: async () => { throw new Error("disk full"); } });
  const res = await post(url());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, error: "processing-failed" });
  assert.equal(logs[0].level, "error");
});

test("a custom parser and path are honoured, and a parser that throws is a 400", async (t) => {
  const { url, seen } = await boot(t, { path: "/hook", parse: (body, headers) => ({ body, type: headers["content-type"] }) });
  assert.equal((await post(url())).status, 404);
  assert.equal((await post(url("/hook"))).status, 204);
  assert.deepEqual(seen, [{ body: BODY, type: "application/json" }]);
  const failing = await boot(t, { parse: () => { throw new Error("no"); } });
  assert.equal((await post(failing.url())).status, 400);
});

test("the handler needs a verifier and a handoff", () => {
  assert.throws(() => createHandler({ onNotification: async () => {} }), TypeError);
  assert.throws(() => createHandler({ verify: async () => ({ ok: true }) }), TypeError);
});

test("an oversize body is answered 413 and the connection is destroyed", async () => {
  const req = fakeReq({ chunks: ["12345", "67890"] });
  const res = fakeRes();
  await createHandler({ verify: createBearerVerifier(TOKEN), onNotification: async () => {}, bodyLimitBytes: 8 })(req, res);
  assert.equal(res.status, 413);
  assert.equal(res.headers.Connection, "close");
  assert.equal(req.destroyed, true);
});

test("a socket error while reading is a 400 read-error", async () => {
  const req = new Readable({ read() {} });
  Object.assign(req, { method: "POST", url: DEFAULTS.path, headers: GOOD });
  queueMicrotask(() => req.destroy(new Error("reset")));
  const res = fakeRes();
  const logs = [];
  await createHandler({ verify: createBearerVerifier(TOKEN), onNotification: async () => {}, log: (e) => logs.push(e) })(req, res);
  assert.equal(res.status, 400);
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: "read-error" });
  assert.equal(logs[0].level, "warn");
});

test("the handler never throws, even when the response cannot be written", async () => {
  const res = { writeHead() { throw new Error("socket gone"); }, end() {} };
  const logs = [];
  await createHandler({ verify: createBearerVerifier(TOKEN), onNotification: async () => {}, log: (e) => logs.push(e) })(fakeReq({ method: "GET", url: "/healthz" }), res);
  assert.equal(logs[0].level, "error");
});

test("the byte count comes from the bytes read, not a declared length", async () => {
  const stream = (...sizes) => Readable.from(sizes.map((n) => Buffer.alloc(n, 97)));
  await assert.rejects(readBodyCapped(stream(10, 10), 15), { code: "body-too-large" });
  assert.equal((await readBodyCapped(stream(10, 10), 20)).length, 20);
});

test("a read error rejects with that error", async () => {
  const req = new Readable({ read() {} });
  queueMicrotask(() => req.destroy(new Error("boom")));
  await assert.rejects(readBodyCapped(req, 10), /boom/);
});

test("the bearer verifier needs a non-empty token", () => {
  for (const bad of ["", undefined, 5]) assert.throws(() => createBearerVerifier(bad), TypeError);
});

test("the bearer verifier says why it refused", async () => {
  const verify = createBearerVerifier(TOKEN);
  assert.deepEqual(await verify({ headers: GOOD }), { ok: true });
  assert.equal((await verify({ headers: {} })).kind, "missing");
  assert.equal((await verify({ headers: { authorization: "Bearer wrong" } })).kind, "invalid");
  assert.equal((await verify({ headers: { authorization: `bearer ${TOKEN}` } })).kind, "missing");
});

test("the receiver listens on loopback with the default timeouts", async (t) => {
  const handler = createHandler({ verify: async () => ({ ok: true }), onNotification: async () => {} });
  const server = await startReceiver({ port: 0, handler });
  t.after(() => closeServer(server));
  assert.equal(server.address().address, "127.0.0.1");
  assert.equal(server.headersTimeout, DEFAULTS.headersTimeoutMs);
  assert.equal(server.requestTimeout, DEFAULTS.requestTimeoutMs);
});

test("the receiver rejects with the original error when the port is taken", async (t) => {
  const handler = () => {};
  const first = await startReceiver({ port: 0, handler });
  t.after(() => closeServer(first));
  await assert.rejects(startReceiver({ port: first.address().port, handler }), { code: "EADDRINUSE" });
});

test("the receiver takes an injected server factory and the default port", async () => {
  const fake = new EventEmitter();
  const listened = [];
  fake.listen = (port, host, done) => {
    listened.push([port, host]);
    done();
  };
  const handler = () => {};
  let received;
  const server = await startReceiver({ handler, createServer: (h) => { received = h; return fake; } });
  assert.equal(server, fake);
  assert.equal(received, handler);
  assert.deepEqual(listened, [[DEFAULTS.port, DEFAULTS.host]]);
});
