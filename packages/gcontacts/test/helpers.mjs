import { createFakeAtomicWrite, createFakeClock } from "unpoll/testing";
import * as gcontacts from "../src/index.mjs";
import { createFileStore } from "unpoll";

export const START = Date.UTC(2026, 0, 1);

// A planted name: it must never reach a log, an error or the state file.
export const PLANTED = "Zebulon Quillfeather";
export const PLANTED_NUMBER = "+1 212 555 0177";

export const person = (id, etag, extra = {}) => ({
  resourceName: `people/c${id}`,
  etag,
  metadata: { sources: [{ type: "CONTACT", id, updateTime: "2026-01-01T00:00:00Z" }] },
  names: [{ displayName: `${PLANTED} ${id}` }],
  phoneNumbers: [{ value: PLANTED_NUMBER }],
  ...extra,
});

export const deleted = (id) => ({ resourceName: `people/c${id}`, metadata: { deleted: true } });

export const gone = () => Object.assign(new Error("gone"), { code: 410 });

// A People client whose reads are recorded in calls, as the params of each read.
export function fakePeople(list) {
  const calls = [];
  return {
    calls,
    people: {
      connections: {
        list: async (params) => {
          calls.push(params);
          return list(params, calls.length);
        },
      },
    },
  };
}

// A source on fake time, a sleep that moves that time, and an in-memory state file.
export async function setup({ list, ...options }) {
  const clock = createFakeClock(START);
  const atomic = createFakeAtomicWrite();
  const store = createFileStore({ path: "state.json", write: atomic.write, read: async (p) => atomic.files.get(p) });
  const client = fakePeople(list);
  const logs = [];
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
    await clock.advance(ms);
  };
  const make = () => gcontacts.create({ client, store, log: (entry) => logs.push(entry), now: clock.now, sleep, ...options });
  const source = await make();
  return { source, make, clock, client, logs, sleeps, atomic, store, saved: () => JSON.parse(atomic.files.get("state.json")) };
}

// A People list with a fixed set of contacts. Reading with a sync token gives only
// what changed since; `book` is the whole address book, `changes` the next increment.
export function addressBook(initial) {
  const book = new Map(initial.map((p) => [p.resourceName, p]));
  let pending = [];
  let version = 0;
  return {
    put(p) {
      book.set(p.resourceName, p);
      pending.push(p);
    },
    remove(id) {
      book.delete(`people/c${id}`);
      pending.push(deleted(id));
    },
    list: ({ syncToken, personFields = "" }) => {
      if (!syncToken) {
        version += 1;
        pending = [];
        return { data: { connections: [...book.values()], nextSyncToken: `sync-${version}` } };
      }
      // As Google answers (live run, AST-3295): a deleted contact shows as a bare
      // resource name and etag unless the read asks for the metadata field.
      const asked = personFields.split(",").includes("metadata");
      const connections = pending.map((p) => (p.metadata?.deleted && !asked ? { resourceName: p.resourceName, etag: "etag-gone" } : p));
      pending = [];
      version += 1;
      return { data: { connections, nextSyncToken: `sync-${version}` } };
    },
  };
}
