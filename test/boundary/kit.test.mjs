import test from "node:test";
import assert from "node:assert/strict";
import { runKit } from "../../src/testing/kit/index.mjs";
import * as pollOnly from "../../src/testing/kit/poll-only.mjs";
import * as pushGroup from "../../src/testing/kit/push-group.mjs";
import * as cursorFeed from "../../src/testing/kit/cursor-feed.mjs";

const change = (source) => source.setItems({ a: { n: 2 }, b: { n: 1 } });
const body = JSON.stringify({ sentAt: "2026-01-01T00:00:00.000Z", changes: [{ instance: "group-a", id: "x", rev: 1 }, { instance: "group-b", id: "y", rev: 4 }] });
const failed = (report) => report.results.filter((r) => !r.ok).map((r) => r.name);

test("the kit passes the poll-only reference source", async () => {
  const report = await runKit(pollOnly, { options: { items: { a: { n: 1 } } }, change });
  assert.deepEqual(failed(report), []);
  assert.equal(report.ok, true);
  assert.equal(report.results.length, 7);
});

test("the kit passes the fake push group", async () => {
  const report = await runKit(pushGroup, { push: { body } });
  assert.deepEqual(failed(report), []);
  assert.equal(report.ok, true);
  assert.equal(report.results.length, 7);
});

test("the kit judges a module that does both", async () => {
  const both = { apiVersion: 1, create: (o) => ({ ...pollOnly.create(o), ...pushGroup.create(o), name: "both" }) };
  const report = await runKit(both, { options: { items: { a: { n: 1 } } }, change, push: { body } });
  assert.deepEqual(failed(report), []);
});

test("the kit lets a push to a source that reads give no input, and fails it on a push-only source", async () => {
  const ping = { parse: (b) => JSON.parse(b), toInputs: () => [] };
  const reads = { apiVersion: 1, create: (o) => ({ ...pollOnly.create(o), ...ping, name: "reads" }) };
  assert.deepEqual(failed(await runKit(reads, { options: { items: { a: { n: 1 } } }, change, push: { body } })), []);
  const only = { apiVersion: 1, create: () => ({ ...ping, name: "only" }) };
  assert.deepEqual(failed(await runKit(only, { push: { body } })), ["toInputs() gives inputs that become valid events"]);
});

test("the kit fails a module with the wrong version or no create()", async () => {
  assert.deepEqual(failed(await runKit({ apiVersion: 2, create: () => ({}) })), ["the module exports apiVersion and create()"]);
  assert.deepEqual(failed(await runKit({ apiVersion: 1 })), ["the module exports apiVersion and create()"]);
});

test("the kit fails a source with no name or no way in", async () => {
  assert.deepEqual(failed(await runKit({ apiVersion: 1, create: () => ({ poll() {} }) })), ["create() gives a source with a name"]);
  assert.deepEqual(failed(await runKit({ apiVersion: 1, create: () => ({ name: "x" }) })), ["the source polls, takes pushes, or both"]);
  assert.deepEqual(failed(await runKit({ apiVersion: 1, create: () => ({ name: "x", poll() {} }) })), ["the source polls, takes pushes, or both"]);
});

test("the kit fails a polling source whose events break the contract", async () => {
  const broken = {
    apiVersion: 1,
    create: (o) => {
      const source = pollOnly.create(o);
      return { ...source, toEvent: (c) => ({ account: "a", subject: "e", data: c.value }) };
    },
  };
  const report = await runKit(broken, { change });
  assert.deepEqual(failed(report), ["a change in the feed becomes events that keep the contract"]);
  assert.match(report.results.at(-1).detail, /dataschema/);
});

test("the kit fails a polling source that still gives an old field name, and names the new one", async () => {
  const old = {
    apiVersion: 1,
    create: (o) => {
      const source = pollOnly.create(o);
      return { ...source, toEvent: (c) => ({ ...source.toEvent(c), entity: "e" }) };
    },
  };
  const report = await runKit(old, { change });
  assert.deepEqual(failed(report), ["a change in the feed becomes events that keep the contract"]);
  assert.match(report.results.at(-1).detail, /entity is not a field any more, use subject/);
});

test("the kit is the one exported from unpoll/testing", async () => {
  assert.equal((await import("../../src/testing/index.mjs")).runKit, runKit);
});

test("the kit fails a polling source whose feed is not plain JSON, and a missing change()", async () => {
  const odd = { apiVersion: 1, create: () => ({ name: "odd", poll: async () => ({ a: { at: new Date(0), none: undefined, big: () => 1 } }), toEvent: () => ({}) }) };
  assert.ok(failed(await runKit(odd, { change })).includes("poll() gives an object of id to item, as plain JSON"));
  assert.ok(failed(await runKit(pollOnly, {})).includes("a change in the feed becomes events that keep the contract"));
});

