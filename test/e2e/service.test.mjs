import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT_CODES, NEEDS_PERSON } from "../../src/contract/spec.mjs";
import { STOP_ALERT_TRIES } from "../../src/run/index.mjs";
import { processGone, recorder, scratch, until, writeProgram } from "./helpers.mjs";

const here = (name) => fileURLToPath(new URL(`../../service/${name}`, import.meta.url));

// Run the wrapper around node, which stands in for unpoll and runs a program
// that exits with `code`: the wrapper's arguments become node's.
async function wrapped(t, code) {
  const dir = await scratch(t);
  const program = await writeProgram(dir, "stand-in.mjs", `console.log("args", process.argv.slice(2).join(" ")); process.exit(${code});`);
  return spawnSync("/bin/sh", [here("unpoll-service.sh"), program, "run"], {
    env: { ...process.env, UNPOLL_BIN: process.execPath },
    encoding: "utf8",
  });
}

test("exits 2, 3, 4, 5 and 6 end as a clean stop with a reason, so the manager does not restart", async (t) => {
  for (const code of [2, 3, 4, 5, 6]) {
    const run = await wrapped(t, code);
    assert.equal(run.status, 0, `exit ${code}`);
    assert.match(run.stderr, new RegExp(`exit code ${code}.*not restarting`));
  }
});

test("the wrapper's case arm names exactly the usage exit and the exits that need a person", async () => {
  const script = await readFile(here("unpoll-service.sh"), "utf8");
  const arm = /case "\$code" in\s+([\d |]+)\)/.exec(script);
  assert.deepEqual(arm?.[1].split("|").map(Number), [EXIT_CODES.usage, ...NEEDS_PERSON.map((name) => EXIT_CODES[name])]);
});

test("a clean stop stays 0 and any other code passes through, so the manager restarts it", async (t) => {
  assert.equal((await wrapped(t, 0)).status, 0);
  assert.equal((await wrapped(t, 0)).stderr, "");
  for (const code of [1, 7]) assert.equal((await wrapped(t, code)).status, code, `exit ${code}`);
});

// The real unpoll through the wrapper, with a source that needs a new sign-in
// at its first poll and an alert command that exits `alertExit`.
async function signedOutRun(dir, alertExit) {
  const source = await writeProgram(
    dir,
    "signed-out.mjs",
    `export const apiVersion = 1;
export const create = () => ({
  name: "feed",
  poll: async () => { throw Object.assign(new Error("made-up provider text"), { code: "auth", transient: false }); },
  toEvent: () => ({}),
});`,
  );
  const config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ stateDir: join(dir, "s"), sources: [{ name: "feed", instance: "main", module: source }] }));
  const alert = JSON.stringify([process.execPath, "-e", `process.exit(${alertExit})`]);
  return spawnSync("/bin/sh", [here("unpoll-service.sh"), "run", "--config", config, "--deliver-command", process.execPath, "--alert-command", alert], {
    env: { ...process.env, UNPOLL_BIN: fileURLToPath(new URL("../../src/cli/index.mjs", import.meta.url)) },
    encoding: "utf8",
  });
}

test("an exit-4 stop whose alert failed is no clean exit 0, so the manager restarts it and the alert is tried again", async (t) => {
  const dir = await scratch(t);
  const run = await signedOutRun(dir, 1);
  assert.equal(run.status, EXIT_CODES.alertFailed, run.stderr);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /the alert command failed/);
});

test("an exit-4 stop whose alert was sent ends as a clean stop", async (t) => {
  const dir = await scratch(t);
  const run = await signedOutRun(dir, 0);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /exit code 4.*not restarting/);
});

