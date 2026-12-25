import test from "node:test";
import assert from "node:assert/strict";
import { create } from "../src/index.mjs";
import { createCalendarClient } from "../src/client.mjs";
import { refreshingToken } from "unpoll/auth";
import { HOSTS } from "../src/constants.mjs";

// A fetch that records each request and answers from a list of { status, body }.
function fakeFetch(answers) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
    const { status = 200, body = "" } = answers.shift() ?? {};
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
  return { fetch, calls };
}

test("the client calls only the Calendar API and the token endpoint on Google's hosts", () => {
  assert.deepEqual(HOSTS, ["https://www.googleapis.com", "https://oauth2.googleapis.com"]);
});

test("the client sends events.list, events.watch and channels.stop with the access token, and returns { data }", async () => {
  const { fetch, calls } = fakeFetch([{ body: { items: [], nextSyncToken: "s1" } }, { body: { id: "ch-1" } }, { status: 204 }]);
  const client = createCalendarClient({ fetch, getAccessToken: async () => "made-up-access" });

  assert.deepEqual(await client.events.list({ calendarId: "team@example.test", showDeleted: true, syncToken: undefined }), {
    data: { items: [], nextSyncToken: "s1" },
  });
  assert.deepEqual(await client.events.watch({ calendarId: "primary", requestBody: { id: "ch-1", type: "web_hook" } }), { data: { id: "ch-1" } });
  assert.deepEqual(await client.channels.stop({ requestBody: { id: "ch-1", resourceId: "r-1" } }), { data: {} });

  assert.equal(calls[0].url, "https://www.googleapis.com/calendar/v3/calendars/team%40example.test/events?showDeleted=true");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers.Authorization, "Bearer made-up-access");
  assert.equal(calls[1].url, "https://www.googleapis.com/calendar/v3/calendars/primary/events/watch");
  assert.deepEqual(JSON.parse(calls[1].body), { id: "ch-1", type: "web_hook" });
  assert.equal(calls[2].url, "https://www.googleapis.com/calendar/v3/channels/stop");
  assert.equal(calls[2].method, "POST");
});

test("a non-2xx answer throws with the status as code, and 401 is a sign-in error", async () => {
  const { fetch } = fakeFetch([{ status: 410 }, { status: 401 }, { status: 401 }]);
  const client = createCalendarClient({ fetch, getAccessToken: async () => "made-up-access" });
  await assert.rejects(client.events.list({ calendarId: "primary" }), { code: 410 });
  await assert.rejects(client.events.list({ calendarId: "primary" }), { code: "auth", status: 401, transient: false });
  assert.throws(() => createCalendarClient({ fetch }), /getAccessToken must be a function/);
});

test("a 401 is read again once with a forced fresh token, and the call succeeds", async () => {
  const { fetch, calls } = fakeFetch([{ status: 401 }, { body: { items: [], nextSyncToken: "s1" } }]);
  const forced = [];
  const getAccessToken = async (options) => (options?.force ? (forced.push(options), "made-up-fresh") : "made-up-stale");
  const client = createCalendarClient({ fetch, getAccessToken });
  assert.deepEqual((await client.events.list({ calendarId: "primary" })).data, { items: [], nextSyncToken: "s1" });
  assert.equal(forced.length, 1);
  assert.deepEqual(calls.map((c) => c.headers.Authorization), ["Bearer made-up-stale", "Bearer made-up-fresh"]);
});

test("the access token is fetched once and kept until shortly before it expires", async () => {
  const { fetch, calls } = fakeFetch([{ body: { access_token: "a1", expires_in: 3600 } }, { body: { access_token: "a2", expires_in: 3600 } }]);
  let nowMs = 0;
  const get = refreshingToken({ clientId: "made-up-client", clientSecret: "made-up-secret", refreshToken: "made-up-refresh", fetch, now: () => nowMs });
  assert.deepEqual(await Promise.all([get(), get()]), ["a1", "a1"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("client_secret"), "made-up-secret");
  nowMs = 3600 * 1000;
  assert.equal(await get(), "a2");
});

test("a refused refresh token is a sign-in error; any other token failure is tried again", async () => {
  const { fetch } = fakeFetch([{ status: 400, body: {} }, { status: 503, body: "down" }]);
  const get = refreshingToken({ clientId: "made-up-client", refreshToken: "made-up-refresh", fetch });
  await assert.rejects(get(), { code: "auth", transient: false });
  await assert.rejects(get(), { code: 503, transient: true });
});

test("create builds the client from oauth, and refuses settings that cannot build one", async () => {
  const env = { MY_TOKEN: "made-up-refresh" };
  const source = await create({ oauth: { clientId: "made-up-client", refreshTokenEnv: "MY_TOKEN" }, env });
  assert.equal(source.name, "gcal");
  await assert.rejects(create({ env }), /client needs events.list, or give oauth with a clientId/);
  await assert.rejects(create({ oauth: { refreshTokenEnv: "MY_TOKEN" }, env }), /oauth needs a clientId/);
  await assert.rejects(create({ oauth: null, env }), /oauth needs a clientId/);
  await assert.rejects(create({ oauth: { clientId: "made-up-client" }, env: {} }), /GCAL_REFRESH_TOKEN must hold the refresh token/);
});

test("a given client object wins over oauth", async () => {
  let listed = 0;
  const client = { events: { list: async () => (listed++, { data: { items: [], nextSyncToken: "s" } }) } };
  const source = await create({ client, oauth: { clientId: "made-up-client" }, env: {} });
  await source.poll();
  assert.equal(listed, 1);
});
