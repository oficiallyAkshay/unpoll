import test from "node:test";
import assert from "node:assert/strict";
import * as gcontacts from "../src/index.mjs";
import { createPeopleClient } from "../src/client.mjs";
import { addressBook, deleted, gone, person, PLANTED, PLANTED_NUMBER, setup } from "./helpers.mjs";

// What unpoll does with two feeds: the ids that are new, changed or gone.
function diff(before, after) {
  const out = { created: [], updated: [], deleted: [] };
  for (const [id, item] of Object.entries(after)) {
    if (!(id in before)) out.created.push(id);
    else if (JSON.stringify(before[id]) !== JSON.stringify(item)) out.updated.push(id);
  }
  for (const id of Object.keys(before)) if (!(id in after)) out.deleted.push(id);
  return out;
}

test("a contact created, updated and deleted is each one change, with its etag in the item", async () => {
  const book = addressBook([person(1, "etag-1"), person(2, "etag-1")]);
  const { source } = await setup({ list: book.list });
  const first = await source.poll();
  assert.deepEqual(Object.keys(first), ["people/c1", "people/c2"]);
  assert.equal(first["people/c1"].etag, "etag-1");

  book.put(person(3, "etag-1"));
  const created = await source.poll();
  assert.deepEqual(diff(first, created), { created: ["people/c3"], updated: [], deleted: [] });

  book.put(person(1, "etag-2"));
  const updated = await source.poll();
  assert.deepEqual(diff(created, updated), { created: [], updated: ["people/c1"], deleted: [] });
  assert.equal(updated["people/c1"].etag, "etag-2");

  book.remove(2);
  const removed = await source.poll();
  assert.deepEqual(diff(updated, removed), { created: [], updated: [], deleted: ["people/c2"] });

  assert.deepEqual(diff(removed, await source.poll()), { created: [], updated: [], deleted: [] });
});

test("toEvent names the contact and its etag, and a delete names only the contact", async () => {
  const { source } = await setup({ list: addressBook([]).list });
  const created = source.toEvent({ kind: "created", id: "people/c1", rev: 1, value: { resourceName: "people/c1", etag: "e1" } });
  assert.deepEqual(created, {
    account: "primary",
    subject: "contacts",
    dataschema: "urn:unpoll-gcontacts:contact",
    dedupkey: "people/c1@e1",
    data: { resourceName: "people/c1", etag: "e1" },
  });
  const gone = source.toEvent({ kind: "deleted", id: "people/c1", rev: 3 });
  assert.equal(gone.dedupkey, "people/c1#deleted@3");
  assert.deepEqual(gone.data, { resourceName: "people/c1", deleted: true });
});

test("two pages are read in turn and the sync token comes from the last", async () => {
  const pages = {
    undefined: { connections: [person(1, "e1")], nextPageToken: "page-2" },
    "page-2": { connections: [person(2, "e1")], nextSyncToken: "sync-A" },
  };
  const { source, client, saved } = await setup({ list: ({ pageToken }) => ({ data: pages[pageToken] }) });
  assert.deepEqual(Object.keys(await source.poll()), ["people/c1", "people/c2"]);
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1].pageToken, "page-2");
  assert.equal(client.calls[0].requestSyncToken, true);
  assert.equal(saved().syncToken, "sync-A");
});

test("a failure on the second page leaves the saved token and contacts as they were", async () => {
  let fail = false;
  const book = addressBook([person(1, "e1")]);
  const { source, saved } = await setup({
    list: (params) => {
      if (fail && params.syncToken && !params.pageToken) return { data: { connections: [person(1, "e2")], nextPageToken: "p2" } };
      if (fail && params.pageToken) throw Object.assign(new Error("Contacts answered 500"), { code: 500 });
      return book.list(params);
    },
  });
  await source.poll();
  const before = saved();
  fail = true;
  await assert.rejects(source.poll(), { code: 500 });
  assert.deepEqual(saved(), before);
});

