import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPipeline } from "../src/pipeline/index.mjs";
import { openState } from "../src/state/index.mjs";
import { createFakeClock, createFakeHost, createFakeRandom, makeEvent } from "../src/testing/index.mjs";
import { join } from "node:path";
import { scratch } from "./e2e/helpers.mjs";

const load = async (url) => JSON.parse(await readFile(new URL(url, import.meta.url), "utf8"));
const official = await load("./fixtures/cloudevents-1.0.2.schema.json");
const own = await load("../src/contract/generated/event.schema.json");

// A small JSON Schema checker for the keywords the two schemas use (the package
// takes no dependencies). It returns a list of problems; an empty list is valid.
const TYPES = {
  string: (x) => typeof x === "string",
  integer: (x) => Number.isInteger(x),
  number: (x) => typeof x === "number",
  boolean: (x) => typeof x === "boolean",
  null: (x) => x === null,
  array: Array.isArray,
  object: (x) => x !== null && typeof x === "object" && !Array.isArray(x),
};
const FORMATS = {
  uri: (x) => URL.canParse(x),
  "uri-reference": (x) => typeof x === "string" && !/\s/.test(x),
  "date-time": (x) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(x) && !Number.isNaN(Date.parse(x)),
};

function check(schema, value, root = schema, at = "$") {
  if (schema.$ref) {
    const target = schema.$ref.replace("#/", "").split("/").reduce((node, key) => node[key], root);
    return check(target, value, root, at);
  }
  const problems = [];
  if ("const" in schema && value !== schema.const) problems.push(`${at} must be ${JSON.stringify(schema.const)}`);
  if (schema.type) {
    const names = [].concat(schema.type);
    if (!names.some((n) => TYPES[n](value))) problems.push(`${at} must be ${names.join(" or ")}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) problems.push(`${at} is too short`);
    if (schema.format && !FORMATS[schema.format](value)) problems.push(`${at} is not a ${schema.format}`);
  }
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) problems.push(`${at} is below ${schema.minimum}`);
  if (TYPES.object(value)) {
    for (const key of schema.required ?? []) if (!(key in value)) problems.push(`${at}.${key} is required`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in value) problems.push(...check(sub, value[key], root, `${at}.${key}`));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!(key in (schema.properties ?? {}))) problems.push(`${at}.${key} is not allowed`);
    }
  }
  return problems;
}

// What the pipeline makes from an adapter's inputs: a real event, not a hand-made one.
async function realEvents(t) {
  const dir = await scratch(t);
  const pipeline = createPipeline({ state: await openState(join(dir, "state")), host: createFakeHost(), clock: createFakeClock(), random: createFakeRandom() });
  const input = { adapter: "gmail", instance: "main", account: "a@example.com", subject: "inbox", type: "created", dedupkey: "k1", time: "2026-01-01T00:00:00.000Z", dataschema: "https://example.com/schema/message.json", data: { id: "m1" } };
  return [(await pipeline.accept(input)).event, (await pipeline.accept({ ...input, dedupkey: "k2", data: null })).event];
}

test("a sample event is valid against the official CloudEvents 1.0 JSON Schema and unpoll's own", () => {
  const event = makeEvent();
  assert.deepEqual(check(official, event), []);
  assert.deepEqual(check(own, event), []);
});

test("an event made by the pipeline is valid against both schemas", async (t) => {
  for (const event of await realEvents(t)) {
    assert.deepEqual(check(official, event), []);
    assert.deepEqual(check(own, event), []);
    assert.equal(event.specversion, "1.0");
    assert.equal("v" in event, false);
  }
});

test("the checker finds what the official schema forbids, so a pass means something", () => {
  for (const [name, bad] of [
    ["type", { type: 5 }],
    ["source", { source: "" }],
    ["dataschema", { dataschema: "example.item" }],
    ["time", { time: "yesterday" }],
  ]) {
    assert.notDeepEqual(check(official, makeEvent(bad)), [], name);
  }
  const missing = makeEvent();
  delete missing.specversion;
  assert.deepEqual(check(official, missing), ["$.specversion is required"]);
});

test("unpoll's own schema refuses the old names and an object extension", () => {
  assert.deepEqual(check(own, { ...makeEvent(), kind: "created" }), ["$.kind is not allowed"]);
  assert.deepEqual(check(own, { ...makeEvent(), meta: {} }), ["$.meta is not allowed"]);
  assert.notDeepEqual(check(own, makeEvent({ specversion: "0.3" })), []);
});

test("every extension in an event is a string, an integer or a boolean", async (t) => {
  const attributes = Object.keys(official.properties);
  for (const event of await realEvents(t)) {
    for (const [name, value] of Object.entries(event)) {
      if (attributes.includes(name)) continue;
      assert.match(name, /^[a-z0-9]{1,20}$/);
      assert.ok(["string", "boolean"].includes(typeof value) || Number.isInteger(value), name);
    }
  }
});
