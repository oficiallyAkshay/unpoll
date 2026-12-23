// The Calendar source names the sender of a change, so unpoll's per-address cap
// (senderLimit) bounds a flood of invitations from one organizer.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeConfig, startUnpoll } from "unpoll";
import { createFakeHost } from "unpoll/testing";
import * as gcal from "../src/index.mjs";
import { CAL, ev, fakeCalendar, setup } from "./helpers.mjs";

const FLOOD = "flood@example.org";
const FRIEND = "friend@example.org";

// Wait for a state, never for a length of time: the deadline only ends a test that would hang.
async function until(check, deadlineMs = 15000) {
  const end = Date.now() + deadlineMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("the awaited state never came");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a changed event names the organizer, else the creator, lowercased, as sender; a cancelled one names none", async () => {
  const items = [
    ev("org", "a", { organizer: { email: "Flood@Example.ORG" }, creator: { email: FRIEND } }),
    ev("cre", "b", { creator: { email: "Friend@Example.org" } }),
    ev("none", "c"),
    { id: "weekly_1", etag: "d", status: "cancelled", recurringEventId: "weekly", organizer: { email: FLOOD } },
  ];
  const { source } = await setup({ list: () => ({ data: { items, nextSyncToken: "sync-1" } }), address: null });
  const feed = await source.poll();
  const senderOf = (id) => source.toEvent({ kind: "updated", id: `${CAL}/${id}`, value: feed[`${CAL}/${id}`] }).sender;
  assert.equal(senderOf("org"), FLOOD);
  assert.equal(senderOf("cre"), FRIEND);
  assert.equal(senderOf("none"), "");
  assert.equal(senderOf("weekly_1"), "", "a cancelled occurrence names no sender");
  assert.equal(source.toEvent({ kind: "deleted", id: `${CAL}/org` }).sender, undefined, "a cancelled event names no sender");
  assert.equal(feed[`${CAL}/org`].organizer, "Flood@Example.ORG", "the item keeps the organizer address");
  assert.equal(feed[`${CAL}/cre`].creator, "Friend@Example.org", "the item keeps the creator address");
});

test("through unpoll, a flood from one organizer is capped, counted and alerted, and another organizer goes through", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gcal-sender-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const flood = Array.from({ length: 30 }, (_, n) => ev(`flood-${n}`, `etag-flood-${n}`, { organizer: { email: n % 2 ? "FLOOD@example.org" : FLOOD } }));
  const friend = ev("friend", "etag-friend", { organizer: { email: FRIEND } });
  // The first listing is empty and only saves the feed; the next one brings the flood.
  let served = false;
  const list = ({ syncToken }) => {
    if (!syncToken || served) return { data: { items: [], nextSyncToken: "sync-1" } };
    served = true;
    return { data: { items: [...flood, friend], nextSyncToken: "sync-1" } };
  };
  const client = fakeCalendar({ list });

  const config = composeConfig({
    file: {
      stateDir: join(dir, "state"),
      pollIntervalMs: 5,
      jitter: 0,
      host: "127.0.0.1",
      port: 0,
      senderLimit: 5,
      senderWindowMs: 600000,
      sources: [{ name: "gcal", instance: "calendar", module: "unpoll-gcal" }],
    },
  });
  const host = createFakeHost();
  const alerts = [];
  const run = await startUnpoll({
    config,
    deliver: host.deliver,
    alert: (a) => alerts.push(a),
    // The source also takes pushes; none is sent here.
    token: "made-up-push-token",
    load: () => gcal.create({ client, calendars: [CAL] }),
    baseDir: dir,
  });
  t.after(() => run.stop());

  await until(async () => host.delivered.length === 6 && (await run.pipeline.status()).capped === 25);
  const lists = client.calls.filter(([name]) => name === "list").length;
  await until(() => client.calls.filter(([name]) => name === "list").length >= lists + 3);
  await run.stop();

  const delivered = host.delivered.map((e) => e.data.eventId);
  assert.equal(delivered.filter((id) => id.startsWith("flood-")).length, 5, "the cap holds: 5 of the 30 flood events are delivered");
  assert.ok(delivered.includes("friend"), "another organizer goes through");
  assert.equal(host.delivered.some((e) => Object.hasOwn(e, "sender")), false, "the sender address is not an event member");
  assert.equal((await run.pipeline.status()).capped, 25, "the excess is counted");
  const capped = alerts.filter((a) => a.code === "sender-capped");
  assert.equal(capped.length, 1, "one alert for the address in the window");
  assert.equal(capped[0].sender, FLOOD);
});

test("an event's time is the time Google last changed it, and left out when Google gives none", async () => {
  const items = [ev("a", "a1", { updated: "2026-01-01T05:00:00.000Z" }), ev("b", "b1", { updated: undefined }), ev("c", "c1", { updated: "not a time" })];
  const { source } = await setup({ list: () => ({ data: { items, nextSyncToken: "sync-1" } }), address: null });
  const feed = await source.poll();
  const input = (id) => source.toEvent({ kind: "updated", id: `${CAL}/${id}`, value: feed[`${CAL}/${id}`] });
  assert.equal(input("a").time, "2026-01-01T05:00:00.000Z");
  assert.equal(Object.hasOwn(input("b"), "time"), false);
  assert.equal(Object.hasOwn(input("c"), "time"), false);
});

test("through unpoll, a catch-up of changes made hours apart by one organizer is delivered whole, not cut by the per-sender cap", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gcal-catchup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 25 changes by one organizer, each an hour after the one before: far past a 10 minute window.
  const backlog = Array.from({ length: 25 }, (_, n) =>
    ev(`late-${n}`, `etag-late-${n}`, { organizer: { email: FLOOD }, updated: new Date(Date.UTC(2026, 0, 1, n)).toISOString() }),
  );
  let served = false;
  const list = ({ syncToken }) => {
    if (!syncToken || served) return { data: { items: [], nextSyncToken: "sync-1" } };
    served = true;
    return { data: { items: backlog, nextSyncToken: "sync-1" } };
  };
  const client = fakeCalendar({ list });
  const config = composeConfig({
    file: {
      stateDir: join(dir, "state"),
      pollIntervalMs: 5,
      jitter: 0,
      host: "127.0.0.1",
      port: 0,
      senderLimit: 5,
      senderWindowMs: 600000,
      sources: [{ name: "gcal", instance: "calendar", module: "unpoll-gcal" }],
    },
  });
  const host = createFakeHost();
  const run = await startUnpoll({
    config,
    deliver: host.deliver,
    alert: () => {},
    token: "made-up-push-token",
    load: () => gcal.create({ client, calendars: [CAL] }),
    baseDir: dir,
  });
  t.after(() => run.stop());
  await until(() => host.delivered.length === 25);
  await run.stop();
  assert.equal((await run.pipeline.status()).capped, 0);
});
