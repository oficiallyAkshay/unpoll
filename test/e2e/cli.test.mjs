import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { uptime } from "node:os";
import { join } from "node:path";
import { exitCodeFor, main } from "../../src/cli/index.mjs";
import { acquireLock, currentBootId } from "../../src/lock/index.mjs";
import { recorder, scratch, writeProgram } from "./helpers.mjs";

const NODE = JSON.stringify([process.execPath]);

function io(extra = {}) {
  const out = [];
  const err = [];
  return {
    out,
    err,
    opts: { env: { PATH: process.env.PATH }, stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) }, proc: new EventEmitter(), ...extra },
  };
}
const text = (lines) => lines.join("");

// Settings with one polling source, so doctor has something to check.
async function oneSource(dir, stateDir) {
  const file = join(dir, "one-source.json");
  const module = join(process.cwd(), "src/testing/kit/poll-only.mjs");
  await writeFile(file, JSON.stringify({ stateDir, sources: [{ name: "feed", instance: "main", module }] }));
  return ["--config", file];
}

test("exit 0: help and version", async () => {
  const a = io();
  assert.equal(await main(["--help"], a.opts), 0);
  assert.match(text(a.out), /exit codes: 0 ok, 1 failure, 2 usage, 3 settings, 4 sign-in needed, 5 already running, 6 unhealthy/);
  const b = io();
  assert.equal(await main(["--version"], b.opts), 0);
  assert.match(text(b.out), /^\d+\.\d+\.\d+/);
});

test("exit 2: every kind of wrong use", async () => {
  for (const argv of [[], ["fly"], ["run", "extra", "--deliver-command", "x"], ["run", "--nope"], ["run"], ["run", "--deliver-command", "[bad"]]) {
    const run = io();
    assert.equal(await main(argv, run.opts), 2, argv.join(" "));
    assert.match(text(run.err), /^unpoll: /);
  }
});

test("a bad option prints one short line that names --help, never the parser's own advice", async () => {
  const run = io();
  assert.equal(await main(["--nope"], run.opts), 2);
  const lines = text(run.err).trimEnd().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^unpoll: unknown option --nope; see 'unpoll --help'$/);
  for (const argv of [[], ["fly"], ["run", "--config"]]) {
    const other = io();
    assert.equal(await main(argv, other.opts), 2);
    const out = text(other.err).trimEnd().split("\n");
    assert.equal(out.length, 1, argv.join(" "));
    assert.match(out[0], /--help/);
  }
});

test("doctor says that no source is set, so a run would do nothing", async (t) => {
  const dir = await scratch(t);
  const run = io();
  assert.equal(await main(["doctor", "--state-dir", join(dir, "s"), "--deliver-command", NODE], run.opts), 3);
  assert.match(text(run.out), /FAIL config: no source is set, so a run would do nothing/);
});

test("exit 3: settings that are missing or wrong", async (t) => {
  const dir = await scratch(t);
  const noDir = io();
  assert.equal(await main(["run", "--deliver-command", "x"], noDir.opts), 3);
  assert.match(text(noDir.err), /stateDir \(the state folder\) is required: pass --state-dir or set UNPOLL_STATE_DIR/);
  const noFile = io();
  assert.equal(await main(["run", "--deliver-command", "x", "--config", join(dir, "none.json")], noFile.opts), 3);
  const badPort = io();
  assert.equal(await main(["run", "--deliver-command", "x", "--state-dir", dir, "--port", "abc"], badPort.opts), 3);
  const badSource = io();
  await writeFile(join(dir, "c.json"), JSON.stringify({ stateDir: join(dir, "s"), sources: [{ name: "a", instance: "a", module: "./missing.mjs" }] }));
  assert.equal(await main(["run", "--deliver-command", "x", "--config", join(dir, "c.json")], badSource.opts), 3);
  assert.match(text(badSource.err), /could not be loaded/);
});

