import { access, constants } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { classifySource } from "../contract/spec.mjs";
import { loadSource } from "../config/index.mjs";
import { EXIT_CODES } from "../contract/spec.mjs";
import { parseCommand } from "../delivery/index.mjs";
import { liveLockHolder } from "../lock/index.mjs";
import { LOCK_NAME } from "../run/index.mjs";
import { readValue } from "../state/index.mjs";

async function canExecute(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Is the program there? A name with a separator is a path; a bare name is
// searched for in PATH.
async function findProgram(program, env) {
  if (program.includes("/")) return (await canExecute(program)) ? program : null;
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    if (await canExecute(join(dir, program))) return join(dir, program);
  }
  return null;
}

// The nearest folder that exists, from the state folder upward: that is the one
// whose permissions decide whether the state folder can be made.
async function nearestExisting(path) {
  for (let dir = path; ; dir = dirname(dir)) {
    try {
      await access(dir);
      return dir;
    } catch {
      if (dirname(dir) === dir) return dir;
    }
  }
}

// Reads only. It never opens the state (opening sweeps files a running process
// may be writing), never polls a source and never delivers. Each check is
// { name, ok, detail, code }; code is the exit code the failure stands for.
// The result's code is that of the first failed check, or 0.
export async function runDoctor({ config, command, alertCommand, token, env = process.env, baseDir, load = loadSource }) {
  const checks = [];
  const check = (name, ok, detail, code = EXIT_CODES.failure) => checks.push({ name, ok, detail, code });

  if (config.sources.length === 0) {
    check("config", false, `no source is set, so a run would do nothing (state in ${config.stateDir})`, EXIT_CODES.config);
  } else {
    check("config", true, `${config.sources.length} source(s), state in ${config.stateDir}`, EXIT_CODES.config);
  }

  const writable = await nearestExisting(config.stateDir);
  try {
    await access(writable, constants.W_OK);
    check("state folder", true, writable === config.stateDir ? "exists and can be written" : "can be created");
  } catch {
    check("state folder", false, `${writable} cannot be written`);
  }

  for (const [name, text] of [
    ["deliver command", command],
    ["alert command", alertCommand],
  ]) {
    if (text === undefined) {
      if (name === "deliver command") check(name, false, "none is set", EXIT_CODES.config);
      continue;
    }
    try {
      const argv = typeof text === "string" ? parseCommand(text) : text;
      const found = await findProgram(argv[0], env);
      check(name, found !== null, found ? `${argv[0]} found` : `${argv[0]} was not found or cannot be run`, EXIT_CODES.config);
    } catch (err) {
      check(name, false, err.message, EXIT_CODES.config);
    }
  }

  let takesPushes = false;
  for (const entry of config.sources) {
    try {
      const kinds = classifySource(await load(entry, { baseDir }));
      takesPushes ||= kinds.push;
      const how = [kinds.poll && "polls", kinds.cursor && "reads a cursor feed", kinds.push && "takes pushes"].filter(Boolean).join(" and ");
      check(`source ${entry.name}`, !kinds.problem, kinds.problem ?? how, EXIT_CODES.config);
    } catch (err) {
      check(`source ${entry.name}`, false, err.message, EXIT_CODES.config);
    }
  }
  if (takesPushes) check("push token", Boolean(token), token ? "is set" : "a source takes pushes and no token is set", EXIT_CODES.config);

  const holder = await liveLockHolder(join(config.stateDir, LOCK_NAME));
  check("process", true, holder ? `running as ${holder}` : "not running");

  let report = null;
  let unreadable = false;
  try {
    report = await readValue(config.stateDir, "health", "status");
  } catch {
    unreadable = true;
  }
  if (unreadable) {
    check("health", false, "the saved report cannot be read");
  } else if (report === null) {
    check("health", true, "no report saved yet");
  } else {
    // A run that stopped for a person saved the exit code it ended with.
    let code = report.status === "unhealthy" ? EXIT_CODES.unhealthy : EXIT_CODES.failure;
    if (report.status === "stopped" && Object.values(EXIT_CODES).includes(report.code)) code = report.code;
    const reasons = Array.isArray(report.reasons) && report.reasons.length ? ` (${report.reasons.join("; ")})` : "";
    check("health", report.status === "ok", `${report.status} at ${report.checkedAt}${reasons}`, code);
  }

  const firstFailure = checks.find((c) => !c.ok);
  return { checks, code: firstFailure ? firstFailure.code : EXIT_CODES.ok };
}

export const formatChecks = (checks) => checks.map((c) => `${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`).join("\n");
