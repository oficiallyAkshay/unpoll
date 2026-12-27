import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { generateDts, generateSchema } from "../src/contract/generate.mjs";
import {
  DEFAULTS,
  ENVELOPE_FIELDS,
  ERROR_CODES,
  EXIT_CODES,
  HOST_HOOKS,
  LOG_LEVELS,
  REPLY_STATUSES,
  SCHEMA_VERSION,
  sourceUri,
  validateEvent,
  validateReply,
} from "../src/contract/index.mjs";
import { ALERT_CODES } from "../src/contract/spec.mjs";

const committed = (name) =>
  readFile(new URL(`../src/contract/generated/${name}`, import.meta.url), "utf8");

const validEvent = () => ({
  specversion: "1.0",
  id: "evt-1",
  source: "unpoll://example-source/main/account-1",
  type: "created",
  subject: "inbox",
  time: "2026-01-01T00:00:00.000Z",
  datacontenttype: "application/json",
  dataschema: "urn:example:change",
  data: { n: 1 },
  sequence: 0,
  recordedtime: "2026-01-01T00:00:01+02:00",
  dedupkey: "example-source:main:1",
  untrusted: true,
  instance: "main",
  account: "account-1",
  truncated: false,
});

test("the committed type declarations match the generator byte for byte", async () => {
  assert.equal(await committed("contract.d.ts"), generateDts());
});

test("the committed schema matches the generator byte for byte", async () => {
  assert.equal(await committed("event.schema.json"), generateSchema());
});

test("the generated folder holds only the two generated files", async () => {
  const names = await readdir(new URL("../src/contract/generated/", import.meta.url));
  assert.deepEqual(names.sort(), ["contract.d.ts", "event.schema.json"]);
});

test("the envelope carries exactly the sixteen listed fields in order", () => {
  assert.deepEqual(
    ENVELOPE_FIELDS.map((f) => f.name),
    [
      "specversion", "id", "source", "type", "subject", "time", "datacontenttype", "dataschema", "data",
      "sequence", "recordedtime", "dedupkey", "untrusted", "instance", "account", "truncated",
    ],
  );
  assert.equal(SCHEMA_VERSION, 1);
});

test("extensions are lowercase, at most 20 letters or digits, and a string, an integer or a boolean", () => {
  const attributes = ["specversion", "id", "source", "type", "subject", "time", "datacontenttype", "dataschema", "data"];
  const extensions = ENVELOPE_FIELDS.filter((f) => !attributes.includes(f.name));
  assert.equal(extensions.length, 7);
  for (const { name, type } of extensions) {
    assert.match(name, /^[a-z0-9]{1,20}$/);
    assert.ok(["string", "integer", "boolean", "time"].includes(type), `${name} is ${type}`);
  }
});

test("the source URI is built from adapter, instance and account, each escaped", () => {
  assert.equal(sourceUri("gmail", "main", "a@b.c"), "unpoll://gmail/main/a%40b.c");
  assert.equal(new URL(sourceUri("x/y", "m n", "z")).pathname, "/m%20n/z");
});

