import test from "node:test";
import assert from "node:assert/strict";
import { runKit } from "unpoll/testing";
import * as gmail from "../src/index.mjs";
import { added, addr, fakeClient, message } from "./helpers.mjs";

// A fake mailbox at history 100; change() adds one inbox message after it.
function mailbox() {
  const pages = [{ history: [], historyId: "100" }];
  const messages = {};
  const client = fakeClient({ pages, messages, profile: { historyId: "100" } });
  const change = () => {
    pages[0] = { history: [added("m1", ["INBOX"], "101")], historyId: "101" };
    messages.m1 = message("m1");
  };
  return { client, change };
}

const failed = (report) => report.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`);

test("the kit passes the Gmail source as a cursor feed", async () => {
  const { client, change } = mailbox();
  const report = await runKit(gmail, { options: { account: addr("owner"), client }, change, pollIntervalMs: 60000 });
  assert.deepEqual(failed(report), []);
  assert.equal(report.ok, true);
});

test("the kit passes the Gmail source with pushes, where a push only starts the next read", async () => {
  const { client, change } = mailbox();
  const data = Buffer.from(JSON.stringify({ emailAddress: addr("owner"), historyId: "101" })).toString("base64");
  const body = JSON.stringify({ message: { data, messageId: "1", publishTime: "2030-01-01T00:00:00Z" }, subscription: "projects/p/subscriptions/s" });
  const options = {
    account: addr("owner"),
    client,
    audience: "https://receiver.invalid/push",
    serviceAccountEmail: addr("pusher", "iam.invalid"),
    verifier: { verifyIdToken: async () => ({}) },
  };
  const report = await runKit(gmail, { options, change, push: { body } });
  assert.deepEqual(failed(report), []);
  assert.equal(report.ok, true);
});