test("the kit fails a poll that sees nothing after change()", async () => {
  const report = await runKit(pollOnly, { change: () => {} });
  assert.deepEqual(failed(report), ["a change in the feed becomes events that keep the contract"]);
  assert.match(report.results.at(-1).detail, /saw nothing new/);
});

test("the kit fails a push source that accepts junk, repeats no key, or gives no inputs", async () => {
  const lax = { apiVersion: 1, create: (o) => ({ ...pushGroup.create(o), parse: (b) => (b.startsWith("{") ? JSON.parse(b) : {}) }) };
  assert.ok(failed(await runKit(lax, { push: { body } })).includes("parse() refuses a body that is not a push"));

  let counter = 0;
  const unstable = {
    apiVersion: 1,
    create: (o) => {
      const source = pushGroup.create(o);
      return { ...source, toInputs: (p) => source.toInputs(p).map((i) => ({ ...i, dedupkey: `k${counter++}` })) };
    },
  };
  assert.deepEqual(failed(await runKit(unstable, { push: { body } })), ["the same push again is dropped as a duplicate"]);

  const empty = { apiVersion: 1, create: (o) => ({ ...pushGroup.create(o), toInputs: () => [] }) };
  assert.deepEqual(failed(await runKit(empty, { push: { body } })), ["toInputs() gives inputs that become valid events"]);

  assert.ok(failed(await runKit(pushGroup, {})).includes("parse() reads a valid push"));
});

const addRow = (source) => source.add({ text: "hello" });

test("the kit passes the cursor feed reference source", async () => {
  const report = await runKit(cursorFeed, { options: { rows: [{ text: "old" }] }, change: addRow });
  assert.deepEqual(failed(report), []);
  assert.equal(report.ok, true);
  assert.deepEqual(report.results.slice(3).map((r) => r.name), [
    "startCursor() and readAfter() give { inputs, cursor } as plain JSON",
    "the first read saves the cursor",
    "a change in the feed becomes events that keep the contract",
    "a read with nothing new makes no event",
    "a batch read again after a crash is dropped as duplicates",
  ]);
});

test("the kit fails a cursor source with half a pair, a cursor that is not JSON, or no change()", async () => {
  const half = { apiVersion: 1, create: () => ({ name: "half", startCursor: () => 0 }) };
  assert.deepEqual(failed(await runKit(half, { change: addRow })), ["the source polls, takes pushes, or both"]);
  const odd = { apiVersion: 1, create: (o) => ({ ...cursorFeed.create(o), startCursor: () => ({ at: new Date(0) }) }) };
  assert.ok(failed(await runKit(odd, { change: addRow })).includes("startCursor() and readAfter() give { inputs, cursor } as plain JSON"));
  assert.deepEqual(failed(await runKit(cursorFeed, {})), ["a change in the feed becomes events that keep the contract"]);
});

test("the kit fails a cursor source whose repeated batch is not dropped, or whose events break the contract", async () => {
  let counter = 0;
  const unstable = {
    apiVersion: 1,
    create: (o) => {
      const source = cursorFeed.create(o);
      return {
        ...source,
        readAfter: async (c) => {
          const batch = await source.readAfter(c);
          return { ...batch, inputs: batch.inputs.map((i) => ({ ...i, dedupkey: `k${counter++}` })) };
        },
      };
    },
  };
  assert.deepEqual(failed(await runKit(unstable, { change: addRow })), ["a batch read again after a crash is dropped as duplicates"]);

  const broken = {
    apiVersion: 1,
    create: (o) => {
      const source = cursorFeed.create(o);
      const readAfter = async (c) => {
        const batch = await source.readAfter(c);
        return { ...batch, inputs: batch.inputs.map(({ dataschema, ...input }) => input) };
      };
      return { ...source, readAfter };
    },
  };
  const report = await runKit(broken, { change: addRow });
  assert.deepEqual(failed(report), ["a change in the feed becomes events that keep the contract"]);
  assert.match(report.results.find((r) => !r.ok).detail, /dataschema/);
});

test("the kit checks that one read finishes within the poll interval the entry sets", async () => {
  const fast = await runKit(cursorFeed, { change: addRow, pollIntervalMs: 1000 });
  assert.deepEqual(failed(fast), []);
  assert.equal(fast.results.at(-1).name, "one read finishes within pollIntervalMs");
  const slowPoll = { apiVersion: 1, create: (o) => ({ ...pollOnly.create(o), poll: () => new Promise((r) => setTimeout(() => r({}), 60)) }) };
  const slow = await runKit(slowPoll, { change, pollIntervalMs: 5 });
  assert.ok(failed(slow).includes("one read finishes within pollIntervalMs"));
  assert.match(slow.results.find((r) => r.name === "one read finishes within pollIntervalMs").detail, /longer than the poll interval of 5 ms/);
  assert.ok(failed(await runKit(cursorFeed, { change: addRow, pollIntervalMs: 0 })).includes("one read finishes within pollIntervalMs"));
});
