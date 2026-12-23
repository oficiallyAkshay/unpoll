import { spawn as nodeSpawn } from "node:child_process";
import { SETTING_ENV_NAMES } from "../ports/env-names.mjs";

const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const OUTPUT_LIMIT = 65536;
const STDERR_TAIL = 300;

// Each command leads its own process group, so that what it starts dies with it.
// (Windows has no process groups: there only the command itself is killed.)
const GROUPS = process.platform !== "win32";

function killTree(child) {
  // A pid of 0 or 1 would signal far more than the command.
  if (GROUPS && child.pid > 1) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // The group is gone already, or this is not a real child.
    }
  }
  child.kill("SIGKILL");
}

// A group of its own no longer ends with unpoll's, so an exit of unpoll while a
// command runs (a forced stop) kills it here. One listener serves every command.
const running = new Set();
process.on("exit", () => running.forEach(killTree));

// The names a command needs to run, kept from unpoll's environment. A command
// reads outside content and often runs in an agent, so it gets no secret: not
// the push token, and none of a source's sign-in names (a refresh token, a client
// secret), whatever it is called. So the list says what is kept, never what is
// taken out: the system names, and the UNPOLL_ names unpoll itself defines.
const KEPT = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ", "SYSTEMROOT", "SystemRoot", ...SETTING_ENV_NAMES]);

function commandEnv(env) {
  const kept = {};
  for (const [name, value] of Object.entries(env)) {
    if (KEPT.has(name)) kept[name] = value;
  }
  return kept;
}

// Run a program with argv (no shell) and write `input` to its standard input.
// Resolves with { code, signal, stdout, stderr, timedOut, error } and never
// rejects: a program that cannot start, or is killed after timeoutMs, is a
// result too. After timeoutMs its whole process group is killed and the result
// does not wait for the pipes to close. Output beyond the limit is dropped. The
// program gets only the names commandEnv keeps from env.
export function runCommand({ argv, input, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, spawn = nodeSpawn, env = process.env }) {
  const passed = commandEnv(env);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let child;
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(child);
      resolve({ code: null, signal: null, stdout, stderr, timedOut, error: null, ...extra });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.destroy?.();
      finish({ signal: "SIGKILL" });
    }, timeoutMs);

    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: passed, shell: false, detached: GROUPS });
    } catch (error) {
      finish({ error });
      return;
    }
    running.add(child);
    const keep = (text, chunk) => (text.length < OUTPUT_LIMIT ? text + chunk.toString("utf8") : text);
    child.stdout.on("data", (chunk) => {
      stdout = keep(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = keep(stderr, chunk);
    });
    child.on("error", (error) => finish({ error }));
    child.on("close", (code, signal) => finish({ code, signal }));
    // A program that exits without reading its input closes the pipe early.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// What went wrong, in one short line, from a failed run.
export function describeFailure(run) {
  if (run.timedOut) return "the command did not finish in time";
  if (run.error) return `the command could not start: ${run.error.message}`;
  const tail = run.stderr.trim().slice(-STDERR_TAIL);
  const how = run.signal ? `was stopped by ${run.signal}` : `exited with code ${run.code}`;
  return tail ? `the command ${how}: ${tail}` : `the command ${how}`;
}
