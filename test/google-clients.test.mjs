import test from "node:test";
import assert from "node:assert/strict";
import { createGmailClient } from "../packages/gmail/src/client.mjs";
import { createCalendarClient } from "../packages/gcal/src/client.mjs";
import { createPeopleClient } from "../packages/gcontacts/src/client.mjs";

// Each client is asked the same one call; the table says how.
const calls = {
  Gmail: (f, signal) => createGmailClient({ fetch: f, getAccessToken: async () => "made-up" }).getProfile({ signal }),
  Calendar: (f, signal) => createCalendarClient({ fetch: f, getAccessToken: async () => "made-up" }).events.list({ calendarId: "c" }, { signal }),
  Contacts: (f, signal) => createPeopleClient({ fetch: f, getAccessToken: async () => "made-up" }).people.connections.list({}, { signal }),
};

const answering = (status, body = "", headers = {}) => async () => ({
  ok: status < 300,
  status,
  headers: new Headers(headers),
  text: async () => body,
});
const shape = (e) => ({ code: e.code, status: e.status, transient: e.transient, retryAfterMs: e.retryAfterMs });

const cases = [
  ["401", answering(401), { code: "auth", status: 401, transient: false, retryAfterMs: undefined }],
  ["403 quota", answering(403, "RATE_LIMIT_EXCEEDED"), { code: 429, status: 403, transient: true, retryAfterMs: undefined }],
  ["429 with Retry-After", answering(429, "", { "retry-after": "3" }), { code: 429, status: 429, transient: true, retryAfterMs: 3000 }],
  ["503", answering(503), { code: 503, status: 503, transient: true, retryAfterMs: undefined }],
];

for (const [label, fetch, expected] of cases) {
  test(`the three Google clients answer a ${label} with the same error`, async () => {
    for (const [name, call] of Object.entries(calls)) {
      const err = await call(fetch).then(() => assert.fail("no error"), (e) => e);
      assert.deepEqual(shape(err), expected, name);
      assert.ok(err.message.startsWith(name), name);
    }
  });
}

test("every Google call passes its abort signal to the request", async () => {
  const signal = new AbortController().signal;
  for (const [name, call] of Object.entries(calls)) {
    let seen;
    await call(async (url, init) => ((seen = init.signal), answering(200, "{}")()), signal);
    assert.equal(seen, signal, name);
  }
});
