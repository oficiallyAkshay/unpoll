import test from "node:test";
import assert from "node:assert/strict";
import { isForAccount, parseEnvelope, requirePushSettings, verifyPush } from "../src/push.mjs";
import { create } from "../src/index.mjs";
import { addr } from "./helpers.mjs";

const AUDIENCE = "https://receiver.invalid/push";
const SERVICE = addr("pusher", "iam.invalid");
const ACCOUNT = addr("owner");

const envelope = (data) => JSON.stringify({ message: { data: Buffer.from(JSON.stringify(data)).toString("base64"), messageId: "m1" }, subscription: "s" });
const bearer = { authorization: "Bearer tok" };
const verifierOf = (payload) => ({ verifyIdToken: async () => payload });

test("push settings: a missing audience, service account or account is a config error at start", () => {
  const full = { audience: AUDIENCE, serviceAccountEmail: SERVICE, account: ACCOUNT };
  requirePushSettings(full);
  for (const name of Object.keys(full)) {
    assert.throws(() => requirePushSettings({ ...full, [name]: "" }), { code: "config" });
    assert.throws(() => create({ ...full, [name]: undefined, verifier: verifierOf({}) }), { code: "config" });
  }
});

test("verifyPush accepts a verified token from the expected service account", async () => {
  const verdict = await verifyPush({
    headers: bearer,
    verifier: verifierOf({ email: SERVICE, email_verified: true }),
    audience: AUDIENCE,
    serviceAccountEmail: SERVICE,
  });
  assert.deepEqual(verdict, { ok: true });
});

test("verifyPush passes the audience to the verifier", async () => {
  let seen;
  const verifier = { verifyIdToken: async (args) => ((seen = args), { email: SERVICE, email_verified: true }) };
  await verifyPush({ headers: bearer, verifier, audience: AUDIENCE, serviceAccountEmail: SERVICE });
  assert.deepEqual(seen, { idToken: "tok", audience: AUDIENCE });
});

test("verifyPush rejects a missing token, a wrong email, an unverified email and a failed check", async () => {
  const base = { audience: AUDIENCE, serviceAccountEmail: SERVICE };
  assert.equal((await verifyPush({ ...base, headers: {}, verifier: verifierOf({}) })).kind, "missing");
  const wrong = await verifyPush({ ...base, headers: bearer, verifier: verifierOf({ email: addr("other"), email_verified: true }) });
  assert.equal(wrong.kind, "invalid");
  const unverified = await verifyPush({ ...base, headers: bearer, verifier: verifierOf({ email: SERVICE, email_verified: false }) });
  assert.match(unverified.reason, /not verified/);
  const bad = await verifyPush({ ...base, headers: bearer, verifier: { verifyIdToken: async () => { throw new Error("bad signature"); } } });
  assert.equal(bad.kind, "invalid");
});

test("verifyPush reports an unreachable verifier as unavailable, not invalid", async () => {
  const verifier = { verifyIdToken: async () => { throw new Error("fetch failed"); } };
  const verdict = await verifyPush({ headers: bearer, verifier, audience: AUDIENCE, serviceAccountEmail: SERVICE });
  assert.equal(verdict.kind, "unavailable");
});

test("parseEnvelope reads the history id and mailbox, and refuses malformed bodies", () => {
  const push = parseEnvelope(envelope({ emailAddress: ACCOUNT, historyId: 1234 }));
  assert.equal(push.historyId, "1234");
  assert.equal(push.emailAddress, ACCOUNT);
  for (const body of ["not json", "{}", JSON.stringify({ message: { data: "!!" } }), envelope({ emailAddress: ACCOUNT }), envelope({ historyId: 1 })]) {
    assert.throws(() => parseEnvelope(body), { code: "bad-envelope" });
  }
});

test("a push for another mailbox is parsed, marked foreign and gives no inputs", () => {
  const source = create({ account: ACCOUNT, audience: AUDIENCE, serviceAccountEmail: SERVICE, verifier: verifierOf({}), client: {} });
  const foreign = source.parse(envelope({ emailAddress: addr("someone-else"), historyId: 5 }));
  assert.equal(foreign.foreign, true);
  assert.deepEqual(source.toInputs(foreign), []);
  assert.equal(isForAccount(foreign, ACCOUNT), false);
});
