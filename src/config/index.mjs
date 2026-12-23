import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULTS, SCHEMA_VERSION } from "../contract/spec.mjs";
import { describeIssues } from "../contract/validate.mjs";
import { isValidBackoff } from "../ports/backoff.mjs";
import { SETTING_ENV } from "../ports/env-names.mjs";
import { codedError } from "../shell/read-body.mjs";

const SETTING_DEFAULTS = Object.freeze({
  host: DEFAULTS.host,
  port: DEFAULTS.port,
  path: DEFAULTS.path,
  bodyLimitBytes: DEFAULTS.bodyLimitBytes,
  pollIntervalMs: DEFAULTS.pollIntervalMs,
  jitter: DEFAULTS.jitter,
  maxAttempts: DEFAULTS.maxAttempts,
  senderLimit: DEFAULTS.senderLimit,
  senderWindowMs: DEFAULTS.senderWindowMs,
  backoff: DEFAULTS.backoff,
  sources: Object.freeze([]),
});

const int = (min, max = Number.MAX_SAFE_INTEGER) => ({
  ok: (x) => Number.isSafeInteger(x) && x >= min && x <= max,
  want: `a whole number from ${min}${max === Number.MAX_SAFE_INTEGER ? " up" : ` to ${max}`}`,
});

// name -> check; env is the variable that sets it as text (null: file only).
const SETTINGS = {
  stateDir: { ok: (x) => typeof x === "string" && x !== "", want: "a non-empty path", env: SETTING_ENV.stateDir },
  host: { ok: (x) => typeof x === "string" && x !== "", want: "a non-empty host", env: SETTING_ENV.host },
  port: { ...int(0, 65535), env: SETTING_ENV.port, number: true },
  path: { ok: (x) => typeof x === "string" && x.startsWith("/"), want: "a path starting with /", env: SETTING_ENV.path },
  bodyLimitBytes: { ...int(1), env: SETTING_ENV.bodyLimitBytes, number: true },
  pollIntervalMs: { ...int(1), env: SETTING_ENV.pollIntervalMs, number: true },
  jitter: { ok: (x) => typeof x === "number" && x >= 0 && x <= 1, want: "a number from 0 to 1", env: SETTING_ENV.jitter, number: true },
  maxAttempts: { ...int(1), env: SETTING_ENV.maxAttempts, number: true },
  senderLimit: { ...int(0), env: SETTING_ENV.senderLimit, number: true },
  senderWindowMs: { ...int(1), env: SETTING_ENV.senderWindowMs, number: true },
  backoff: { ok: () => true, want: "", env: null },
  sources: { ok: () => true, want: "", env: null },
};

const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const BACKOFF_KEYS = ["baseMs", "factor", "maxMs", "jitter"];
const SOURCE_KEYS = ["name", "instance", "module", "options", "pollIntervalMs"];

function configError(issues) {
  return Object.assign(codedError("config", `configuration is not valid: ${describeIssues(issues)}`), { issues });
}

function checkBackoff(value, issues) {
  if (!isRecord(value)) return issues.push({ path: "backoff", message: "must be an object" });
  for (const key of Object.keys(value)) {
    if (!BACKOFF_KEYS.includes(key)) issues.push({ path: `backoff.${key}`, message: "is not a setting" });
  }
  if (!isValidBackoff(value)) {
    issues.push({ path: "backoff", message: "needs baseMs above 0, factor 1 or more, maxMs at least baseMs, jitter from 0 to 1" });
  }
}

function checkSources(value, issues) {
  if (!Array.isArray(value)) return issues.push({ path: "sources", message: "must be a list" });
  const instances = new Set();
  value.forEach((source, i) => {
    const at = `sources[${i}]`;
    if (!isRecord(source)) return issues.push({ path: at, message: "must be an object" });
    for (const key of Object.keys(source)) {
      if (!SOURCE_KEYS.includes(key)) issues.push({ path: `${at}.${key}`, message: "is not a setting" });
    }
    for (const key of ["name", "instance", "module"]) {
      if (typeof source[key] !== "string" || source[key] === "") issues.push({ path: `${at}.${key}`, message: "must be a non-empty string" });
    }
    if (source.options !== undefined && !isRecord(source.options)) issues.push({ path: `${at}.options`, message: "must be an object" });
    if (source.pollIntervalMs !== undefined && !SETTINGS.pollIntervalMs.ok(source.pollIntervalMs)) {
      issues.push({ path: `${at}.pollIntervalMs`, message: `must be ${SETTINGS.pollIntervalMs.want}` });
    }
    if (instances.has(source.instance)) issues.push({ path: `${at}.instance`, message: "is used twice" });
    instances.add(source.instance);
  });
}

