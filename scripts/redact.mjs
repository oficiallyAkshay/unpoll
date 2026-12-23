#!/usr/bin/env node
// Redacts a recorded Google reply before it is saved as a test fixture.
// Removes every token, address and piece of message text, and keeps the shape:
// key names, ids, numbers, timestamps and states stay, so a test can still read the reply.
//
//   node scripts/redact.mjs <reply.json> <fixture.json>
//
// Pub/Sub message data is base64. When it decodes to JSON (a Gmail push body), the JSON is
// redacted and encoded again; any other data is replaced whole.
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const MARK = Object.freeze({ token: "<redacted:token>", email: "<redacted:email>", text: "<redacted:text>", url: "<redacted:url>" });

// Keys whose value is a credential or an opaque handle: replaced whole.
const TOKEN_KEYS = new Set([
  "access_token", "refresh_token", "id_token", "token", "client_secret", "code", "code_verifier",
  "authorization", "nextPageToken", "nextSyncToken", "syncToken", "pageToken", "ackId", "resourceUri", "etag",
]);

// Keys whose value is written by a person: replaced whole.
const TEXT_KEYS = new Set(["snippet", "raw", "subject", "summary", "description", "location", "displayName", "value"]);

// Keys whose value is an address a stranger could reach: replaced, all but the scheme.
const URL_KEYS = new Set(["pushEndpoint", "address", "htmlLink", "hangoutLink"]);

// Credential shapes found anywhere in a string, whatever its key.
export const TOKEN_PATTERNS = Object.freeze([
  /ya29\.[\w.-]+/g, // OAuth access token
  /1\/\/[\w-]{20,}/g, // OAuth refresh token
  /GOCSPX-[\w-]+/g, // OAuth client secret
  /AIza[\w-]{35}/g, // API key
  /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g, // JSON web token
  /4\/0[\w-]{20,}/g, // OAuth authorization code
]);
export const EMAIL_PATTERN = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

function redactString(s) {
  let out = s;
  for (const re of TOKEN_PATTERNS) out = out.replace(re, MARK.token);
  return out.replace(EMAIL_PATTERN, MARK.email);
}

function redactData(b64) {
  try {
    const parsed = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    if (parsed && typeof parsed === "object") return Buffer.from(JSON.stringify(redact(parsed))).toString("base64");
  } catch {
    // Not JSON: message text, removed whole below.
  }
  return MARK.text;
}

export function redact(value, key = "") {
  if (Array.isArray(value)) return value.map((v) => redact(v, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  if (typeof value !== "string" || value.startsWith("<redacted:")) return value;
  if (TOKEN_KEYS.has(key)) return MARK.token;
  if (TEXT_KEYS.has(key)) return MARK.text;
  if (URL_KEYS.has(key)) return value.replace(/^(\w+:\/\/)?.*$/, (_, scheme = "") => `${scheme}${MARK.url}`);
  if (key === "data") return redactData(value);
  return redactString(value);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) {
    process.stderr.write("usage: node scripts/redact.mjs <reply.json> <fixture.json>\n");
    process.exit(2);
  }
  const reply = JSON.parse(await readFile(from, "utf8"));
  await writeFile(to, `${JSON.stringify(redact(reply), null, 2)}\n`);
}
