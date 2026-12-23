import test from "node:test";
import assert from "node:assert/strict";
import { WATCH_RENEW_FLOOR_MS, decideWatchRenewal } from "../src/watch.mjs";
import { create } from "../src/index.mjs";
import { addr, fakeClient, fakeStore } from "./helpers.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2030, 0, 1);

test("the renewal floor is 4 days", () => {
  assert.equal(WATCH_RENEW_FLOOR_MS, 4 * DAY);
});

test("watch renewal: a fresh watch is reused", () => {
  assert.deepEqual(decideWatchRenewal({ expirationMs: NOW + 5 * DAY, nowMs: NOW }), { renew: false, reason: "fresh" });
});

test("watch renewal: inside 4 days, exactly at 4 days or no stored watch all renew", () => {
  assert.deepEqual(decideWatchRenewal({ expirationMs: NOW + 3 * DAY, nowMs: NOW }), { renew: true, reason: "inside-floor" });
  assert.equal(decideWatchRenewal({ expirationMs: NOW + 4 * DAY, nowMs: NOW }).renew, true);
  assert.deepEqual(decideWatchRenewal({ expirationMs: undefined, nowMs: NOW }), { renew: true, reason: "no-watch" });
});

const source = (store, client, nowMs = NOW) =>
  create({
    account: addr("owner"),
    audience: "https://receiver.invalid/push",
    serviceAccountEmail: addr("pusher", "iam.invalid"),
    verifier: { verifyIdToken: async () => ({}) },
    topicName: "projects/p/topics/t",
    client,
    store,
    clock: { now: () => nowMs },
  });

test("renewWatch reads the persisted expiry: skips when fresh, renews and stores the new expiry when not", async () => {
  const client = fakeClient();
  const fresh = fakeStore({ watchExpiration: NOW + 6 * DAY });
  assert.equal((await source(fresh, client).renewWatch()).renewed, false);
  assert.equal(client.calls.watch.length, 0);

  const stale = fakeStore({ watchExpiration: NOW + 1 * DAY });
  const result = await source(stale, client).renewWatch();
  assert.equal(result.renewed, true);
  assert.deepEqual(client.calls.watch, [{ topicName: "projects/p/topics/t" }]);
  assert.equal(stale.data.get("watchExpiration"), Date.UTC(2030, 0, 8));
});

test("renewWatch with no store registers the watch once, then keeps it in memory", async () => {
  const client = fakeClient();
  const s = create({
    account: addr("owner"),
    audience: "https://receiver.invalid/push",
    serviceAccountEmail: addr("pusher", "iam.invalid"),
    verifier: { verifyIdToken: async () => ({}) },
    topicName: "projects/p/topics/t",
    client,
    clock: { now: () => NOW },
  });
  assert.deepEqual(await s.renewWatch(), { renewed: true, reason: "no-watch" });
  assert.deepEqual(await s.renewWatch(), { renewed: false, reason: "fresh" });
  assert.equal((await s.renewWatch({ force: true })).reason, "forced");
  assert.equal(client.calls.watch.length, 2);
});
