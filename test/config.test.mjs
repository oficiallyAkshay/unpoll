import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { composeConfig, loadSource, readConfigFile } from "../src/config/index.mjs";
import { DEFAULTS, SCHEMA_VERSION } from "../src/contract/index.mjs";
import { scratch } from "./e2e/helpers.mjs";

const BASE = { stateDir: "/tmp/unpoll-test-state" };

function configError(fn) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.code, "config");
    return err;
  }
  assert.fail("expected a config error");
}

test("defaults fill in everything except the state folder", () => {
  const config = composeConfig({ file: BASE });
  assert.equal(config.stateDir, BASE.stateDir);
  assert.deepEqual([config.host, config.port, config.path], [DEFAULTS.host, DEFAULTS.port, DEFAULTS.path]);
  assert.equal(config.bodyLimitBytes, DEFAULTS.bodyLimitBytes);
  assert.deepEqual(config.backoff, DEFAULTS.backoff);
  assert.deepEqual(config.sources, []);
  assert.ok(config.pollIntervalMs > 0 && config.maxAttempts >= 1 && config.jitter >= 0);
  assert.ok(Object.isFrozen(config));
});

test("the per-address cap defaults to 20 events in 10 minutes, and the environment can set or turn it off", () => {
  const config = composeConfig({ file: BASE });
  assert.deepEqual([config.senderLimit, config.senderWindowMs], [20, 600000]);
  const env = { UNPOLL_SENDER_LIMIT: "0", UNPOLL_SENDER_WINDOW_MS: "60000" };
  assert.deepEqual([composeConfig({ file: BASE, env }).senderLimit, composeConfig({ file: BASE, env }).senderWindowMs], [0, 60000]);
  assert.deepEqual(configError(() => composeConfig({ file: { ...BASE, senderLimit: -1 } })).issues, [
    { path: "senderLimit", message: "must be a whole number from 0 up" },
  ]);
});

test("the state folder is required", () => {
  const { message } = configError(() => composeConfig({}));
  assert.match(message, /state folder\) is required: pass --state-dir or set UNPOLL_STATE_DIR/);
});

test("later layers win: file, then environment, then flags", () => {
  const file = { ...BASE, port: 1111, host: "0.0.0.0", maxAttempts: 4 };
  const env = { UNPOLL_PORT: "2222", UNPOLL_HOST: "127.0.0.2" };
  const flags = { port: 3333 };
  const config = composeConfig({ file, env, flags });
  assert.deepEqual([config.port, config.host, config.maxAttempts], [3333, "127.0.0.2", 4]);
  assert.equal(composeConfig({ file, env }).port, 2222);
  assert.equal(composeConfig({ file }).port, 1111);
});

test("environment values are read from their text form", () => {
  const env = {
    UNPOLL_STATE_DIR: "/tmp/from-env",
    UNPOLL_PORT: "9000",
    UNPOLL_PATH: "/hook",
    UNPOLL_BODY_LIMIT_BYTES: "1024",
    UNPOLL_POLL_INTERVAL_MS: "5000",
    UNPOLL_JITTER: "0.25",
    UNPOLL_MAX_ATTEMPTS: "3",
    OTHER: "ignored",
  };
  const config = composeConfig({ env });
  assert.deepEqual(
    [config.stateDir, config.port, config.path, config.bodyLimitBytes, config.pollIntervalMs, config.jitter, config.maxAttempts],
    ["/tmp/from-env", 9000, "/hook", 1024, 5000, 0.25, 3],
  );
  assert.equal(composeConfig({ file: BASE, env: { UNPOLL_PORT: "" } }).port, DEFAULTS.port);
});

test("every problem is reported together, with the field named", () => {
  const err = configError(() =>
    composeConfig({
      file: { stateDir: "", port: 70000, path: "push", jitter: 2, maxAttempts: 0, pollIntervalMs: -1, bodyLimitBytes: 1.5, host: 5 },
    }),
  );
  for (const field of ["stateDir", "port", "path", "jitter", "maxAttempts", "pollIntervalMs", "bodyLimitBytes", "host"]) {
    assert.ok(err.issues.some((i) => i.path === field), field);
  }
});

test("a number in the environment that is not a number is refused", () => {
  const err = configError(() => composeConfig({ file: BASE, env: { UNPOLL_PORT: "80x" } }));
  assert.equal(err.issues[0].path, "port");
});

test("a key nobody reads is refused, so a typo does not pass silently", () => {
  const err = configError(() => composeConfig({ file: { ...BASE, prot: 1 } }));
  assert.deepEqual(err.issues, [{ path: "prot", message: "is not a setting" }]);
});

test("backoff settings are checked as a whole", () => {
  assert.equal(composeConfig({ file: { ...BASE, backoff: { baseMs: 10, maxMs: 20 } } }).backoff.baseMs, 10);
  assert.equal(composeConfig({ file: { ...BASE, backoff: { baseMs: 10, maxMs: 20 } } }).backoff.factor, DEFAULTS.backoff.factor);
  configError(() => composeConfig({ file: { ...BASE, backoff: { baseMs: 100, maxMs: 10 } } }));
  configError(() => composeConfig({ file: { ...BASE, backoff: "fast" } }));
});