test("exit 5: another process holds the lock", async (t) => {
  const dir = await scratch(t);
  const state = join(dir, "state");
  await mkdir(state);
  const lock = await acquireLock(join(state, "unpoll.lock"));
  t.after(() => lock.release());
  const run = io();
  assert.equal(await main(["run", "--state-dir", state, "--deliver-command", "x"], run.opts), 5);
  assert.match(text(run.err), /holds the lock/);
});

test("exit 4 and 6 come from the run, 0 from a signal", async (t) => {
  const dir = await scratch(t);
  const fake = (result) => ({ startUnpoll: async () => ({ port: null, exited: Promise.resolve(result), stop: async () => {} }) });
  const base = ["run", "--state-dir", join(dir, "s"), "--deliver-command", "x"];
  for (const [code, reason] of [[4, "sign in again"], [6, "disk full"], [1, "listen failed"]]) {
    const run = io({ deps: fake({ code, reason }) });
    assert.equal(await main(base, run.opts), code);
    assert.match(text(run.err), new RegExp(reason));
  }

  let finish;
  const exited = new Promise((resolve) => (finish = resolve));
  const stops = [];
  const run = io({
    deps: { startUnpoll: async () => ({ port: 1234, exited, stop: async () => (stops.push("stop"), finish({ code: 0, reason: "stopped" })) }) },
  });
  const done = main(base, run.opts);
  await new Promise((resolve) => setImmediate(resolve));
  run.opts.proc.emit("SIGTERM");
  assert.equal(await done, 0);
  assert.deepEqual(stops, ["stop"]);
  assert.equal(run.opts.proc.listenerCount("SIGTERM"), 0);
  assert.match(text(run.err), /"port":1234/);
});

test("the run is given the deliver command from a flag or the environment, and the token only from the environment", async (t) => {
  const dir = await scratch(t);
  const seen = [];
  const deps = { startUnpoll: async (args) => (seen.push(args), { port: null, exited: Promise.resolve({ code: 0 }), stop: async () => {} }) };
  const a = io({ deps });
  a.opts.env = { PATH: "", UNPOLL_DELIVER_COMMAND: '["from","env"]', UNPOLL_TOKEN: "made-up-token", UNPOLL_ALERT_COMMAND: "alarm" };
  await main(["run", "--state-dir", join(dir, "s")], a.opts);
  const b = io({ deps });
  await main(["run", "--state-dir", join(dir, "s"), "--deliver-command", '["from","flag"]'], b.opts);
  assert.deepEqual(seen[0].command, ["from", "env"]);
  assert.deepEqual(seen[0].alertCommand, ["alarm"]);
  assert.equal(seen[0].token, "made-up-token");
  assert.deepEqual(seen[1].command, ["from", "flag"]);
  assert.equal(seen[1].token, undefined);
  assert.equal(seen[1].config.stateDir, join(dir, "s"));
});

test("doctor: exit 0 when all is well, and it names each check", async (t) => {
  const dir = await scratch(t);
  const run = io();
  assert.equal(await main(["doctor", ...(await oneSource(dir, join(dir, "s"))), "--deliver-command", NODE], run.opts), 0);
  const report = text(run.out);
  for (const name of ["config", "state folder", "deliver command", "process", "health"]) assert.match(report, new RegExp(`ok   ${name}:`));
});

test("doctor: a lock written before this boot means not running, even when its pid is alive", async (t) => {
  const dir = await scratch(t);
  const stateDir = join(dir, "s");
  await mkdir(stateDir);
  const file = join(stateDir, "unpoll.lock");
  const doctor = async () => {
    const run = io();
    await main(["doctor", ...(await oneSource(dir, stateDir)), "--deliver-command", NODE], run.opts);
    return text(run.out);
  };
  // This test's own pid is alive; the record says another boot, and the file is older than this boot.
  await writeFile(file, `${process.pid}\nan-earlier-boot`);
  const beforeBoot = new Date(Date.now() - uptime() * 1000 - 60000);
  await utimes(file, beforeBoot, beforeBoot);
  assert.match(await doctor(), /ok   process: not running/);
  const bootId = await currentBootId();
  await writeFile(file, bootId ? `${process.pid}\n${bootId}` : String(process.pid));
  assert.match(await doctor(), new RegExp(`ok   process: running as ${process.pid}`));
});