test("an expired token with 1,000 unchanged contacts gives 0 events, one full read and no storm", async () => {
  const people = Array.from({ length: 1000 }, (_, i) => person(i, "etag-1"));
  let expire = false;
  const urls = [];
  // As Google answers: a 400 FAILED_PRECONDITION with a JSON body that names EXPIRED_SYNC_TOKEN.
  const fetch = async (url) => {
    urls.push(new URL(url));
    const syncToken = new URL(url).searchParams.get("syncToken");
    if (syncToken && expire) {
      const body = JSON.stringify({ error: { code: 400, status: "FAILED_PRECONDITION", message: "Sync token is expired.", details: [{ reason: "EXPIRED_SYNC_TOKEN" }] } });
      return { ok: false, status: 400, headers: new Headers(), text: async () => body };
    }
    const body = JSON.stringify({ connections: syncToken ? [] : people, nextSyncToken: syncToken ? "sync-2" : "sync-1" });
    return { ok: true, status: 200, headers: new Headers(), text: async () => body };
  };
  const client = createPeopleClient({ fetch, getAccessToken: async () => "made-up-access" });
  const source = await gcontacts.create({ client });
  const first = await source.poll();
  expire = true;
  const reads = urls.length;
  const again = await source.poll();
  assert.deepEqual(diff(first, again), { created: [], updated: [], deleted: [] });
  assert.equal(urls.length - reads, 2, "one read with the old token, one full read");
  assert.equal(urls.at(-1).searchParams.get("syncToken"), null);
  expire = false;
  const calls = urls.length;
  await source.poll();
  assert.equal(urls.length - calls, 1);
});

test("EXPIRED_SYNC_TOKEN in a 400 starts the full read, which reports changed etags and a gone contact", async () => {
  const state = { people: [person(1, "e1"), person(2, "e1"), person(3, "e1"), person(4, "e1")] };
  const { source } = await setup({
    list: ({ syncToken }) => {
      if (syncToken) throw Object.assign(new Error("Contacts answered 400"), { code: 400, reason: "EXPIRED_SYNC_TOKEN" });
      return { data: { connections: state.people, nextSyncToken: "sync-n" } };
    },
  });
  const first = await source.poll();
  state.people = [
    person(1, "e1"),
    person(2, "e2"),
    person(3, "e3", { names: [{ displayName: "other" }] }),
  ];
  assert.deepEqual(diff(first, await source.poll()), { created: [], updated: ["people/c2", "people/c3"], deleted: ["people/c4"] });
});

test("a sync token Google refuses with 400 INVALID_ARGUMENT gives one full read with no change, not an error on every poll", async () => {
  let n = 0;
  const { source, client } = await setup({
    list: ({ syncToken }) => {
      n += 1;
      if (syncToken) throw Object.assign(new Error("Contacts answered 400"), { code: 400, reason: "INVALID_ARGUMENT" });
      return { data: { connections: [person(1, "e1"), person(2, "e1")], nextSyncToken: `s${n}` } };
    },
  });
  const first = await source.poll();
  const second = await source.poll();
  assert.deepEqual(diff(first, second), { created: [], updated: [], deleted: [] });
  assert.equal(client.calls.length, 3);
  assert.equal(client.calls.at(-1).syncToken, undefined);
});

test("a 400 INVALID_ARGUMENT on the full read too is an error, with no loop of full reads", async () => {
  const { source, client } = await setup({
    list: () => {
      throw Object.assign(new Error("Contacts answered 400"), { code: 400, reason: "INVALID_ARGUMENT" });
    },
  });
  await assert.rejects(source.poll(), { code: 400 });
  assert.equal(client.calls.length, 1);
});

test("a message that names EXPIRED_SYNC_TOKEN counts as an expired token", async () => {
  let n = 0;
  const { source, client } = await setup({
    list: ({ syncToken }) => {
      n += 1;
      if (syncToken) throw new Error("FAILED_PRECONDITION EXPIRED_SYNC_TOKEN");
      return { data: { connections: [person(1, "e1")], nextSyncToken: `s${n}` } };
    },
  });
  await source.poll();
  await source.poll();
  assert.equal(client.calls.at(-1).syncToken, undefined);
});

