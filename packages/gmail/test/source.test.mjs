import test from "node:test";
import assert from "node:assert/strict";
import { ACCEPT_FILTERS, DEFAULT_ACCEPT_FILTER, apiVersion, create, messageToInput } from "../src/index.mjs";
import { createGmailClient } from "../src/client.mjs";
import { refreshingToken } from "unpoll/auth";
import { added, addr, fakeClient, gmailError, message } from "./helpers.mjs";

const base = (extra = {}) => ({
  account: addr("owner"),
  audience: "https://receiver.invalid/push",
  serviceAccountEmail: addr("pusher", "iam.invalid"),
  verifier: { verifyIdToken: async () => ({}) },
  clock: { now: () => Date.UTC(2030, 0, 1) },
  ...extra,
});

const passing = message("ok");
const failing = message("bad", { results: "mx.google.com; dmarc=fail header.from=example.org" });

test("the accept filter is strict by default", () => {
  assert.equal(DEFAULT_ACCEPT_FILTER, "strict");
  assert.deepEqual([...ACCEPT_FILTERS], ["strict", "keep-everything"]);
});

test("strict drops a sender that failed DMARC; keep-everything delivers it and records the result", async () => {
  const read = async (settings) => {
    const client = fakeClient({ pages: [{ history: [added("ok"), added("bad")], historyId: "9" }], messages: { ok: passing, bad: failing } });
    const source = create(base({ client, ...settings }));
    return (await source.readAfter({ startHistoryId: "1" })).inputs;
  };

  assert.deepEqual((await read({})).map((i) => i.data.messageId), ["ok"]);
  const open = await read({ acceptFilter: "keep-everything" });
  assert.deepEqual(open.map((i) => i.data.messageId), ["ok", "bad"]);
  assert.equal(open[1].data.dmarcPass, false);
});

test("an unknown accept filter is a config error", () => {
  assert.throws(() => create(base({ acceptFilter: "loose" })), { code: "config" });
});

test("an input has the dedup key message.added:<messageId> and is untrusted", () => {
  const input = messageToInput(passing, { account: addr("owner"), dmarc: { pass: true, result: "pass" }, nowMs: 0 });
  assert.equal(input.dedupkey, "message.added:ok");
  assert.equal(input.type, "gmail.message.added");
  assert.equal(input.subject, "mailbox");
  assert.equal(input.dataschema, "urn:unpoll-gmail:gmail.message.v1");
  assert.equal(input.untrusted, true);
  assert.equal(input.time, "2023-11-14T22:13:20.000Z");
  assert.equal(input.data.subject, "subject ok");
});

test("a push gives no input, and a push for another mailbox is marked foreign", () => {
  const source = create(base({ client: fakeClient() }));
  const push = (emailAddress) => JSON.stringify({ message: { data: Buffer.from(JSON.stringify({ emailAddress, historyId: "5" })).toString("base64") } });
  assert.equal(source.parse(push(addr("owner"))).foreign, false);
  assert.equal(source.parse(push(addr("someone"))).foreign, true);
  assert.deepEqual(source.toInputs(source.parse(push(addr("owner")))), []);
});

test("without the push settings the source only reads; half of them is a config error", () => {
  const reader = create({ account: addr("owner"), client: fakeClient() });
  assert.deepEqual(Object.keys(reader).sort(), ["name", "readAfter", "startCursor"]);
  assert.throws(() => create({ account: addr("owner"), client: fakeClient(), audience: "https://receiver.invalid/push" }), { code: "config" });
  assert.throws(() => create({ client: fakeClient() }), { code: "config", message: "account is required" });
  assert.throws(() => create({ account: addr("owner"), client: fakeClient(), maxMessagesPerRead: 0 }), { code: "config" });
});