// Settings from four layers, later winning: the built-in defaults, the file, the
// environment (UNPOLL_*, as text), the flags. Throws a "config" error that lists
// every problem. The result is frozen.
export function composeConfig({ file = {}, env = {}, flags = {} } = {}) {
  const issues = [];
  const merged = { ...SETTING_DEFAULTS };

  for (const key of Object.keys(file)) {
    if (!(key in SETTINGS)) issues.push({ path: key, message: "is not a setting" });
  }
  Object.assign(merged, Object.fromEntries(Object.entries(file).filter(([key]) => key in SETTINGS)));

  for (const [key, spec] of Object.entries(SETTINGS)) {
    const text = spec.env ? env[spec.env] : undefined;
    if (text === undefined || text === "") continue;
    const value = spec.number ? Number(text) : text;
    if (spec.number && !Number.isFinite(value)) issues.push({ path: key, message: `must be ${spec.want}` });
    else merged[key] = value;
  }
  for (const key of Object.keys(flags)) {
    if (!(key in SETTINGS)) issues.push({ path: key, message: "is not a setting" });
    else if (flags[key] !== undefined) merged[key] = flags[key];
  }

  if (merged.stateDir === undefined) {
    issues.push({ path: "stateDir", message: `(the state folder) is required: pass --state-dir or set ${SETTINGS.stateDir.env}` });
  }
  for (const [key, spec] of Object.entries(SETTINGS)) {
    if (merged[key] !== undefined && !spec.ok(merged[key]) && !issues.some((i) => i.path === key)) {
      issues.push({ path: key, message: `must be ${spec.want}` });
    }
  }
  if (isRecord(merged.backoff)) merged.backoff = { ...DEFAULTS.backoff, ...merged.backoff };
  checkBackoff(merged.backoff, issues);
  checkSources(merged.sources, issues);
  if (issues.length) throw configError(issues);

  return Object.freeze({ ...merged, sources: merged.sources.map((s) => ({ ...s, options: s.options ?? {} })) });
}

// Read a JSON settings file. A missing or unreadable file is a config error.
export async function readConfigFile(path) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw codedError("config", `settings file ${path} could not be read: ${err.message}`);
  }
  if (!isRecord(parsed)) throw codedError("config", `settings file ${path} must hold one JSON object`);
  return parsed;
}

// A source polls (poll() with toEvent()), reads a cursor feed (startCursor()
// with readAfter()), takes pushes (parse() with toInputs()), or a read with
// pushes. problem says why a source cannot be used, or is null. Half a pair is a
// problem even beside a whole one: the source would run with that way off. Two
// ways to read are a problem too: they would share one instance.
export function classifySource(source) {
  const has = (name) => typeof source?.[name] === "function";
  const poll = has("poll") && has("toEvent");
  const cursor = has("startCursor") && has("readAfter");
  const push = has("parse") && has("toInputs");
  let problem = null;
  if (has("poll") !== has("toEvent")) problem = "poll() and toEvent() go together";
  else if (has("startCursor") !== has("readAfter")) problem = "startCursor() and readAfter() go together";
  else if (has("parse") !== has("toInputs")) problem = "parse() and toInputs() go together";
  else if (poll && cursor) problem = "it has both poll() and readAfter(); give one way to read";
  else if (!poll && !cursor && !push) problem = "it has neither poll() with toEvent(), startCursor() with readAfter(), nor parse() with toInputs()";
  return { poll, cursor, push, problem };
}

// A pushed input made whole: which source and which watch of it gave it.
export const completeInput = (adapter, instance, input) => ({ adapter, instance, ...input });

// Load the module a source entry names and build the source from it. The module
// exports apiVersion (which must equal the contract version this unpoll speaks)
// and create(options). A relative module path is taken from baseDir. A log
// function, when given, goes to create() as options.log, since a settings file
// holds no functions.
export async function loadSource(entry, { baseDir = process.cwd(), importModule = (url) => import(url), log } = {}) {
  const spec = entry.module;
  const url = spec.startsWith(".") || isAbsolute(spec) ? pathToFileURL(resolve(baseDir, spec)).href : spec;
  let mod;
  try {
    mod = await importModule(url);
  } catch (err) {
    throw codedError("config", `source ${entry.name} (${spec}) could not be loaded: ${err.message}`);
  }
  if (mod.apiVersion !== SCHEMA_VERSION) {
    throw codedError(
      "config",
      `source ${entry.name} was built for version ${String(mod.apiVersion)}, but this unpoll speaks version ${SCHEMA_VERSION}`,
    );
  }
  if (typeof mod.create !== "function") throw codedError("config", `source ${entry.name} does not export create()`);
  try {
    return await mod.create(log ? { ...entry.options, log } : (entry.options ?? {}));
  } catch (err) {
    throw codedError("config", `source ${entry.name} could not start: ${err.message}`);
  }
}