test("a broken alert command does not restart unpoll for ever: after the last try the stop is a clean exit 0", async (t) => {
  const dir = await scratch(t);
  const codes = [];
  for (let i = 0; i <= STOP_ALERT_TRIES; i += 1) codes.push((await signedOutRun(dir, 1)).status);
  assert.deepEqual(codes, [...Array(STOP_ALERT_TRIES).fill(EXIT_CODES.alertFailed), 0]);
  // The count starts again after the give-up, so a person's restart gets new tries.
  assert.equal((await signedOutRun(dir, 1)).status, EXIT_CODES.alertFailed);
});

test("a stop signal sent to the wrapper reaches unpoll, which stops cleanly and the wrapper ends 0", async (t) => {
  const dir = await scratch(t);
  const ready = join(dir, "ready");
  const termed = join(dir, "termed");
  const program = await writeProgram(
    dir,
    "waits.mjs",
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(termed)}, "1"); process.exit(0); });
writeFileSync(${JSON.stringify(ready)}, String(process.pid));
setInterval(() => {}, 1000);`,
  );
  const child = spawn("/bin/sh", [here("unpoll-service.sh"), program], { env: { ...process.env, UNPOLL_BIN: process.execPath }, stdio: "ignore" });
  const ended = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  const pid = Number(await until(() => readFile(ready, "utf8").catch(() => "")));
  child.kill("SIGTERM");
  assert.deepEqual(await ended, { code: 0, signal: null });
  assert.equal(await readFile(termed, "utf8"), "1");
  assert.ok(processGone(pid), "the program is gone, not a zombie waiting to be reaped");
});

test("the wrapper passes its arguments on", async (t) => {
  const run = await wrapped(t, 0);
  assert.match(run.stdout, /args run/);
});

test("both manager templates start the wrapper, and restart only after a failure", async () => {
  const unit = await readFile(here("unpoll.service"), "utf8");
  assert.match(unit, /^ExecStart=.*unpoll-service\.sh run$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  const plist = await readFile(here("unpoll.plist"), "utf8");
  assert.match(plist, /unpoll-service\.sh<\/string>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
});

test("both templates name an alert command, and the launchd one keeps standard error in a log file", async () => {
  const unit = await readFile(here("unpoll.service"), "utf8");
  assert.match(unit, /^Environment=UNPOLL_ALERT_COMMAND=\S+$/m);
  const plist = await readFile(here("unpoll.plist"), "utf8");
  assert.match(plist, /<key>UNPOLL_ALERT_COMMAND<\/key>\s*<string>[^<]+<\/string>/);
  assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>[^<]+<\/string>/);
});

test("the templates hold no home path, address or secret", async () => {
  for (const name of ["unpoll.service", "unpoll.plist", "unpoll-service.sh"]) {
    const text = await readFile(here(name), "utf8");
    assert.doesNotMatch(text, /\/Users\/|\/home\/[a-z]|@[a-z0-9-]+\.[a-z]{2,}|TOKEN=\S/i, name);
  }
});

test("the real bin runs a source that imports from unpoll, delivers an event and exits 0 on SIGTERM", { timeout: 30000 }, async (t) => {
  const dir = await scratch(t);
  const out = join(dir, "out.jsonl");
  const sink = await writeProgram(dir, "sink.mjs", recorder(out));
  const source = fileURLToPath(new URL("../fixtures/imports-unpoll-source.mjs", import.meta.url));
  const config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ stateDir: join(dir, "s"), sources: [{ name: "feed", instance: "main", module: source, pollIntervalMs: 50 }] }));
  const bin = fileURLToPath(new URL("../../src/cli/index.mjs", import.meta.url));
  const child = spawn(process.execPath, [bin, "run", "--config", config, "--deliver-command", JSON.stringify([process.execPath, sink])], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(() => child.kill("SIGKILL"));
  await Promise.race([
    until(async () => (await readFile(out, "utf8").catch(() => "")).includes('"imported":"ok"')),
    exited.then((e) => { throw new Error(`the bin exited early: ${JSON.stringify(e)} ${stderr}`); }),
  ]);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, { code: 0, signal: null }, stderr);
});