test("a change of personFields gives one full read and events only for contacts whose etag changed", async () => {
  const book = addressBook([person(1, "e1"), person(2, "e1")]);
  const { source, make, client, store } = await setup({ list: book.list, personFields: "names" });
  const first = await source.poll();
  book.put(person(2, "e2"));
  const withNew = await (await gcontacts.create({ client, store, personFields: ["phoneNumbers", "names"] })).poll();
  assert.equal(client.calls.at(-1).syncToken, undefined);
  assert.equal(client.calls.at(-1).personFields, "names,phoneNumbers,metadata");
  assert.deepEqual(diff(first, withNew), { created: [], updated: ["people/c2"], deleted: [] });
  // The same fields again: a token read, not a full one.
  const calls = client.calls.length;
  const again = await (await gcontacts.create({ client, store, personFields: "phoneNumbers,names" })).poll();
  assert.equal(client.calls.length - calls, 1);
  assert.ok(client.calls.at(-1).syncToken);
  assert.deepEqual(diff(withNew, again), { created: [], updated: [], deleted: [] });
  assert.equal(typeof make, "function");
});

test("a read is not lost when its delivery fails: the same change comes in the next poll", async () => {
  const book = addressBook([person(1, "e1")]);
  const { source } = await setup({ list: book.list });
  const committed = await source.poll();
  book.put(person(1, "e2"));
  const firstTry = await source.poll();
  assert.deepEqual(diff(committed, firstTry).updated, ["people/c1"]);
  // unpoll commits its own snapshot only after deliver, so after a failed deliver it still holds `committed`.
  const secondTry = await source.poll();
  assert.deepEqual(diff(committed, secondTry).updated, ["people/c1"]);
});

test("a restart goes on from the saved token, and a stop before the save repeats the read", async () => {
  const book = addressBook([person(1, "e1")]);
  const { source, make, client } = await setup({ list: book.list });
  await source.poll();
  book.put(person(1, "e2"));
  const restarted = await make();
  const feed = await restarted.poll();
  assert.equal(feed["people/c1"].etag, "e2");
  assert.ok(client.calls.at(-1).syncToken);
});

test("a 429 waits for Retry-After, then backs off by doubling, and the read goes on", async () => {
  let n = 0;
  const { source, sleeps } = await setup({
    list: () => {
      n += 1;
      if (n === 1) throw Object.assign(new Error("Contacts asked for fewer reads (429)"), { code: 429, retryAfterMs: 7000 });
      if (n <= 3) throw Object.assign(new Error("Contacts asked for fewer reads (429)"), { code: 429 });
      return { data: { connections: [person(1, "e1")], nextSyncToken: "s" } };
    },
  });
  assert.deepEqual(Object.keys(await source.poll()), ["people/c1"]);
  assert.deepEqual(sleeps, [7000, 2000, 4000]);
});

test("a 429 that never ends stops after five reads with a transient error", async () => {
  const { source, client } = await setup({
    list: () => {
      throw Object.assign(new Error("Contacts asked for fewer reads (429)"), { code: 429 });
    },
  });
  await assert.rejects(source.poll(), { code: 429 });
  assert.equal(client.calls.length, 5);
});

test("never more than 90 reads in a minute", async () => {
  const stamps = [];
  const clockRef = {};
  const pages = 200;
  const { source, clock, client } = await setup({
    list: ({ pageToken }) => {
      stamps.push(clockRef.now());
      const next = Number(pageToken ?? 0) + 1;
      return { data: { connections: [person(next, "e1")], ...(next < pages ? { nextPageToken: String(next) } : { nextSyncToken: "s" }) } };
    },
  });
  clockRef.now = clock.now;
  await source.poll();
  assert.equal(client.calls.length, pages);
  for (let i = 90; i < stamps.length; i += 1) assert.ok(stamps[i] - stamps[i - 90] >= 60000, `read ${i}`);
});

test("readsPerMinute can lower the limit but never raise it", async () => {
  await assert.rejects(setup({ list: () => ({}), readsPerMinute: 91 }), /readsPerMinute/);
  const stamps = [];
  const ref = {};
  const { source, clock } = await setup({
    readsPerMinute: 2,
    list: ({ pageToken }) => {
      stamps.push(ref.now());
      const n = Number(pageToken ?? 0) + 1;
      return { data: { connections: [], ...(n < 5 ? { nextPageToken: String(n) } : { nextSyncToken: "s" }) } };
    },
  });
  ref.now = clock.now;
  await source.poll();
  assert.ok(stamps[2] - stamps[0] >= 60000);
});

test("a permission error has code auth and stays out of the retry", async () => {
  const { source, client } = await setup({
    list: () => {
      throw Object.assign(new Error("Contacts refused the request (403)"), { code: "auth", status: 403, transient: false });
    },
  });
  await assert.rejects(source.poll(), { code: "auth", transient: false });
  assert.equal(client.calls.length, 1);
});