// The alert codes a source text raises as a literal: alert("x"), alert({ code: "x" }),
// raise({ code: "x" }). A code held in a variable is not seen here.
const RAISED = /\b(?:alert|raise)(?:\?\.)?\(\s*(?:\{[^{}]*?\bcode:\s*)?(["'`])([^"'`]*)\1/g;
const unlisted = (source) => [...source.matchAll(RAISED)].map((m) => m[2]).filter((code) => !ALERT_CODES.includes(code));

test("source raises only listed alert codes", async () => {
  const root = new URL("../src/", import.meta.url);
  let seen = 0;
  for (const rel of await readdir(root, { recursive: true })) {
    if (!rel.endsWith(".mjs")) continue;
    const source = await readFile(new URL(rel, root), "utf8");
    seen += [...source.matchAll(RAISED)].length;
    assert.deepEqual(unlisted(source), [], rel);
  }
  assert.ok(seen >= 4, `the scan found ${seen} raised codes`);
  // The codes held in variables: the health levels and the two refused starts.
  for (const code of ["degraded", "unhealthy", "recovered", "config", "locked"]) assert.ok(ALERT_CODES.includes(code), code);
});

test("the scan finds an unlisted code in each way of writing a raise", () => {
  for (const planted of [
    'alert("made-up", text)',
    "alert('made-up', text)",
    "alert(`made-up`, text)",
    'host.alert({ code: "made-up", message })',
    'host?.alert?.({ code: "made-up" })',
    'alerts.raise({ message: "m", code: "made-up" })',
    'alert(\n  "made-up",\n)',
  ]) {
    assert.deepEqual(unlisted(planted), ["made-up"], planted);
  }
});

test("the retry and jitter defaults live in the contract", () => {
  assert.deepEqual([DEFAULTS.maxAttempts, DEFAULTS.jitter], [14, 0.1]);
});

test("Alert.code is exactly the contract's alert codes", async () => {
  const union = ALERT_CODES.map((code) => JSON.stringify(code)).join(" | ");
  assert.ok((await committed("contract.d.ts")).includes(`export type AlertCode = ${union};`));
  for (const code of ["state-write-failed", "damaged", "degraded", "quarantined", "recovered"]) assert.ok(ALERT_CODES.includes(code), code);
  assert.match(await committed("contract.d.ts"), /code: AlertCode;/);
});

test("the schema requires every envelope field and allows no others", () => {
  const schema = JSON.parse(generateSchema());
  assert.deepEqual(schema.required, ENVELOPE_FIELDS.map((f) => f.name));
  assert.deepEqual(Object.keys(schema.properties), schema.required);
  assert.equal(schema.additionalProperties, false);
});

test("exit codes are exactly 0 to 7, each used once", () => {
  assert.deepEqual(Object.values(EXIT_CODES).sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(EXIT_CODES.ok, 0);
});

test("error codes, reply statuses and log levels have no repeats", () => {
  for (const list of [ERROR_CODES, REPLY_STATUSES, LOG_LEVELS]) {
    assert.equal(new Set(list).size, list.length);
  }
  assert.deepEqual([...REPLY_STATUSES], ["delivered", "retry", "permanent"]);
  assert.deepEqual([...HOST_HOOKS], ["deliver", "alert", "log"]);
});

test("defaults give a loopback address, a path and a 64 KB body cap", () => {
  assert.equal(DEFAULTS.host, "127.0.0.1");
  assert.equal(DEFAULTS.path, "/push");
  assert.equal(DEFAULTS.bodyLimitBytes, 65536);
  assert.ok(DEFAULTS.backoff.baseMs > 0 && DEFAULTS.backoff.maxMs >= DEFAULTS.backoff.baseMs);
});

test("validateEvent accepts a full envelope and returns the same object", () => {
  const event = validEvent();
  const result = validateEvent(event);
  assert.equal(result.ok, true);
  assert.equal(result.value, event);
});

test("validateEvent accepts any present value as data", () => {
  for (const data of [null, 0, false, "", [], { a: [1] }]) {
    assert.equal(validateEvent({ ...validEvent(), data }).ok, true);
  }
});

test("validateEvent names every missing field", () => {
  for (const { name } of ENVELOPE_FIELDS) {
    const event = validEvent();
    delete event[name];
    const result = validateEvent(event);
    assert.equal(result.ok, false, name);
    assert.deepEqual(result.issues, [{ path: name, message: "is required" }]);
  }
});

test("validateEvent rejects a wrong value for every field type", () => {
  const bad = {
    version: [1, "1", "2.0"],
    mediatype: ["text/plain", "", null],
    uri: ["example.item", "", 5],
    string: ["", 5, null],
    integer: [-1, 1.5, "0"],
    time: ["yesterday", "2026-01-01T00:00:00", "2026-13-45T00:00:00Z"],
    boolean: ["yes", 0],
    any: [undefined],
  };
  for (const { name, type } of ENVELOPE_FIELDS) {
    for (const value of bad[type]) {
      const result = validateEvent({ ...validEvent(), [name]: value });
      assert.equal(result.ok, false, `${name} = ${String(value)}`);
      assert.equal(result.issues[0].path, name);
    }
  }
});

test("validateEvent rejects unknown fields and non-objects", () => {
  const extra = validateEvent({ ...validEvent(), surprise: 1 });
  assert.deepEqual(extra.issues, [{ path: "surprise", message: "is not allowed" }]);
  for (const value of [null, [], "x", 3, undefined]) {
    const result = validateEvent(value);
    assert.equal(result.ok, false);
    assert.deepEqual(result.issues, [{ path: "$", message: "must be an object" }]);
  }
});

test("validateEvent reports all problems at once", () => {
  const result = validateEvent({ ...validEvent(), sequence: -1, truncated: "no" });
  assert.deepEqual(result.issues.map((i) => i.path), ["sequence", "truncated"]);
});

test("validateReply accepts the three replies", () => {
  for (const reply of [
    { status: "delivered" },
    { status: "retry" },
    { status: "retry", retryAfterMs: 0, reason: "busy" },
    { status: "permanent", reason: "rejected" },
  ]) {
    const result = validateReply(reply);
    assert.equal(result.ok, true, JSON.stringify(reply));
    assert.equal(result.value, reply);
  }
});

test("validateReply rejects what a host could return by mistake", () => {
  for (const reply of [
    undefined, null, "delivered", [], {},
    { status: "ok" },
    { status: "delivered", retryAfterMs: 5 },
    { status: "retry", retryAfterMs: -1 },
    { status: "retry", retryAfterMs: 1.5 },
    { status: "permanent", reason: 7 },
    { status: "delivered", extra: true },
  ]) {
    assert.equal(validateReply(reply).ok, false, JSON.stringify(reply));
  }
});

test("contract and testing code never import the shell", async () => {
  for (const dir of ["../src/contract/", "../src/testing/"]) {
    const root = new URL(dir, import.meta.url);
    for (const rel of await readdir(root, { recursive: true })) {
      if (!rel.endsWith(".mjs")) continue;
      const source = await readFile(new URL(rel, root), "utf8");
      assert.doesNotMatch(source, /from\s+["'][^"']*shell/, rel);
    }
  }
});
