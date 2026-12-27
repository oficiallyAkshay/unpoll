import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, sourceUri, validateEvent } from "unpoll/contract";
import { createFakeAtomicWrite, makeEvent } from "unpoll/testing";
import * as gcal from "../src/index.mjs";
import { runDoctor } from "../../../src/cli/doctor.mjs";
import { composeConfig } from "../../../src/config/index.mjs";
import { newChannelToken } from "../src/channel.mjs";
import { constantTimeEquals } from "../src/push.mjs";
import { hashToken, isSyncTokenGone } from "../src/sync.mjs";
import { ADDRESS, CAL, DAY, START, ev, fakeCalendar, defaultWatch, gone, pushHeaders, quietList, setup } from "./helpers.mjs";

const sha16 = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

test("the module declares the contract version and needs a client", async () => {
  assert.equal(gcal.apiVersion, SCHEMA_VERSION);
  await assert.rejects(() => gcal.create({}), /events\.list/);
  await assert.rejects(() => gcal.create({ client: fakeCalendar({ list: () => ({}) }), calendars: [] }), /calendar ids/);
});

// The parent's kit is not exported by unpoll/testing, so these checks follow
// its steps with unpoll/contract (validateEvent) and unpoll/testing (makeEvent).
test("the source keeps the unpoll contract, for polling and for pushes", async () => {
  let version = 1;
  let served = 1;
  const list = ({ syncToken }) => {
    const items = !syncToken || served !== version ? [ev("e1", `etag-${version}`)] : [];
    served = version;
    return { data: { items, nextSyncToken: `sync-${version}` } };
  };
  const client = fakeCalendar({ list, watch: defaultWatch(Date.now) });
  const module = gcal;
  assert.equal(module.apiVersion, SCHEMA_VERSION);
  const source = await module.create({ client, address: ADDRESS, randomUUID: () => "chan-1", randomToken: () => "tok-1" });
  assert.ok(typeof source.name === "string" && source.name !== "");

  const complete = (input) => makeEvent({ ...input, source: sourceUri(source.name, "kit", input.account), instance: "kit" });
  const assertValid = (event) => {
    const verdict = validateEvent(event);
    assert.ok(verdict.ok, verdict.ok ? "" : verdict.issues.map((i) => `${i.path} ${i.message}`).join("; "));
  };

  const first = await source.poll();
  assert.deepEqual(first, JSON.parse(JSON.stringify(first)), "the feed is plain JSON");
  const same = await source.poll();
  assert.deepEqual(same, first, "a poll with nothing new gives the same feed");

  version += 1;
  const second = await source.poll();
  const changed = Object.keys(second).filter((id) => JSON.stringify(second[id]) !== JSON.stringify(first[id]));
  assert.deepEqual(changed, ["primary/e1"]);
  for (const id of changed) {
    const { sender, ...input } = source.toEvent({ kind: "updated", id, value: second[id] });
    assert.equal(typeof sender, "string", "the sender address feeds unpoll's cap and is not an event member");
    assertValid(complete({ type: "updated", ...input }));
  }
  const gone1 = source.toEvent({ kind: "deleted", id: changed[0] });
  assertValid(complete({ type: "deleted", ...gone1 }));

  const headers = pushHeaders({ id: "chan-1", token: "tok-1" });
  const push = source.parse("", headers);
  assert.throws(() => source.parse("\u0000not a push", headers));
  const inputs = source.toInputs(push);
  assert.ok(inputs.length > 0);
  const keys = inputs.map((input) => {
    assertValid(complete(input));
    return input.dedupkey;
  });
  assert.deepEqual(source.toInputs(source.parse("", headers)).map((i) => i.dedupkey), keys, "the same push repeats its keys");
});