test("doctor: exit 3 for settings, a missing command, a source that does not load, or a push with no token", async (t) => {
  const dir = await scratch(t);
  const state = ["--state-dir", join(dir, "s")];
  const none = io();
  assert.equal(await main(["doctor", ...state], none.opts), 3);
  assert.match(text(none.out), /FAIL deliver command: none is set/);
  const missing = io();
  assert.equal(await main(["doctor", ...state, "--deliver-command", "no-such-program-anywhere"], missing.opts), 3);
  assert.match(text(missing.out), /FAIL deliver command: no-such-program-anywhere was not found/);
  const badAlert = io();
  assert.equal(await main(["doctor", ...state, "--deliver-command", NODE, "--alert-command", "./nope"], badAlert.opts), 3);
  const noConfig = io();
  assert.equal(await main(["doctor", "--deliver-command", NODE], noConfig.opts), 3);
  assert.match(text(noConfig.out), /FAIL config: .*is required: pass --state-dir or set UNPOLL_STATE_DIR/);

  const kit = join(process.cwd(), "src/testing/kit");
  const cfg = (module) => JSON.stringify({ stateDir: join(dir, "s"), sources: [{ name: "g", instance: "g", module }] });
  await writeFile(join(dir, "push.json"), cfg(join(kit, "push-group.mjs")));
  const noToken = io();
  assert.equal(await main(["doctor", "--config", join(dir, "push.json"), "--deliver-command", NODE], noToken.opts), 3);
  assert.match(text(noToken.out), /ok   source g: takes pushes/);
  assert.match(text(noToken.out), /FAIL push token/);
  const withToken = io();
  withToken.opts.env.UNPOLL_TOKEN = "made-up-token";
  assert.equal(await main(["doctor", "--config", join(dir, "push.json"), "--deliver-command", NODE], withToken.opts), 0);
  await writeFile(join(dir, "bad.json"), cfg(join(dir, "gone.mjs")));
  assert.equal(await main(["doctor", "--config", join(dir, "bad.json"), "--deliver-command", NODE], io().opts), 3);
});

test("doctor: exit 6 for an unhealthy report, 1 for a degraded or unreadable one", async (t) => {
  const dir = await scratch(t);
  const state = join(dir, "s");
  await mkdir(join(state, "health"), { recursive: true });
  const report = join(state, "health", "status.json");
  const doctor = async () => {
    const run = io();
    return [await main(["doctor", ...(await oneSource(dir, state)), "--deliver-command", NODE], run.opts), text(run.out)];
  };
  await writeFile(report, JSON.stringify({ status: "unhealthy", reasons: ["stopped after a failed write: main"], checkedAt: "2026-01-01T00:00:00.000Z" }));
  const [bad, badText] = await doctor();
  assert.equal(bad, 6);
  assert.match(badText, /FAIL health: unhealthy at 2026-01-01.*failed write/);
  await writeFile(report, JSON.stringify({ status: "degraded", reasons: [], checkedAt: "2026-01-01T00:00:00.000Z" }));
  assert.equal((await doctor())[0], 1);
  await writeFile(report, "{not json");
  assert.equal((await doctor())[0], 1);
  await writeFile(report, JSON.stringify({ status: "ok", reasons: [], checkedAt: "2026-01-01T00:00:00.000Z" }));
  assert.equal((await doctor())[0], 0);
});

test("doctor shows a live process by the lock it holds", async (t) => {
  const dir = await scratch(t);
  const state = join(dir, "s");
  await mkdir(state);
  const lock = await acquireLock(join(state, "unpoll.lock"));
  t.after(() => lock.release());
  const run = io();
  assert.equal(await main(["doctor", ...(await oneSource(dir, state)), "--deliver-command", NODE], run.opts), 0);
  assert.match(text(run.out), new RegExp(`process: running as ${process.pid}`));
});

