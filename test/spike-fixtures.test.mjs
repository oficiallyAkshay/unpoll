import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { EMAIL_PATTERN, MARK, TOKEN_PATTERNS, redact } from "../scripts/redact.mjs";

const DIR = new URL("./fixtures/google/", import.meta.url);
const names = (await readdir(DIR)).filter((n) => n.endsWith(".json")).sort();
const fixtures = await Promise.all(names.map(async (name) => ({ name, text: await readFile(new URL(name, DIR), "utf8") })));

// Each Pub/Sub data field decoded, so a value hidden in base64 is scanned too.
function decodedData(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => decodedData(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "data" && typeof v === "string") out.push(Buffer.from(v, "base64").toString("utf8"));
      else decodedData(v, out);
    }
  }
  return out;
}

test("the spike recorded fixtures", () => {
  assert.ok(names.length >= 8, `found ${names.length} fixtures`);
});

for (const { name, text } of fixtures) {
  test(`${name} holds no token, address or message text`, () => {
    const json = JSON.parse(text);
    const scanned = [text, ...decodedData(json)].join("\n");
    for (const re of [...TOKEN_PATTERNS, EMAIL_PATTERN]) {
      assert.doesNotMatch(scanned, new RegExp(re.source), `${name} matches ${re}`);
    }
    assert.deepEqual(redact(json), json, `${name} changes when redacted again: a value is not redacted`);
  });
}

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
