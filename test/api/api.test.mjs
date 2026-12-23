import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as main from "unpoll";
import * as contract from "unpoll/contract";
import * as testing from "unpoll/testing";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

test("the export map names exactly four entry points", () => {
  assert.deepEqual(Object.keys(pkg.exports), [".", "./contract", "./testing", "./auth"]);
});

test("the main entry exports exactly the embedding surface", () => {
  assert.deepEqual(Object.keys(main).sort(), [
    "atomicWrite",
    "composeConfig",
    "createAlerts",
    "createCommandSink",
    "createDelivery",
    "createFileStore",
    "createMemoryStore",
    "installShutdown",
    "loadSource",
    "parseCommand",
    "readConfigFile",
    "runCli",
    "startUnpoll",
  ]);
  for (const name of Object.keys(main)) assert.equal(typeof main[name], "function", name);
});

test("the contract entry exports exactly the constants and the two validators", () => {
  assert.deepEqual(Object.keys(contract).sort(), [
    "ALERT_CODES",
    "DEFAULTS",
    "ENVELOPE_FIELDS",
    "ERROR_CODES",
    "EXIT_CODES",
    "HOST_HOOKS",
    "LOG_LEVELS",
    "OLD_INPUT_NAMES",
    "REPLY_STATUSES",
    "SCHEMA_VERSION",
    "sourceUri",
    "validateEvent",
    "validateReply",
  ]);
  assert.equal(contract.SCHEMA_VERSION, 1);
  assert.equal(typeof contract.validateEvent, "function");
  assert.equal(typeof contract.validateReply, "function");
});

test("the testing entry exports exactly the fakes and the kit", () => {
  assert.deepEqual(Object.keys(testing).sort(), [
    "createFakeAtomicWrite",
    "createFakeClock",
    "createFakeHost",
    "createFakeRandom",
    "makeEvent",
    "runKit",
  ]);
});

test("the manifest carries the release fields", () => {
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.repository?.url, "git+https://github.com/oficiallyAkshay/unpoll.git");
  assert.equal(pkg.publishConfig?.provenance, true);
  assert.ok(pkg.files.includes("src") && pkg.files.includes("LICENSE"));
});