test("a 410 gives a full listing, and an event that is gone is reported as cancelled", async () => {
  const seen = [];
  const list = (params) => {
    seen.push(params);
    if (params.syncToken) throw gone();
    return { data: { items: seen.length === 1 ? [ev("e1", "a"), ev("e2", "b")] : [ev("e1", "a")], nextSyncToken: `sync-${seen.length}` } };
  };
  const { source } = await setup({ list, address: null });
  assert.deepEqual(Object.keys(await source.poll()), [`${CAL}/e1`, `${CAL}/e2`]);
  const feed = await source.poll();
  assert.deepEqual(Object.keys(feed), [`${CAL}/e1`]);
  assert.deepEqual(
    seen.map((p) => p.syncToken),
    [undefined, "sync-1", undefined],
  );
  assert.equal(source.toEvent({ kind: "deleted", id: `${CAL}/e2` }).dedupkey, `${CAL}/e2#cancelled@${sha16("sync-1")}`);
  assert.ok(isSyncTokenGone({ response: { status: 410 } }));
  assert.ok(!isSyncTokenGone({ code: 500 }));
});

test("the full listing also runs after 24 hours, not before", async () => {
  const seen = [];
  const list = (params) => {
    seen.push(params);
    return { data: { items: seen.length < 3 ? [ev("e1", "a"), ev("e2", "b")] : [ev("e1", "a")], nextSyncToken: `sync-${seen.length}` } };
  };
  const { source, clock } = await setup({ list, address: null });
  await source.poll();
  await clock.advance(DAY - 1000);
  await source.poll();
  assert.deepEqual(seen.map((p) => p.syncToken), [undefined, "sync-1"]);
  await clock.advance(2000);
  const feed = await source.poll();
  assert.deepEqual(seen.map((p) => p.syncToken), [undefined, "sync-1", undefined]);
  assert.deepEqual(Object.keys(feed), [`${CAL}/e1`]);
  assert.equal(source.toEvent({ kind: "deleted", id: `${CAL}/e2` }).dedupkey, `${CAL}/e2#cancelled@${sha16("sync-2")}`);
});

test("re-arm creates the new channel first, then stops the old one", async () => {
  const order = [];
  const watch = (params) => {
    order.push(`watch:${params.requestBody.id}`);
    return defaultWatch()(params);
  };
  const stop = (params) => {
    order.push(`stop:${params.requestBody.id}`);
    return {};
  };
  const { source, clock, channel } = await setup({ list: quietList(), watch, stop });
  await source.poll();
  const first = channel();
  await clock.advance(DAY);
  await source.poll();
  assert.deepEqual(order, [`watch:${first.id}`], "a channel with six days left stays");
  await clock.advance(5.5 * DAY);
  await source.poll();
  const second = channel();
  assert.notEqual(second.id, first.id);
  assert.deepEqual(order, [`watch:${first.id}`, `watch:${second.id}`, `stop:${first.id}`]);
  assert.throws(() => source.parse("", pushHeaders(first)), /accepted channel/);
  assert.ok(source.parse("", pushHeaders(second)));
});

test("the old channel stays accepted until it is stopped", async () => {
  let failStop = true;
  const stop = () => {
    if (failStop) throw Object.assign(new Error("unavailable"), { code: 503 });
    return {};
  };
  const { source, clock, channel, saved, logs } = await setup({ list: quietList(), stop });
  await source.poll();
  const first = channel();
  await clock.advance(6.5 * DAY);
  await source.poll();
  assert.ok(source.parse("", pushHeaders(first)), "the old channel is still accepted");
  assert.deepEqual(saved().calendars[CAL].retired.map((c) => c.id), [first.id]);
  assert.ok(logs.some((l) => l.message === "a retired channel could not be stopped"));
  failStop = false;
  await source.poll();
  assert.deepEqual(saved().calendars[CAL].retired, []);
  assert.throws(() => source.parse("", pushHeaders(first)), /accepted channel/);
});

