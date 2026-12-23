import test from "node:test";
import assert from "node:assert/strict";
import { dedupKeyFor, readAfter } from "../src/cursor.mjs";
import { added, fakeClient, gmailError, message } from "./helpers.mjs";

const ids = (read) => read.messages.map((m) => m.id);

test("the dedup key of a message is message.added:<messageId>", () => {
  assert.equal(dedupKeyFor("abc"), "message.added:abc");
});

test("a read gives new inbox mail once, in order, and the mailbox's newest history id as the cursor", async () => {
  const history = [added("a", ["INBOX"], "101"), added("b", ["SENT"], "102"), added("a", ["INBOX"], "103"), added("c", ["INBOX"], "104")];
  const client = fakeClient({ pages: [{ history, historyId: "120" }], messages: { a: message("a"), c: message("c") } });
  const read = await readAfter({ client, cursor: { startHistoryId: "100" } });
  assert.deepEqual(ids(read), ["a", "c"]);
  assert.deepEqual(read.cursor, { startHistoryId: "120" });
});

test("the record at the cursor is skipped, so a list that counts it in reads nothing twice", async () => {
  const client = fakeClient({ pages: [{ history: [added("a", ["INBOX"], "100"), added("b", ["INBOX"], "101")], historyId: "101" }], messages: { a: message("a"), b: message("b") } });
  assert.deepEqual(ids(await readAfter({ client, cursor: { startHistoryId: "100" } })), ["b"]);
});

test("a read stops at maxMessages with the cursor on the last record it finished, and the next read goes on from there", async () => {
  const history = ["a", "b", "c"].map((id, i) => added(id, ["INBOX"], String(101 + i)));
  const client = fakeClient({ pages: [{ history, historyId: "103" }], messages: { a: message("a"), b: message("b"), c: message("c") } });
  const first = await readAfter({ client, cursor: { startHistoryId: "100" }, maxMessages: 2 });
  assert.deepEqual(ids(first), ["a", "b"]);
  assert.deepEqual(first.cursor, { startHistoryId: "102" });
  // Gmail may list the record at the cursor again; the skip keeps the read from repeating it.
  const rest = fakeClient({ pages: [{ history: history.slice(1), historyId: "103" }], messages: { c: message("c") } });
  const second = await readAfter({ client: rest, cursor: first.cursor, maxMessages: 2 });
  assert.deepEqual(ids(second), ["c"]);
  assert.deepEqual(second.cursor, { startHistoryId: "103" });
});

test("a read follows page tokens, and the page cap stops it on the last record read", async () => {
  const pages = [
    { history: [added("a", ["INBOX"], "101")], historyId: "130", nextPageToken: "1" },
    { history: [added("b", ["INBOX"], "102")], historyId: "130" },
  ];
  const messages = { a: message("a"), b: message("b") };
  const whole = await readAfter({ client: fakeClient({ pages, messages }), cursor: { startHistoryId: "100" } });
  assert.deepEqual(ids(whole), ["a", "b"]);
  assert.deepEqual(whole.cursor, { startHistoryId: "130" });
  const capped = await readAfter({ client: fakeClient({ pages, messages }), cursor: { startHistoryId: "100" }, maxPages: 1 });
  assert.deepEqual(ids(capped), ["a"]);
  assert.deepEqual(capped.cursor, { startHistoryId: "101" });
});

test("a message deleted before it was read is skipped; another read failure throws", async () => {
  const pages = [{ history: [added("a", ["INBOX"], "101"), added("b", ["INBOX"], "102")], historyId: "120" }];
  const gone = await readAfter({ client: fakeClient({ pages, messages: { b: message("b") } }), cursor: { startHistoryId: "100" } });
  assert.deepEqual(ids(gone), ["b"]);
  await assert.rejects(readAfter({ client: fakeClient({ pages, messages: { a: gmailError(500) } }), cursor: { startHistoryId: "100" } }), { code: 500 });
});

test("an error from history.list is thrown", async () => {
  await assert.rejects(readAfter({ client: fakeClient({ historyError: gmailError(404) }), cursor: { startHistoryId: "1" } }), { code: 404 });
});
