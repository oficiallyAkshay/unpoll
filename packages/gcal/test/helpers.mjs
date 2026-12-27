import { createFakeAtomicWrite, createFakeClock, createFakeRandom } from "unpoll/testing";
import * as gcal from "../src/index.mjs";
import { createFileStore } from "unpoll";

export const DAY = 24 * 60 * 60 * 1000;
export const START = Date.UTC(2026, 0, 1);
export const ADDRESS = "https://example.test/push";
export const CAL = "cal-1";

export const ev = (id, etag, extra = {}) => ({
  id,
  etag,
  status: "confirmed",
  summary: `summary ${id}`,
  start: { dateTime: "2026-01-02T10:00:00Z" },
  end: { dateTime: "2026-01-02T11:00:00Z" },
  updated: "2026-01-01T00:00:00Z",
  ...extra,
});

export const gone = () => Object.assign(new Error("gone"), { code: 410 });

// Watch answers with a channel that ends a week after the time given by nowMs.
export const defaultWatch = (nowMs = () => START) => ({ requestBody }) => ({
  data: { id: requestBody.id, resourceId: `resource-${requestBody.id}`, expiration: String(nowMs() + 7 * DAY) },
});

// A Calendar client whose calls are recorded in calls, as [name, params].
export function fakeCalendar({ list, watch = defaultWatch(), stop = () => ({}) }) {
  const calls = [];
  const signals = [];
  const record = (name, handler) => async (params, opts) => {
    calls.push([name, params]);
    signals.push([name, opts?.signal]);
    return handler(params);
  };
  return {
    calls,
    signals,
    events: { list: record("list", list), watch: record("watch", watch) },
    channels: { stop: record("stop", stop) },
  };
}

export const pushHeaders = (channel, state = "exists", number = "1") => ({
  "x-goog-channel-id": channel.id,
  "x-goog-channel-token": channel.token,
  "x-goog-resource-state": state,
  "x-goog-message-number": number,
  "x-goog-channel-expiration": "Thu, 08 Jan 2026 00:00:00 GMT",
});

// A source on fake time, fake random and an in-memory state file.
export async function setup({ list, watch, stop, address = ADDRESS, calendars = [CAL] }) {
  const clock = createFakeClock(START);
  const random = createFakeRandom();
  const atomic = createFakeAtomicWrite();
  const store = createFileStore({ path: "state.json", write: atomic.write, read: async (p) => atomic.files.get(p) });
  const client = fakeCalendar({ list, watch, stop });
  const logs = [];
  let tokens = 0;
  const source = await gcal.create({
    client,
    calendars,
    address,
    store,
    log: (entry) => logs.push(entry),
    now: clock.now,
    randomUUID: random.uuid,
    randomToken: () => `token-${tokens++}`,
  });
  const saved = () => JSON.parse(atomic.files.get("state.json"));
  return { source, clock, client, logs, atomic, store, saved, channel: () => saved().calendars[calendars[0]].channel };
}

// A list handler that returns a fixed first listing, then empty increments.
export const quietList = (items = [ev("e1", "etag-1")]) => {
  let first = true;
  return ({ syncToken }) => {
    const data = first || !syncToken ? { items, nextSyncToken: "sync-1" } : { items: [], nextSyncToken: "sync-1" };
    first = false;
    return { data };
  };
};