test("the pending channel is saved before events.watch and accepted while it runs", async () => {
  let during = null;
  let accepted = null;
  const state = {};
  const watch = (params) => {
    during = state.saved().calendars[CAL].pending;
    accepted = state.source.parse("", pushHeaders(during, "sync"));
    return defaultWatch()(params);
  };
  const made = await setup({ list: quietList(), watch });
  Object.assign(state, made);
  const calls = made.client.calls;
  await made.source.poll();
  const watchBody = calls.find(([name]) => name === "watch")[1].requestBody;
  assert.deepEqual(during, { id: watchBody.id, token: watchBody.token, address: ADDRESS });
  assert.equal(accepted.resourceState, "sync");
  const after = made.saved().calendars[CAL];
  assert.equal(after.pending, null);
  assert.equal(after.channel.id, watchBody.id);
});

test("a failed events.watch clears the pending channel and polling goes on", async () => {
  const watch = ({ requestBody }) => {
    throw new Error(`rejected ${requestBody.token}`);
  };
  const { source, saved, logs } = await setup({ list: quietList(), watch });
  const feed = await source.poll();
  assert.deepEqual(Object.keys(feed), [`${CAL}/e1`]);
  assert.equal(saved().calendars[CAL].pending, null);
  assert.equal(saved().calendars[CAL].channel, null);
  assert.ok(logs.some((l) => l.message === "the watch channel could not be armed"));
  assert.ok(!JSON.stringify(logs).includes("token-0"), "the token is redacted from the log");
});

test("the channel id and token are compared in constant time and both must match", async () => {
  assert.equal(constantTimeEquals("abc", "abc"), true);
  assert.equal(constantTimeEquals("abc", "abd"), false);
  assert.equal(constantTimeEquals("abc", "abcd"), false);
  assert.equal(constantTimeEquals("abc", null), false);
  assert.equal(constantTimeEquals(undefined, "abc"), false);

  const { source, channel } = await setup({ list: quietList() });
  await source.poll();
  const right = channel();
  const push = source.parse("", pushHeaders(right));
  assert.deepEqual([push.calendarId, push.channelId, push.resourceState], [CAL, right.id, "exists"]);

  const refused = [
    ["same length, other token", { ...pushHeaders(right), "x-goog-channel-token": "token-9" }],
    ["shorter token", { ...pushHeaders(right), "x-goog-channel-token": "token" }],
    ["other channel id", { ...pushHeaders(right), "x-goog-channel-id": "other" }],
    ["no token", { ...pushHeaders(right), "x-goog-channel-token": undefined }],
    ["no state", { ...pushHeaders(right), "x-goog-resource-state": undefined }],
    ["no headers", {}],
  ];
  for (const [name, headers] of refused) assert.throws(() => source.parse("", headers), /accepted channel/, name);
  assert.throws(() => source.parse('{"a":1}', pushHeaders(right)), /no body/);
});

test("a push holds no content: it starts events.list with the stored sync token", async () => {
  const { source, client, channel } = await setup({ list: quietList() });
  await source.poll();
  const right = channel();
  const push = source.parse("", pushHeaders(right, "exists", "5"));
  await source.poll();
  const lists = client.calls.filter(([name]) => name === "list").map(([, params]) => params.syncToken);
  assert.deepEqual(lists, [undefined, "sync-1", "sync-1"]);

  const inputs = source.toInputs(push);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].dedupkey, `${CAL}/push@${right.id}:5`);

  const before = client.calls.length;
  const hello = source.parse("", pushHeaders(right, "sync"));
  assert.deepEqual(source.toInputs(hello), []);
  await source.poll();
  assert.equal(client.calls.length - before, 1, "the first sync notice starts no refresh");
});