test("after a run ends with exit 4, doctor on the same state folder fails and names the sign-in stop", async (t) => {
  const dir = await scratch(t);
  const source = await writeProgram(
    dir,
    "signed-out.mjs",
    `export const apiVersion = 1;
export const create = () => ({
  name: "feed",
  poll: async () => { throw Object.assign(new Error("raw provider text"), { code: "auth", transient: false }); },
  toEvent: () => ({}),
});`,
  );
  const config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ stateDir: join(dir, "s"), sources: [{ name: "feed", instance: "main", module: source }] }));
  assert.equal(await main(["run", "--config", config, "--deliver-command", NODE], io().opts), 4);
  const doctor = io();
  assert.equal(await main(["doctor", "--config", config, "--deliver-command", NODE], doctor.opts), 4);
  assert.match(text(doctor.out), /FAIL health: stopped at .*a source needs a new sign-in/);
  assert.ok(!text(doctor.out).includes("raw provider text"));
});

test("a run refused for a held lock or a settings fault runs the alert command once", async (t) => {
  const dir = await scratch(t);
  const state = join(dir, "state");
  await mkdir(state);
  const lock = await acquireLock(join(state, "unpoll.lock"));
  t.after(() => lock.release());
  const out = join(dir, "alerts.txt");
  const alert = JSON.stringify([process.execPath, await writeProgram(dir, "alert.mjs", recorder(out))]);
  const alerts = async () => (await readFile(out, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

  assert.equal(await main(["run", "--state-dir", state, "--deliver-command", NODE, "--alert-command", alert], io().opts), 5);
  assert.deepEqual(await alerts(), [{ code: "locked", message: "another unpoll holds the lock, so this one did not start" }]);

  await rm(out);
  assert.equal(await main(["run", "--deliver-command", NODE, "--alert-command", alert], io().opts), 3);
  assert.deepEqual(await alerts(), [{ code: "config", message: "the settings are not valid, so unpoll did not start" }]);

  await rm(out);
  assert.equal(await main(["doctor", "--deliver-command", NODE, "--alert-command", alert], io().opts), 3);
  await assert.rejects(readFile(out, "utf8"), { code: "ENOENT" });
});

test("a start with the push port taken or the state folder unwritable exits 3 and runs the alert once", async (t) => {
  const dir = await scratch(t);
  const out = join(dir, "alerts.txt");
  const alert = JSON.stringify([process.execPath, await writeProgram(dir, "alert.mjs", recorder(out))]);
  const alerts = async () => (await readFile(out, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const module = join(process.cwd(), "src/testing/kit/push-group.mjs");
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const settings = async (name, extra) => {
    const file = join(dir, name);
    await writeFile(file, JSON.stringify({ host: "127.0.0.1", sources: [{ name: "feed", instance: "main", module }], ...extra }));
    return ["run", "--config", file, "--deliver-command", NODE, "--alert-command", alert];
  };
  const env = { PATH: process.env.PATH, UNPOLL_TOKEN: ["tok", "en", "-for-test"].join("") };

  const run = io({ env });
  const busy = await settings("busy.json", { stateDir: join(dir, "s1"), port: blocker.address().port });
  assert.equal(await main(busy, run.opts), 3);
  assert.equal((await alerts()).length, 1);
  assert.equal((await alerts())[0].code, "config");

  await rm(out);
  const file = join(dir, "plain-file");
  await writeFile(file, "x");
  const bad = await settings("bad.json", { stateDir: join(file, "state"), port: 0 });
  assert.equal(await main(bad, io({ env }).opts), 3);
  assert.equal((await alerts()).length, 1);
});

test("a failed alert run for a refused start is logged and the exit code stays", async () => {
  const run = io();
  const bad = JSON.stringify([process.execPath, "-e", "process.exit(1)"]);
  assert.equal(await main(["run", "--deliver-command", NODE, "--alert-command", bad], run.opts), 3);
  assert.match(text(run.err), /the alert command failed/);
});

test("each error code maps to its exit code", () => {
  const codes = { usage: 2, config: 3, auth: 4, locked: 5, unhealthy: 6, other: 1 };
  for (const [code, exit] of Object.entries(codes)) assert.equal(exitCodeFor({ code }), exit);
  assert.equal(exitCodeFor(new Error("plain")), 1);
});