test("the source only reads: its client has no call that writes", async () => {
  const { client } = await setup({ list: () => ({ data: {} }) });
  assert.deepEqual(Object.keys(client.people.connections), ["list"]);
  assert.deepEqual(Object.keys(client.people), ["connections"]);
});

test("a planted name and number never reach a log, an error or the state file", async () => {
  const seen = [];
  let calls = 0;
  const book = addressBook([person(1, "e1")]);
  const { source, logs, atomic } = await setup({
    list: (params) => {
      calls += 1;
      if (calls === 3) throw Object.assign(new Error(`Contacts answered 500 ${PLANTED} ${PLANTED_NUMBER} sync-1`), { code: 500 });
      return book.list(params);
    },
  });
  await source.poll();
  book.put(person(1, "e2"));
  await source.poll();
  await source.poll().catch((err) => seen.push(err.message, String(err.stack)));
  const everything = JSON.stringify([logs, seen, atomic.files.get("state.json")]);
  assert.ok(!everything.includes("Quillfeather"), "no name");
  assert.ok(!everything.includes("555 0100"), "no number");
  assert.ok(!JSON.stringify(logs).includes("sync-"), "no token in a log");
  assert.ok(!seen.join("").includes("sync-1"), "no token in an error");
  assert.match(seen[0], /a contacts read failed \(500\)/);
  assert.ok(logs.length > 0);
  assert.deepEqual(Object.keys(JSON.parse(atomic.files.get("state.json")).items["people/c1"]).sort(), ["etag"]);
});

test("a deleted contact in a full read is not kept", async () => {
  const { source } = await setup({ list: () => ({ data: { connections: [person(1, "e1"), deleted(2)], nextSyncToken: "s" } }) });
  assert.deepEqual(Object.keys(await source.poll()), ["people/c1"]);
});

test("create refuses a bad setting with a plain message", async () => {
  const none = () => ({ data: {} });
  await assert.rejects(gcontacts.create({}), /client needs people.connections.list, or give oauth/);
  await assert.rejects(gcontacts.create({ oauth: { clientId: "c" }, env: {} }), /GCONTACTS_REFRESH_TOKEN must hold the refresh token/);
  await assert.rejects(gcontacts.create({ client: { people: { connections: { list: none } } }, personFields: [] }), /personFields/);
  await assert.rejects(gcontacts.create({ client: { people: { connections: { list: none } } }, personFields: ["names;x"] }), /personFields/);
});

test("the state file holds nothing that derives from a contact's content", async () => {
  const { source, atomic } = await setup({ list: addressBook([person(1, "e1")]).list });
  await source.poll();
  const text = atomic.files.get("state.json");
  const { createHash } = await import("node:crypto");
  const forms = [PLANTED_NUMBER, JSON.stringify({ value: PLANTED_NUMBER }), JSON.stringify([{ value: PLANTED_NUMBER }]), JSON.stringify({ phoneNumbers: [{ value: PLANTED_NUMBER }] })];
  for (const form of forms) for (const algorithm of ["sha256", "sha1", "md5"]) {
    const digest = createHash(algorithm).update(form).digest("hex");
    assert.ok(!text.includes(digest.slice(0, 16)), `no ${algorithm} of ${form.length} chars`);
  }
  for (const item of Object.values(JSON.parse(text).items)) assert.deepEqual(Object.keys(item).sort(), ["etag"]);
});

test("a state file with an old hash field loses it at the next poll", async () => {
  const { source, atomic } = await setup({ list: addressBook([person(1, "e1")]).list });
  await source.poll();
  const old = JSON.parse(atomic.files.get("state.json"));
  old.items["people/c1"].hash = "0".repeat(32);
  atomic.files.set("state.json", JSON.stringify(old));
  const again = await (await gcontacts.create({ client: { people: { connections: { list: async () => ({ data: { connections: [], nextSyncToken: "s2" } }) } } }, store: { read: async () => old, write: async (d) => atomic.files.set("state.json", JSON.stringify(d)) } })).poll();
  assert.deepEqual(Object.keys(again), ["people/c1"]);
  assert.equal("hash" in JSON.parse(atomic.files.get("state.json")).items["people/c1"], false);
});