test("the cursor keeps the page token, and a failed page resumes where it stopped", async () => {
  const seen = [];
  const list = (params) => {
    seen.push(params);
    if (seen.length === 1) return { data: { items: [ev("e1", "a")], nextSyncToken: "sync-1" } };
    if (seen.length === 2) return { data: { items: [ev("e1", "b")], nextPageToken: "page-2" } };
    if (seen.length === 3) throw new Error("network");
    return { data: { items: [ev("e3", "c")], nextSyncToken: "sync-2" } };
  };
  const { source, saved } = await setup({ list, address: null });
  await source.poll();
  await assert.rejects(() => source.poll(), /network/);
  assert.deepEqual(saved().calendars[CAL].cursor, { syncToken: "sync-1", pageToken: "page-2" });
  const feed = await source.poll();
  assert.equal(seen[3].syncToken, "sync-1");
  assert.equal(seen[3].pageToken, "page-2");
  assert.deepEqual(saved().calendars[CAL].cursor, { syncToken: "sync-2" });
  assert.deepEqual(Object.keys(feed).sort(), [`${CAL}/e1`, `${CAL}/e3`]);
});

test("the dedup keys: etag for a live event, hash of the input sync token for a cancelled one", async () => {
  let step = 0;
  const list = () => {
    step += 1;
    if (step === 1) return { data: { items: [ev("e1", "etag-1")], nextSyncToken: "sync-1" } };
    return { data: { items: [{ id: "e1", status: "cancelled" }, { id: "ghost", status: "cancelled" }], nextSyncToken: "sync-2" } };
  };
  const { source, saved, store } = await setup({ list, address: null });
  const first = await source.poll();
  const live = source.toEvent({ kind: "created", id: `${CAL}/e1`, value: first[`${CAL}/e1`] });
  assert.equal(live.dedupkey, `${CAL}/e1@etag-1`);
  assert.equal(live.dataschema, "urn:unpoll-gcal:event");

  assert.deepEqual(await source.poll(), {});
  const cancelled = source.toEvent({ kind: "deleted", id: `${CAL}/e1` });
  assert.equal(cancelled.dedupkey, `${CAL}/e1#cancelled@${hashToken("sync-1")}`);
  assert.equal(cancelled.dedupkey, `${CAL}/e1#cancelled@${sha16("sync-1")}`);
  assert.deepEqual(Object.keys(saved().cancelled), [`${CAL}/e1`], "an event never seen leaves no mark");

  const again = await gcal.create({ client: fakeCalendar({ list }), calendars: [CAL], store });
  assert.equal(again.toEvent({ kind: "deleted", id: `${CAL}/e1` }).dedupkey, cancelled.dedupkey, "the mark survives a restart");
});

test("a failed sync re-arms the channel only on 404 or 410", async () => {
  let failure = null;
  const quiet = quietList();
  const list = (params) => {
    if (failure) throw failure;
    return quiet(params);
  };
  const { source, client, channel } = await setup({ list });
  await source.poll();
  const watches = () => client.calls.filter(([name]) => name === "watch").length;
  const first = channel();
  for (const [err, label] of [
    [Object.assign(new Error("rate limited"), { code: 429 }), "429"],
    [Object.assign(new Error("server error"), { response: { status: 503 } }), "503"],
    [Object.assign(new Error("bad gateway"), { status: "502" }), "502"],
    [new Error("network"), "no code"],
  ]) {
    failure = err;
    await assert.rejects(() => source.poll());
    assert.equal(channel().id, first.id, `${label} leaves the channel in place`);
  }
  assert.equal(watches(), 1);
  assert.equal(client.calls.filter(([name]) => name === "stop").length, 0);

  failure = Object.assign(new Error("not found"), { code: 404 });
  await assert.rejects(() => source.poll(), /not found/);
  const second = channel();
  assert.notEqual(second.id, first.id, "404 re-arms");

  failure = Object.assign(new Error("gone"), { response: { status: 410 } });
  await assert.rejects(() => source.poll(), /gone/);
  assert.notEqual(channel().id, second.id, "410 re-arms");

  failure = null;
  await source.poll();
  assert.equal(watches(), 3, "a healthy channel is left alone");
});

