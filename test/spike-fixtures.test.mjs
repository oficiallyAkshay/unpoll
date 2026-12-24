import test from "node:test";
import assert from "node:assert/strict";
import { MARK, redact } from "../scripts/redact.mjs";

test("redact removes tokens, addresses and message text and keeps the shape", () => {
  const accessShape = ["ya29", "madeUpValue"].join("."); // built here so no scanner reads a key-shaped literal
  const reply = {
    access_token: "made-up-access",
    nextPageToken: "made-up-page",
    snippet: "made-up message text",
    note: `reach reader@example.org with ${accessShape}`,
    historyId: "123",
    pushEndpoint: "https://push.example.org/hook",
    message: { data: Buffer.from(JSON.stringify({ emailAddress: "reader@example.org", historyId: "9" })).toString("base64") },
    other: { data: Buffer.from("plain text body").toString("base64") },
  };
  const out = redact(reply);
  assert.equal(out.access_token, MARK.token);
  assert.equal(out.nextPageToken, MARK.token);
  assert.equal(out.snippet, MARK.text);
  assert.equal(out.note, `reach ${MARK.email} with ${MARK.token}`);
  assert.equal(out.historyId, "123");
  assert.equal(out.pushEndpoint, `https://${MARK.url}`);
  assert.deepEqual(JSON.parse(Buffer.from(out.message.data, "base64").toString()), { emailAddress: MARK.email, historyId: "9" });
  assert.equal(out.other.data, MARK.text);
  assert.deepEqual(redact(out), out);
});