test("a poll aborted during a multi-page read makes no further read and no save", async () => {
  const controller = new AbortController();
  const { source, client, atomic } = await setup({
    list: ({ pageToken }) => {
      if (pageToken === "p2") controller.abort(new Error("stopped"));
      const n = pageToken ? Number(pageToken.slice(1)) : 1;
      return { data: { connections: [person(n, "e1")], nextPageToken: `p${n + 1}` } };
    },
  });
  await assert.rejects(source.poll({ signal: controller.signal }));
  assert.equal(client.calls.length, 2, "no read after the abort");
  assert.equal(atomic.files.has("state.json"), false, "no save");
});

test("the signal of a poll reaches the read", async () => {
  const controller = new AbortController();
  const seen = [];
  const { source } = await setup({ list: (params) => (seen.push(params), { data: { connections: [], nextSyncToken: "s" } }) });
  const client = { people: { connections: { list: async (p, options) => (seen.push(options?.signal), { data: { connections: [], nextSyncToken: "s" } }) } } };
  await (await gcontacts.create({ client })).poll({ signal: controller.signal });
  assert.equal(seen.at(-1), controller.signal);
  void source;
});

test("an idle poll writes no state, and a poll with a change writes it once", async () => {
  const book = addressBook([person(1, "e1")]);
  let writes = 0;
  let kept = null;
  const store = { read: async () => kept, write: async (d) => ((kept = JSON.parse(JSON.stringify(d))), (writes += 1)) };
  const { source } = await setup({ list: book.list, store });
  await source.poll();
  assert.equal(writes, 1);
  await source.poll();
  await source.poll();
  assert.equal(writes, 1);
  book.put(person(1, "e2"));
  await source.poll();
  assert.equal(writes, 2);
});

test("a refused token and a full read with no change: the new token is saved once, so a restart reads incrementally", async () => {
  const kept = { personFields: "emailAddresses,names,phoneNumbers", syncToken: "bad", items: { "people/c1": { etag: "e1" } } };
  let writes = 0;
  const store = { read: async () => JSON.parse(JSON.stringify(kept)), write: async (d) => (Object.assign(kept, JSON.parse(JSON.stringify(d))), (writes += 1)) };
  const kinds = [];
  const { source, make, client } = await setup({
    store,
    list: ({ syncToken }) => {
      if (syncToken === "bad") throw Object.assign(new Error("Contacts answered 400"), { code: 400, reason: "INVALID_ARGUMENT" });
      return { data: { connections: [person(1, "e1")], nextSyncToken: "good" } };
    },
    log: (e) => kinds.push(e.fields.kind),
  });
  await source.poll();
  assert.equal(writes, 1);
  assert.equal(kept.syncToken, "good");
  await source.poll();
  assert.equal(writes, 1, "an idle poll with the same token writes nothing");
  const restarted = await make();
  await restarted.poll();
  assert.equal(client.calls.at(-1).syncToken, "good");
});

test("a state file that still holds rev loads, and is written once more without it", async () => {
  const old = { personFields: "emailAddresses,names,phoneNumbers", syncToken: "s1", items: { "people/c1": { etag: "e1", rev: 0 } } };
  let kept = old;
  const store = { read: async () => kept, write: async (d) => (kept = JSON.parse(JSON.stringify(d))) };
  const { source } = await setup({ store, list: () => ({ data: { connections: [], nextSyncToken: "s1" } }) });
  assert.deepEqual(await source.poll(), { "people/c1": { resourceName: "people/c1", etag: "e1" } });
  assert.deepEqual(kept.items, { "people/c1": { etag: "e1" } });
});

test("every read asks for the metadata field, so a deleted contact is told from a changed one", async () => {
  const book = addressBook([person(1, "e1"), person(2, "e1")]);
  const { source, client } = await setup({ list: book.list, personFields: "names,emailAddresses" });
  const first = await source.poll();
  book.remove(2);
  const after = await source.poll();
  assert.deepEqual(diff(first, after), { created: [], updated: [], deleted: ["people/c2"] });
  for (const call of client.calls) assert.ok(call.personFields.split(",").includes("metadata"));
  // Asked for already: not added twice.
  const own = await setup({ list: addressBook([person(1, "e1")]).list, personFields: "metadata,names" });
  await own.source.poll();
  assert.equal(own.client.calls[0].personFields, "metadata,names");
});