test("sources need a name, a unique instance and a module", () => {
  const ok = { name: "example-source", instance: "main", module: "./example.mjs", options: { x: 1 } };
  assert.deepEqual(composeConfig({ file: { ...BASE, sources: [ok] } }).sources, [ok]);
  assert.deepEqual(composeConfig({ file: { ...BASE, sources: [{ ...ok, options: undefined }] } }).sources[0].options, {});
  configError(() => composeConfig({ file: { ...BASE, sources: [ok, ok] } }));
  configError(() => composeConfig({ file: { ...BASE, sources: [{ name: "x" }] } }));
  configError(() => composeConfig({ file: { ...BASE, sources: "all" } }));
  configError(() => composeConfig({ file: { ...BASE, sources: [{ ...ok, extra: 1 }] } }));
});

test("a source entry may set its own pollIntervalMs, a whole number from 1 up", () => {
  const ok = { name: "example-source", instance: "main", module: "./example.mjs", pollIntervalMs: 1000 };
  assert.equal(composeConfig({ file: { ...BASE, sources: [ok] } }).sources[0].pollIntervalMs, 1000);
  for (const bad of [0, 1.5, "1000"]) {
    assert.deepEqual(configError(() => composeConfig({ file: { ...BASE, sources: [{ ...ok, pollIntervalMs: bad }] } })).issues, [
      { path: "sources[0].pollIntervalMs", message: "must be a whole number from 1 up" },
    ]);
  }
});

test("readConfigFile reads JSON and reports a missing or broken file as a config error", async (t) => {
  const dir = await scratch(t);
  await writeFile(join(dir, "ok.json"), JSON.stringify(BASE));
  await writeFile(join(dir, "bad.json"), "{ nope");
  await writeFile(join(dir, "list.json"), "[]");
  assert.deepEqual(await readConfigFile(join(dir, "ok.json")), BASE);
  for (const name of ["bad.json", "list.json", "missing.json"]) {
    await assert.rejects(readConfigFile(join(dir, name)), { code: "config" });
  }
});

async function writeSource(dir, name, body) {
  const path = join(dir, name);
  await writeFile(path, body);
  return path;
}

test("loadSource imports a source, checks its version and gives it its options", async (t) => {
  const dir = await scratch(t);
  const path = await writeSource(
    dir,
    "good.mjs",
    `export const apiVersion = ${SCHEMA_VERSION};
     export const name = "good";
     export function create(options) { return { name: "good", poll: async () => ({}), toEvent: () => ({}), options }; }`,
  );
  const source = await loadSource({ name: "good", instance: "main", module: path, options: { x: 1 } });
  assert.deepEqual([source.name, source.options], ["good", { x: 1 }]);
  const byUrl = await loadSource({ name: "good", instance: "main", module: pathToFileURL(path).href });
  assert.deepEqual(byUrl.options, {});
});

test("loadSource resolves a relative module against the base folder", async (t) => {
  const dir = await scratch(t);
  await writeSource(dir, "rel.mjs", `export const apiVersion = ${SCHEMA_VERSION}; export const create = () => ({ name: "rel" });`);
  assert.equal((await loadSource({ name: "rel", instance: "i", module: "./rel.mjs" }, { baseDir: dir })).name, "rel");
});

test("loadSource refuses a source built for another version, naming both", async (t) => {
  const dir = await scratch(t);
  for (const version of [SCHEMA_VERSION + 1, SCHEMA_VERSION - 1, `"1"`, "undefined"]) {
    const path = await writeSource(dir, `v-${String(version).replace(/\W/g, "")}.mjs`, `export const apiVersion = ${version}; export const create = () => ({});`);
    const err = await loadSource({ name: "s", instance: "i", module: path }).catch((e) => e);
    assert.equal(err.code, "config", String(version));
    assert.match(err.message, new RegExp(`speaks version ${SCHEMA_VERSION}`));
  }
});

test("loadSource refuses a module without create, one that will not load, and one whose create throws", async (t) => {
  const dir = await scratch(t);
  const noCreate = await writeSource(dir, "nocreate.mjs", `export const apiVersion = ${SCHEMA_VERSION};`);
  const broken = await writeSource(dir, "broken.mjs", `export const = ;`);
  const throws = await writeSource(dir, "throws.mjs", `export const apiVersion = ${SCHEMA_VERSION}; export const create = () => { throw new Error("no key"); };`);
  for (const [module, pattern] of [[noCreate, /create/], [broken, /could not be loaded/], [throws, /no key/], [join(dir, "absent.mjs"), /could not be loaded/]]) {
    const err = await loadSource({ name: "s", instance: "i", module }).catch((e) => e);
    assert.equal(err.code, "config");
    assert.match(err.message, pattern);
  }
});

test("loadSource hands the log function to create() as options.log, beside the file's options", async (t) => {
  const dir = await scratch(t);
  const path = await writeSource(dir, "logged.mjs", `export const apiVersion = ${SCHEMA_VERSION}; export const create = (options) => ({ name: "logged", options });`);
  const log = () => {};
  const source = await loadSource({ name: "logged", instance: "i", module: path, options: { x: 1 } }, { log });
  assert.equal(source.options.log, log);
  assert.equal(source.options.x, 1);
});
