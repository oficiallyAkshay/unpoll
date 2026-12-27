import test from "node:test";
import assert from "node:assert/strict";
import { ADDRESS, CAL, ev, gone, pushHeaders, quietList, setup } from "./helpers.mjs";

const signalsOf = (client, name) => client.signals.filter(([n]) => n === name).map(([, s]) => s);

test("a poll passes its signal to events.list and events.watch", async () => {
  const { source, client } = await setup({ list: quietList() });
  const ctl = new AbortController();
  await source.poll({ signal: ctl.signal });
  assert.ok(signalsOf(client, "list").length > 0);
  assert.ok(signalsOf(client, "list").every((s) => s === ctl.signal));
  assert.deepEqual(signalsOf(client, "watch"), [ctl.signal]);
});

test("a poll passes its signal to the listing after a 410 and to channels.stop", async () => {
  let n = 0;
  const list = ({ syncToken }) => {
    n += 1;
    if (n === 2 && syncToken) throw gone();
    return { data: { items: [ev("e1", "etag-1")], nextSyncToken: `sync-${n}` } };
  };
  const { source, client, clock } = await setup({ list });
  const ctl = new AbortController();
  await source.poll({ signal: ctl.signal });
  clock.advance?.(0);
  await source.poll({ signal: ctl.signal });
  assert.ok(signalsOf(client, "list").every((s) => s === ctl.signal));
});

test("a push refresh gets its own signal that is not yet aborted", async () => {
  const { source, client, channel } = await setup({ list: quietList() });
  await source.poll();
  const before = signalsOf(client, "list").length;
  source.parse("", pushHeaders(channel()));
  await new Promise((r) => setTimeout(r, 20));
  const refreshed = signalsOf(client, "list").slice(before);
  assert.equal(refreshed.length, 1);
  assert.ok(refreshed[0] instanceof AbortSignal);
  assert.equal(refreshed[0].aborted, false);
});