test("the next poll stops the channels of a calendar removed from the settings", async () => {
  const OTHER = "cal-2";
  let failStop = true;
  const stopped = [];
  const stop = ({ requestBody }) => {
    if (failStop) throw Object.assign(new Error("unavailable"), { code: 503 });
    stopped.push(requestBody);
    return {};
  };
  const { source, clock, store, saved } = await setup({ list: quietList(), stop, calendars: [CAL, OTHER] });
  await source.poll();
  const removed = saved().calendars[OTHER].channel;
  await clock.advance(6.5 * DAY);
  await source.poll();
  const retired = saved().calendars[OTHER].retired;
  assert.deepEqual(retired.map((c) => c.id), [removed.id], "a stop that failed left a retired channel");

  const client = fakeCalendar({ list: quietList(), stop });
  const logs = [];
  const again = await gcal.create({ client, calendars: [CAL], address: ADDRESS, store, now: clock.now, log: (l) => logs.push(l) });
  const current = saved().calendars[OTHER].channel;
  assert.equal(client.calls.length, 0, "create calls nothing");

  await again.poll();
  assert.equal(saved().calendars[OTHER], undefined);
  assert.deepEqual(saved().retired.map((c) => c.id).sort(), [current.id, removed.id].sort(), "a failed stop is kept");
  assert.ok(logs.some((l) => l.message === "a retired channel could not be stopped"));
  assert.throws(() => again.parse("", pushHeaders(current)), /accepted channel/);

  failStop = false;
  await again.poll();
  assert.deepEqual(stopped.find((b) => b.id === current.id), { id: current.id, resourceId: current.resourceId });
  assert.deepEqual(stopped.find((b) => b.id === removed.id), { id: removed.id, resourceId: removed.resourceId });
  assert.deepEqual(saved().retired, []);
  const stopsOf = (id) => client.calls.filter(([name, p]) => name === "stop" && p.requestBody.id === id).length;
  await again.poll();
  assert.equal(stopsOf(current.id), 2, "one failed stop, one stop, then none");
});

test("without an address the source only polls, and has no parse() or toInputs()", async () => {
  const { source, client } = await setup({ list: quietList(), address: null });
  assert.deepEqual(Object.keys(await source.poll()), [`${CAL}/e1`]);
  assert.equal(client.calls.filter(([name]) => name !== "list").length, 0);
  assert.equal(source.parse, undefined);
  assert.equal(source.toInputs, undefined);
});

test("unpoll doctor passes a poll-only Calendar source with no push token", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "calendar-doctor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = composeConfig({ file: { stateDir: join(dir, "state"), sources: [{ name: "gcal", instance: "main", module: "unused" }] } });
  const load = async () => (await setup({ list: quietList(), address: null })).source;
  const report = await runDoctor({ config, command: [process.execPath], load });
  assert.deepEqual(report.checks.filter((c) => !c.ok).map((c) => [c.name, c.detail]), []);
  assert.equal(report.checks.find((c) => c.name === "source gcal").detail, "polls");
  assert.equal(report.checks.some((c) => c.name === "push token"), false);
});

test("with an address the source still takes a push of its channel", async () => {
  const { source, channel } = await setup({ list: quietList() });
  await source.poll();
  const push = source.parse("", pushHeaders(channel()));
  assert.equal(push.calendarId, CAL);
  assert.equal(source.toInputs(push).length, 1);
});

