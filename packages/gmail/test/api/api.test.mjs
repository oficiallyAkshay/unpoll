// Snapshot of the public API: what `import "unpoll-gmail"` exposes. A change here is a
// change users can see, so it needs the matching version bump.
import test from "node:test";
import assert from "node:assert/strict";
import * as api from "../../src/index.mjs";
import pkg from "../../package.json" with { type: "json" };

const SETTINGS = {
  account: "me",
  audience: "https://example.org/push",
  serviceAccountEmail: ["push", "example.org"].join("@"),
  verifier: { verifyIdToken: async () => ({}) },
  client: {},
};

test("the package exposes only the root entry point", () => {
  assert.deepEqual(pkg.exports, { ".": "./src/index.mjs" });
});

test("the module exports exactly these names, with these kinds", () => {
  const shape = Object.fromEntries(Object.keys(api).sort().map((k) => [k, typeof api[k]]));
  assert.deepEqual(shape, {
    ACCEPT_FILTERS: "object",
    DEFAULT_ACCEPT_FILTER: "string",
    apiVersion: "number",
    create: "function",
    createGmailClient: "function",
    messageToInput: "function",
  });
  assert.equal(api.apiVersion, 1);
  assert.deepEqual([...api.ACCEPT_FILTERS], ["strict", "keep-everything"]);
  assert.equal(api.DEFAULT_ACCEPT_FILTER, "strict");
});

test("create() returns a source with exactly these members", () => {
  const source = api.create(SETTINGS);
  const shape = Object.fromEntries(Object.keys(source).sort().map((k) => [k, typeof source[k]]));
  assert.deepEqual(shape, {
    name: "string",
    parse: "function",
    readAfter: "function",
    renewWatch: "function",
    startCursor: "function",
    toInputs: "function",
    verify: "function",
  });
  assert.equal(source.name, "gmail");
});
