import test from "node:test";
import assert from "node:assert/strict";
import { runKit } from "unpoll/testing";
import * as gcal from "../src/index.mjs";
import { ev, fakeCalendar } from "./helpers.mjs";

const failed = (report) => report.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`);

test("the kit passes a poll-only Calendar source with no push sample", async () => {
  let version = 1;
  const list = () => ({ data: { items: [ev("e1", `etag-${version}`)], nextSyncToken: `sync-${version}` } });
  const client = fakeCalendar({ list });
  const report = await runKit(gcal, { options: { client }, change: () => (version += 1) });
  assert.deepEqual(failed(report), []);
  assert.equal(report.ok, true);
});