test("the token comes from the system random source, and a leaked token is redacted", async () => {
  const a = newChannelToken();
  assert.match(a, /^[0-9a-f]{48}$/);
  assert.notEqual(a, newChannelToken());

  const quiet = quietList();
  let broken = false;
  const list = (params) => {
    if (broken) throw new Error("request failed for token-0");
    return quiet(params);
  };
  const { source, logs, channel } = await setup({ list });
  await source.poll();
  broken = true;
  await assert.rejects(
    () => source.poll(),
    (err) => !err.message.includes("token-0") && /redacted/.test(err.message),
  );
  const guess = { ...pushHeaders(channel()), "x-goog-channel-token": "token-attacker" };
  assert.throws(() => source.parse("", guess));
  assert.ok(logs.some((l) => l.message === "a calendar push was refused" && l.fields.token === "<redacted>"));
  assert.ok(!JSON.stringify(logs).includes("token-attacker"));
  assert.ok(!JSON.stringify(logs).includes("token-0"));
});

test("the state file has mode 600, even over an older file with looser rights", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unpoll-gcal-"));
  try {
    const stateFile = join(dir, "state", "gcal.json");
    const options = { client: fakeCalendar({ list: quietList() }), address: ADDRESS, stateFile };
    const first = await gcal.create(options);
    await first.poll();
    assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
    const written = JSON.parse(await readFile(stateFile, "utf8"));
    assert.match(written.calendars.primary.channel.token, /^[0-9a-f]{48}$/);

    await writeFile(stateFile, "{}", { mode: 0o644 });
    const second = await gcal.create(options);
    await second.poll();
    assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancelling one week of a weekly meeting gives one cancelled event that names its series and original start", async () => {
  const series = ev("weekly", "etag-s", { recurrence: ["RRULE:FREQ=WEEKLY"] });
  const week = {
    id: "weekly_20260108T100000Z",
    etag: "etag-x",
    status: "cancelled",
    recurringEventId: "weekly",
    originalStartTime: { dateTime: "2026-01-08T10:00:00Z" },
  };
  let step = 0;
  const seen = [];
  const list = (params) => {
    seen.push(params.syncToken);
    step += 1;
    if (step === 1) return { data: { items: [series], nextSyncToken: "sync-1" } };
    if (step === 2) return { data: { items: [week], nextSyncToken: "sync-2" } };
    return { data: { items: [series, week], nextSyncToken: "sync-3" } };
  };
  const { source, clock } = await setup({ list, address: null });
  const before = await source.poll();
  const after = await source.poll();
  const added = Object.keys(after).filter((id) => !Object.hasOwn(before, id));
  assert.deepEqual(added, [`${CAL}/${week.id}`], "one change, from the incremental listing");
  const event = source.toEvent({ kind: "created", id: added[0], value: after[added[0]] });
  assert.equal(event.data.status, "cancelled");
  assert.equal(event.data.recurringEventId, "weekly");
  assert.deepEqual(event.data.originalStartTime, { dateTime: "2026-01-08T10:00:00Z" });
  assert.equal(event.dedupkey, `${CAL}/${week.id}@etag-x`);

  await clock.advance(DAY);
  const full = await source.poll();
  assert.deepEqual(seen, [undefined, "sync-1", undefined]);
  assert.deepEqual(full, after, "the full listing keeps the cancelled occurrence");
});

test("a calendar that answers 404 and never synced fails the poll, and warns", async () => {
  const list = ({ calendarId }) => {
    if (calendarId === "gone") throw Object.assign(new Error("Calendar answered 404"), { code: 404 });
    return { data: { items: [ev("e1", "etag-1")], nextSyncToken: "sync-1" } };
  };
  const { source, logs } = await setup({ list, address: null, calendars: ["gone", "work"] });
  await assert.rejects(() => source.poll(), /404/);
  assert.ok(logs.some((l) => l.level === "warn" && l.fields.calendarId === "gone" && /404/.test(l.fields.error)));
});

