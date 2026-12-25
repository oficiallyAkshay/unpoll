import test from "node:test";
import assert from "node:assert/strict";
import { createPeopleClient } from "../src/client.mjs";
import { refreshingToken } from "unpoll/auth";
import { HOSTS } from "../src/constants.mjs";

function fakeFetch(answers) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
    const { status = 200, body = "", headers = {} } = answers.shift() ?? {};
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, headers: new Headers(headers), text: async () => raw, json: async () => JSON.parse(raw) };
  };
  return { fetch, calls };
}

const client = (answers) => {
  const f = fakeFetch(answers);
  return { ...f, client: createPeopleClient({ fetch: f.fetch, getAccessToken: async () => "made-up-access" }) };
};

test("the client calls only the People API and the token endpoint on Google's hosts", () => {
  assert.deepEqual(HOSTS, ["https://people.googleapis.com", "https://oauth2.googleapis.com"]);
});

test("connections.list is one GET with the access token and returns { data }", async () => {
  const { client: c, calls } = client([{ body: { connections: [], nextSyncToken: "s1" } }]);
  assert.deepEqual(await c.people.connections.list({ personFields: "names", syncToken: undefined, requestSyncToken: true, pageSize: 1000 }), {
    data: { connections: [], nextSyncToken: "s1" },
  });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "https://people.googleapis.com/v1/people/me/connections?personFields=names&requestSyncToken=true&pageSize=1000");
  assert.equal(calls[0].headers.Authorization, "Bearer made-up-access");
  assert.deepEqual(Object.keys(c.people.connections), ["list"]);
  assert.throws(() => createPeopleClient({ fetch }), /getAccessToken must be a function/);
});

test("a 401, and a 403 that is no quota answer, are sign-in errors with a fixed message", async () => {
  const { client: c } = client([{ status: 401 }, { status: 401 }, { status: 403, body: 'PERMISSION_DENIED for Zebulon' }]);
  await assert.rejects(c.people.connections.list({}), { code: "auth", status: 401, transient: false });
  await assert.rejects(c.people.connections.list({}), (err) => err.code === "auth" && err.status === 403 && !err.message.includes("Zebulon"));
});

test("a 429, and a 403 that names a quota, are 429 with Retry-After in milliseconds", async () => {
  const { client: c } = client([{ status: 429, headers: { "retry-after": "3" } }, { status: 403, body: "RATE_LIMIT_EXCEEDED" }]);
  await assert.rejects(c.people.connections.list({}), { code: 429, retryAfterMs: 3000, transient: true });
  await assert.rejects(c.people.connections.list({}), (err) => err.code === 429 && err.retryAfterMs === undefined);
});

test("a 410, and a 400 that names EXPIRED_SYNC_TOKEN, say the token is gone; other answers keep their status", async () => {
  const { client: c } = client([{ status: 410 }, { status: 400, body: "EXPIRED_SYNC_TOKEN" }, { status: 400, body: "bad" }, { status: 503 }]);
  await assert.rejects(c.people.connections.list({}), { code: 410 });
  await assert.rejects(c.people.connections.list({}), { code: 400, reason: "EXPIRED_SYNC_TOKEN" });
  await assert.rejects(c.people.connections.list({}), (err) => err.code === 400 && err.reason === undefined);
  await assert.rejects(c.people.connections.list({}), { code: 503 });
});

test("a 400 INVALID_ARGUMENT is told by its reason, as Google answers a sync token it does not accept", async () => {
  const body = JSON.stringify({ error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" } });
  const { client: c } = client([{ status: 400, body }]);
  await assert.rejects(c.people.connections.list({}), { code: 400, reason: "INVALID_ARGUMENT" });
});

test("the access token is fetched once and kept until shortly before it expires; a refused refresh token is auth", async () => {
  const { fetch, calls } = fakeFetch([{ body: { access_token: "a1", expires_in: 3600 } }, { body: { access_token: "a2", expires_in: 3600 } }, { status: 400, body: {} }, { status: 503, body: {} }]);
  let nowMs = 0;
  const get = refreshingToken({ clientId: "made-up-client", clientSecret: "made-up-secret", refreshToken: "made-up-refresh", fetch, now: () => nowMs });
  assert.deepEqual(await Promise.all([get(), get()]), ["a1", "a1"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
  nowMs = 3600 * 1000;
  assert.equal(await get(), "a2");
  nowMs = 2 * 3600 * 1000;
  await assert.rejects(get(), { code: "auth", transient: false });
  await assert.rejects(get(), { code: 503, transient: true });
});

test("a 401 with a held token reads again with a fresh one and succeeds with two token calls", async () => {
  const f = fakeFetch([{ status: 401, body: "no" }, { body: { connections: [], nextSyncToken: "s1" } }]);
  let tokenCalls = 0;
  const getAccessToken = refreshingToken({
    clientId: "made-up-client",
    refreshToken: "made-up-refresh",
    fetch: async () => {
      tokenCalls += 1;
      const body = JSON.stringify({ access_token: `made-up-access-${tokenCalls}`, expires_in: 3600 });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    },
  });
  await getAccessToken();
  const c = createPeopleClient({ fetch: f.fetch, getAccessToken });
  assert.deepEqual((await c.people.connections.list({ personFields: "names" })).data, { connections: [], nextSyncToken: "s1" });
  assert.equal(tokenCalls, 2);
  assert.equal(f.calls[0].headers.Authorization, "Bearer made-up-access-1");
  assert.equal(f.calls[1].headers.Authorization, "Bearer made-up-access-2");
});

test("two 401 answers in a row give the auth error", async () => {
  const { client: c, calls } = client([{ status: 401 }, { status: 401 }]);
  await assert.rejects(c.people.connections.list({ personFields: "names" }), { code: "auth", transient: false });
  assert.equal(calls.length, 2);
});