test("settings with no client need oauth with a clientId and the refresh token in the environment", () => {
  assert.throws(() => create({ account: addr("owner") }), { code: "config", message: /oauth with a clientId/ });
  assert.throws(() => create({ account: addr("owner"), oauth: { clientId: "c" }, env: {} }), { code: "config", message: /GMAIL_REFRESH_TOKEN/ });
  assert.equal(create({ account: addr("owner"), oauth: { clientId: "c", refreshTokenEnv: "MINE" }, env: { MINE: "r" } }).name, "gmail");
});

test("the first cursor is the mailbox's current history id", async () => {
  const source = create(base({ client: fakeClient({ profile: { historyId: 700 } }) }));
  assert.deepEqual(await source.startCursor(), { startHistoryId: "700" });
});

test("an expired cursor starts again at the mailbox position read before the backfill", async () => {
  const order = [];
  const client = fakeClient({ historyError: gmailError(404) });
  let at = 900;
  client.getProfile = async () => (order.push("profile"), { historyId: at });
  const backfill = async () => {
    order.push("backfill");
    at = 950; // mail arrived while the backfill ran
  };
  const read = await create(base({ client, backfill })).readAfter({ startHistoryId: "1" });
  assert.deepEqual(order, ["profile", "backfill"]);
  assert.deepEqual(read, { inputs: [], cursor: { startHistoryId: "900" } });
  await assert.rejects(create(base({ client, backfill: async () => Promise.reject(new Error("backfill failed")) })).readAfter({ startHistoryId: "1" }), {
    message: "backfill failed",
  });
});

test("an expired cursor with no backfill logs one warning that names the skipped span", async () => {
  const client = fakeClient({ historyError: gmailError(404), profile: { historyId: 900 } });
  const logs = [];
  const read = await create(base({ client, log: (entry) => logs.push(entry) })).readAfter({ startHistoryId: "12" });
  assert.deepEqual(read, { inputs: [], cursor: { startHistoryId: "900" } });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "warn");
  assert.match(logs[0].message, /mail was skipped/);
  assert.deepEqual(logs[0].fields, { fromHistoryId: "12", toHistoryId: "900", at: "2030-01-01T00:00:00.000Z" });

  const quiet = [];
  await create(base({ client, backfill: async () => {}, log: (entry) => quiet.push(entry) })).readAfter({ startHistoryId: "12" });
  assert.deepEqual(quiet, []);

  const broken = create(base({ client, log: () => { throw new Error("log down"); } }));
  assert.deepEqual(await broken.readAfter({ startHistoryId: "12" }), read);
});

test("a refused sign-in (401) is an auth error that is not transient; other errors pass as they are", async () => {
  const refused = create(base({ client: fakeClient({ historyError: gmailError(401) }) }));
  await assert.rejects(refused.readAfter({ startHistoryId: "1" }), { code: "auth", transient: false });
  const busy = create(base({ client: fakeClient({ historyError: gmailError(500) }) }));
  await assert.rejects(busy.readAfter({ startHistoryId: "1" }), { code: 500 });
  const noProfile = create(base({ client: Object.assign(fakeClient(), { getProfile: async () => Promise.reject(gmailError(401)) }) }));
  await assert.rejects(noProfile.startCursor(), { code: "auth" });
});

test("the refresh token gives an access token that is kept until a minute before it expires", async () => {
  let now = 0;
  const forms = [];
  const fetch = async (url, init) => (forms.push(new URLSearchParams(init.body)), { ok: true, status: 200, text: async () => JSON.stringify({ access_token: `t${forms.length}`, expires_in: 120 }) });
  const get = refreshingToken({ clientId: "c", clientSecret: "s", refreshToken: "r", tokenUrl: "http://token.invalid", fetch, now: () => now });
  assert.deepEqual(await Promise.all([get(), get()]), ["t1", "t1"]);
  now = 59000;
  assert.equal(await get(), "t1");
  now = 61000;
  assert.equal(await get(), "t2");
  assert.equal(forms[0].get("grant_type"), "refresh_token");
  assert.equal(forms[0].get("client_secret"), "s");
});