test("a calendar that fails keeps its held events in the feed, and poll rejects only when every calendar fails", async () => {
  let broken = new Set();
  const list = ({ calendarId }) => {
    if (broken.has(calendarId)) throw new Error(`network ${calendarId}`);
    return { data: { items: [ev(`${calendarId}-e`, "etag-1")], nextSyncToken: "sync-1" } };
  };
  const { source } = await setup({ list, address: null, calendars: ["home", "work"] });
  await source.poll();
  broken = new Set(["home"]);
  assert.deepEqual(Object.keys(await source.poll()).sort(), ["home/home-e", "work/work-e"], "no false deletion");
  broken = new Set(["home", "work"]);
  await assert.rejects(() => source.poll(), /network home/);
});

test("a poll rejects while one calendar has never synced and its read fails", async () => {
  const list = ({ calendarId }) => {
    if (calendarId === "home") throw new Error("network home");
    return { data: { items: [ev("e1", "etag-1")], nextSyncToken: "sync-1" } };
  };
  const { source } = await setup({ list, address: null, calendars: ["home", "work"] });
  await assert.rejects(() => source.poll(), /network home/);
});

test("an idle poll writes no state: zero store writes over two polls with no change", async () => {
  const atomic = createFakeAtomicWrite();
  let writes = 0;
  const store = {
    read: async () => (atomic.files.has("s") ? JSON.parse(atomic.files.get("s")) : null),
    write: async (data) => {
      writes += 1;
      await atomic.write("s", JSON.stringify(data));
    },
  };
  const client = fakeCalendar({ list: quietList() });
  const source = await gcal.create({ client, calendars: [CAL, "cal-2"], address: ADDRESS, store, now: () => 1000 });
  await source.poll();
  assert.ok(writes > 0, "the first listing is saved");
  writes = 0;
  await source.poll();
  await source.poll();
  assert.equal(writes, 0);
});

test("a 3-page catch-up writes the state once", async () => {
  const pages = [
    { items: [ev("e1", "a")], nextPageToken: "p2" },
    { items: [ev("e2", "b")], nextPageToken: "p3" },
    { items: [ev("e3", "c")], nextSyncToken: "sync-2" },
  ];
  let first = true;
  let page = 0;
  const list = () => {
    if (first) {
      first = false;
      return { data: { items: [], nextSyncToken: "sync-1" } };
    }
    return { data: pages[page++] };
  };
  let writes = 0;
  let data = null;
  const store = {
    read: async () => structuredClone(data),
    write: async (next) => {
      writes += 1;
      data = structuredClone(next);
    },
  };
  let t = START;
  const source = await gcal.create({ client: fakeCalendar({ list }), calendars: [CAL], store, now: () => t });
  await source.poll(); // the first listing
  t += 60000;
  writes = 0;
  const feed = await source.poll();
  assert.equal(page, 3);
  assert.deepEqual(Object.keys(feed).sort(), [`${CAL}/e1`, `${CAL}/e2`, `${CAL}/e3`]);
  assert.equal(writes, 1);
  assert.equal(data.calendars[CAL].cursor.syncToken, "sync-2");
});

test("a calendar that fails on every poll is reported as degraded, by name", async () => {
  const list = ({ calendarId }) => {
    if (calendarId === "bad-cal") throw new Error("boom");
    return { data: { items: [ev("e1", "a")], nextSyncToken: "sync-1" } };
  };
  const source = await gcal.create({ client: fakeCalendar({ list }), calendars: [CAL, "bad-cal"], now: () => START });
  assert.deepEqual(source.degraded(), []);
  for (let i = 0; i < 3; i++) await source.poll().catch(() => {});
  const reasons = source.degraded();
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /bad-cal/);
  assert.ok(!reasons[0].includes(CAL));
});

test("a state folder that exists with mode 755 is set to 700", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gcal-mode-"));
  try {
    const folder = join(dir, "state");
    await mkdir(folder, { mode: 0o755 });
    await chmod(folder, 0o755);
    const stateFile = join(folder, "gcal.json");
    const source = await gcal.create({ client: fakeCalendar({ list: quietList() }), calendars: [CAL], stateFile, now: () => START });
    await source.poll();
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
