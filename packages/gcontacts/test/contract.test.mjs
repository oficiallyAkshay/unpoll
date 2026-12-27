import test from "node:test";
import assert from "node:assert/strict";
import { runKit } from "unpoll/testing";
import * as gcontacts from "../src/index.mjs";
import { addressBook, fakePeople, person } from "./helpers.mjs";

const failed = (report) => report.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`);

test("the kit passes the Contacts source: a change in the address book becomes valid events", async () => {
  const book = addressBook([person(1, "etag-1")]);
  const client = fakePeople(book.list);
  const report = await runKit(gcontacts, { options: { client }, change: () => book.put(person(1, "etag-2")) });
  assert.deepEqual(failed(report), []);
  assert.equal(report.ok, true);
});

test("the kit passes when the change is a created contact and when it is a deleted one", async () => {
  for (const change of [(book) => book.put(person(2, "etag-1")), (book) => book.remove(1)]) {
    const book = addressBook([person(1, "etag-1")]);
    const report = await runKit(gcontacts, { options: { client: fakePeople(book.list) }, change: () => change(book) });
    assert.deepEqual(failed(report), []);
  }
});
