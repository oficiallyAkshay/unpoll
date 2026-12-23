import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as gcontacts from "../src/index.mjs";
import { refreshingToken } from "../src/client.mjs";
import { createFileStore } from "unpoll";
import { addressBook, person, PLANTED, PLANTED_NUMBER, setup } from "./helpers.mjs";

const tooMany = () => Object.assign(new Error("Contacts asked for fewer reads (429)"), { code: 429 });

test("an existing state folder of mode 755 is mode 700 after a write", async () => {
  const root = await mkdtemp(join(tmpdir(), "gcontacts-mode-"));
  try {
    const folder = join(root, "state");
    await mkdir(folder, { mode: 0o755 });
    await chmod(folder, 0o755);
    await createFileStore({ path: join(folder, "gcontacts.json") }).write({ syncToken: "made-up-sync" });
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the state file is mode 600 in a folder of mode 700, also over a leftover file of mode 644", async () => {
  const root = await mkdtemp(join(tmpdir(), "gcontacts-mode-"));
  try {
    const path = join(root, "state", "gcontacts.json");
    const store = createFileStore({ path });
    await store.write({ syncToken: "made-up-sync" });
    assert.equal((await stat(join(root, "state"))).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await writeFile(`${path}.tmp`, "left", { mode: 0o644 });
    await store.write({ syncToken: "made-up-sync-2" });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await store.read(), { syncToken: "made-up-sync-2" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a change of personFields under the same etag gives no event", async () => {
  const people = [person(1, "e1"), person(2, "e1")];
  // As Google answers: a contact holds only the fields that were asked for.
  const only = (fields, p) => Object.fromEntries(Object.entries(p).filter(([k]) => ["resourceName", "etag", "metadata", ...fields.split(",")].includes(k)));
  const list = ({ personFields }) => ({ data: { connections: people.map((p) => only(personFields, p)), nextSyncToken: "s" } });
  const { source, client, store } = await setup({ list, personFields: "names" });
  const first = await source.poll();
  const wider = await (await gcontacts.create({ client, store, personFields: "names,phoneNumbers" })).poll();
  assert.equal(client.calls.at(-1).syncToken, undefined);
  assert.deepEqual(wider, first);
});

test("every read asks for pages of 1,000 contacts and for a sync token", async () => {
  const { source, client } = await setup({ list: addressBook([person(1, "e1")]).list });
  await source.poll();
  await source.poll();
  for (const call of client.calls) {
    assert.equal(call.pageSize, 1000);
    assert.equal(call.requestSyncToken, true);
  }
});

test("an incremental read that gives no new sync token keeps the old one", async () => {
  let n = 0;
  const { source, client } = await setup({
    list: () => {
      n += 1;
      return { data: { connections: [person(1, "e1")], ...(n === 1 ? { nextSyncToken: "first" } : {}) } };
    },
  });
  await source.poll();
  await source.poll();
  await source.poll();
  assert.equal(client.calls.at(-1).syncToken, "first");
});

test("two polls at the same time read one after the other", async () => {
  let active = 0;
  let most = 0;
  const book = addressBook([person(1, "e1")]);
  const { source } = await setup({
    list: async (params) => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return book.list(params);
    },
  });
  await Promise.all([source.poll(), source.poll(), source.poll()]);
  assert.equal(most, 1);
});

test("a token read that gets 429 five times stops there and makes no full read", async () => {
  let n = 0;
  const { source, client } = await setup({
    list: () => {
      n += 1;
      if (n === 1) return { data: { connections: [person(1, "e1")], nextSyncToken: "s" } };
      throw tooMany();
    },
  });
  await source.poll();
  await assert.rejects(source.poll(), { code: 429 });
  assert.equal(client.calls.length, 1 + 5);
  assert.ok(client.calls.slice(1).every((call) => call.syncToken === "s"));
});

test("the source only polls: it has no push port", async () => {
  const { source } = await setup({ list: () => ({ data: {} }) });
  assert.deepEqual(Object.keys(source).sort(), ["name", "poll", "toEvent"]);
});

test("a feed item and its event hold only the resource name, the etag and the rev", async () => {
  const { source } = await setup({ list: addressBook([person(1, "e1")]).list });
  const feed = await source.poll();
  assert.deepEqual(Object.keys(feed["people/c1"]).sort(), ["etag", "resourceName", "rev"]);
  const event = source.toEvent({ kind: "created", id: "people/c1", rev: 1, value: feed["people/c1"] });
  assert.deepEqual(Object.keys(event.data).sort(), ["etag", "resourceName", "rev"]);
});

test("a log entry holds only the kind of read and the number of contacts, or the code", async () => {
  let n = 0;
  const { source, logs } = await setup({
    list: () => {
      n += 1;
      if (n === 2) throw Object.assign(new Error("boom"), { code: 500 });
      return { data: { connections: [person(1, "e1")], nextSyncToken: "s" } };
    },
  });
  await source.poll();
  await source.poll().catch(() => {});
  assert.deepEqual(logs.map((l) => Object.keys(l.fields).sort()), [["contacts", "kind"], ["code"]]);
});

function tokenFetch(answers) {
  const bodies = [];
  const fetch = async (url, init) => {
    bodies.push(init.body);
    const { status = 200, body = {} } = answers.shift();
    return { ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body };
  };
  return { fetch, bodies };
}

test("with no client secret the token request sends none", async () => {
  const { fetch, bodies } = tokenFetch([{ body: { access_token: "made-up-access", expires_in: 3600 } }]);
  await refreshingToken({ clientId: "made-up-client", refreshToken: "made-up-refresh", fetch })();
  assert.equal(new URLSearchParams(bodies[0]).has("client_secret"), false);
});

test("the access token is renewed one minute before it expires", async () => {
  const { fetch, bodies } = tokenFetch([{ body: { access_token: "a1", expires_in: 3600 } }, { body: { access_token: "a2", expires_in: 3600 } }]);
  let nowMs = 0;
  const get = refreshingToken({ clientId: "made-up-client", refreshToken: "made-up-refresh", fetch, now: () => nowMs });
  await get();
  nowMs = 3600 * 1000 - 60000 - 1;
  assert.equal(await get(), "a1");
  nowMs = 3600 * 1000 - 60000;
  assert.equal(await get(), "a2");
  assert.equal(bodies.length, 2);
});

test("a refused token request gives an error with no text of the answer", async () => {
  const { fetch } = tokenFetch([{ status: 400, body: { error: "invalid_grant", error_description: "made-up-refresh is bad" } }]);
  const get = refreshingToken({ clientId: "made-up-client", refreshToken: "made-up-refresh", fetch });
  await assert.rejects(get(), (err) => err.code === "auth" && !/invalid_grant|made-up/.test(`${err.message} ${err.stack}`));
});

test("the state after the first full read holds no name or number, only etag and rev", async () => {
  const { source, saved } = await setup({ list: addressBook([person(1, "e1"), person(2, "e1")]).list });
  await source.poll();
  const state = saved();
  assert.ok(!JSON.stringify(state).includes(PLANTED) && !JSON.stringify(state).includes(PLANTED_NUMBER));
  for (const item of Object.values(state.items)) assert.deepEqual(Object.keys(item).sort(), ["etag", "rev"]);
});