test("a refused refresh token is a sign-in error; a token endpoint that fails is transient", async () => {
  const answer = (status) => async () => ({ ok: false, status, text: async () => JSON.stringify({ error: "x" }) });
  await assert.rejects(refreshingToken({ clientId: "c", refreshToken: "r", fetch: answer(400) })(), { code: "auth", transient: false });
  await assert.rejects(refreshingToken({ clientId: "c", refreshToken: "r", fetch: answer(503) })(), { code: 503, transient: true });
});

test("a token address left out of the settings falls back to the Google token address, and the request has a time limit", async () => {
  const seen = [];
  const fetch = async (url, init) => (seen.push({ url: String(url), signal: init.signal }), { ok: true, status: 200, text: async () => JSON.stringify({ access_token: "t", expires_in: 120 }) });
  await refreshingToken({ clientId: "c", refreshToken: "r", tokenUrl: undefined, fetch })();
  assert.equal(seen[0].url, "https://oauth2.googleapis.com/token");
  assert.ok(seen[0].signal instanceof AbortSignal);
});

test("an input names its sender address, lowercased, for unpoll's per-address cap", () => {
  const dmarc = { pass: true, result: "pass" };
  assert.equal(messageToInput(message("a", { from: "Flood@Example.org" }), { account: addr("owner"), dmarc, nowMs: 0 }).sender, "flood@example.org");
  assert.equal(messageToInput(message("b", { from: addr("plain") }), { account: addr("owner"), dmarc, nowMs: 0 }).sender, addr("plain"));
});

test("the module declares the contract version it targets", () => {
  assert.equal(apiVersion, 1);
});

test("the client sends the token, the history type and the start id, and reports the HTTP status", async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init.headers.Authorization });
    return seen.length === 1 ? { ok: true, json: async () => ({ historyId: "7" }) } : { ok: false, status: 404 };
  };
  const client = createGmailClient({ fetch, getAccessToken: async () => "tok" });
  assert.deepEqual(await client.listHistory({ startHistoryId: "5" }), { historyId: "7" });
  assert.match(seen[0].url, /\/history\?startHistoryId=5&historyTypes=messageAdded$/);
  assert.equal(seen[0].auth, "Bearer tok");
  await assert.rejects(client.getMessage("x"), { code: 404 });
});

test("a 401 is read again once with a forced fresh token, and the call succeeds", async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push(init.headers.Authorization);
    return seen.length === 1 ? { ok: false, status: 401, text: async () => "" } : { ok: true, status: 200, json: async () => ({ historyId: "7" }) };
  };
  let forced = 0;
  const getAccessToken = async (options) => (options?.force ? (forced += 1, "fresh") : "stale");
  const client = createGmailClient({ fetch, getAccessToken });
  assert.deepEqual(await client.listHistory({ startHistoryId: "5" }), { historyId: "7" });
  assert.equal(forced, 1);
  assert.deepEqual(seen, ["Bearer stale", "Bearer fresh"]);
});

test("a second 401 stays an error with code 401", async () => {
  const fetch = async () => ({ ok: false, status: 401, text: async () => "" });
  const client = createGmailClient({ fetch, getAccessToken: async () => "tok" });
  await assert.rejects(client.getProfile(), { code: 401 });
});

test("the package exports its built-in Gmail client", async () => {
  const api = await import("../src/index.mjs");
  assert.equal(api.createGmailClient, createGmailClient);
});

test("the client registers the watch on the inbox only", async () => {
  const seen = [];
  const fetch = async (url, init) => (seen.push(JSON.parse(init.body)), { ok: true, json: async () => ({}) });
  await createGmailClient({ fetch, getAccessToken: async () => "tok" }).watch({ topicName: "projects/p/topics/t" });
  assert.deepEqual(seen[0], { topicName: "projects/p/topics/t", labelIds: ["INBOX"], labelFilterBehavior: "include" });
});
