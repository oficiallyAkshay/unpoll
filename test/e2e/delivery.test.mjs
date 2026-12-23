import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createDelivery, parseCommand, runCommand } from "../../src/delivery/index.mjs";
import { createCommandSink } from "../../src/alerts/index.mjs";
import { makeEvent } from "../../src/testing/index.mjs";
import { processGone, recorder, scratch, until, writeProgram } from "./helpers.mjs";

const node = process.execPath;

test("a deliver function receives the event and its reply is passed on", async () => {
  const seen = [];
  const deliver = createDelivery({ deliver: async (e) => (seen.push(e), { status: "retry", retryAfterMs: 5 }) });
  assert.deepEqual(await deliver(makeEvent()), { status: "retry", retryAfterMs: 5 });
  assert.deepEqual(seen, [makeEvent()]);
});

test("exactly one of deliver and command is needed", () => {
  assert.throws(() => createDelivery({}), TypeError);
  assert.throws(() => createDelivery({ deliver: () => {}, command: ["x"] }), TypeError);
  assert.throws(() => createDelivery({ deliver: "no" }), TypeError);
  assert.throws(() => createDelivery({ command: [] }), TypeError);
});

test("the deliver and alert commands get only the names unpoll defines, never the push secret", async (t) => {
  const dir = await scratch(t);
  const saved = { ...process.env };
  t.after(() => {
    for (const name of ["UNPOLL_TOKEN", "UNPOLL_OTHER", "UNPOLL_STATE_DIR"]) {
      if (name in saved) process.env[name] = saved[name];
      else delete process.env[name];
    }
  });
  process.env.UNPOLL_TOKEN = "made-up-token";
  process.env.UNPOLL_OTHER = "dropped";
  process.env.UNPOLL_STATE_DIR = "kept";
  const seen = async (label, start) => {
    const out = join(dir, `${label}.json`);
    const program = await writeProgram(
      dir,
      `${label}.mjs`,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));\n`,
    );
    await start([node, program]);
    return JSON.parse(await readFile(out, "utf8"));
  };
  const delivered = await seen("deliver", (command) => createDelivery({ command })(makeEvent()));
  const alerted = await seen("alert", (argv) => createCommandSink({ argv })({ code: "auth", message: "x" }));
  for (const env of [delivered, alerted]) {
    assert.equal("UNPOLL_TOKEN" in env, false);
    assert.equal("UNPOLL_OTHER" in env, false);
    assert.equal(env.UNPOLL_STATE_DIR, "kept");
  }
  assert.equal(process.env.UNPOLL_TOKEN, "made-up-token");
});

test("the deliver and alert commands get no sign-in secret of a source, only the names they need", async (t) => {
  const dir = await scratch(t);
  const names = [
    "GMAIL_REFRESH_TOKEN",
    "GMAIL_CLIENT_SECRET",
    "GCAL_REFRESH_TOKEN",
    "GCAL_CLIENT_SECRET",
    "GCONTACTS_REFRESH_TOKEN",
    "OTHER_NAME",
    "UNPOLL_GCAL_REFRESH_TOKEN",
    "UNPOLL_GMAIL_CLIENT_SECRET",
  ];
  const saved = { ...process.env };
  t.after(() => {
    for (const name of names) {
      if (name in saved) process.env[name] = saved[name];
      else delete process.env[name];
    }
  });
  for (const name of names) process.env[name] = "made-up-value";
  const seen = async (label, start) => {
    const out = join(dir, `${label}.json`);
    const program = await writeProgram(
      dir,
      `${label}.mjs`,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));\n`,
    );
    await start([node, program]);
    return JSON.parse(await readFile(out, "utf8"));
  };
  const delivered = await seen("deliver", (command) => createDelivery({ command })(makeEvent()));
  const alerted = await seen("alert", (argv) => createCommandSink({ argv })({ code: "auth", message: "x" }));
  for (const env of [delivered, alerted]) {
    for (const name of names) assert.equal(name in env, false, name);
    assert.equal(env.PATH, process.env.PATH);
  }
});

test("a command gets the event as one line of JSON on its standard input", async (t) => {
  const dir = await scratch(t);
  const out = join(dir, "out.txt");
  const program = await writeProgram(dir, "handler.mjs", recorder(out));
  const deliver = createDelivery({ command: [node, program] });
  const event = makeEvent({ data: { text: "line one\nline two" } });
  assert.deepEqual(await deliver(event), { status: "delivered" });
  const written = await readFile(out, "utf8");
  assert.equal(written, `${JSON.stringify(event)}\n`);
  assert.equal(written.trimEnd().split("\n").length, 1);
  assert.deepEqual(JSON.parse(written), event);
});

test("a command given as text is a JSON list or one program", () => {
  assert.deepEqual(parseCommand('["node","handler.mjs"]'), ["node", "handler.mjs"]);
  assert.deepEqual(parseCommand("  ./handle me  "), ["./handle me"]);
  for (const bad of ["", "   ", "[not json", "[]", '["a",""]', '["a",1]', "[1]"]) assert.throws(() => parseCommand(bad), TypeError, bad);
});

test("no shell reads the command: its arguments arrive as they are", async () => {
  const script = "process.stdout.write(JSON.stringify({status:'retry',reason:process.argv[1]}))";
  const deliver = createDelivery({ command: [node, "-e", script, "a; echo b $(id)"] });
  assert.deepEqual(await deliver(makeEvent()), { status: "retry", reason: "a; echo b $(id)" });
});

test("a command that exits with another code is a retry that says why", async (t) => {
  const dir = await scratch(t);
  const program = await writeProgram(dir, "fail.mjs", 'process.stdin.resume(); process.stdin.on("end", () => { console.error("no room"); process.exit(3); });');
  const reply = await createDelivery({ command: [node, program] })(makeEvent());
  assert.equal(reply.status, "retry");
  assert.match(reply.reason, /exited with code 3: no room/);
});

test("a command that prints a reply decides the outcome", async (t) => {
  const dir = await scratch(t);
  const out = join(dir, "out.txt");
  const reply = async (print) => createDelivery({ command: [node, await writeProgram(dir, "p.mjs", recorder(out, { print }))] })(makeEvent());
  assert.deepEqual(await reply('{"status":"permanent","reason":"unknown user"}'), { status: "permanent", reason: "unknown user" });
  assert.deepEqual(await reply('{"status":"retry","retryAfterMs":50}\n'), { status: "retry", retryAfterMs: 50 });
  assert.deepEqual(await reply("saved 1 item"), { status: "delivered" });
  assert.deepEqual(await reply('{"saved":1}'), { status: "delivered" });
  const broken = await reply('{"status":"later"}');
  assert.equal(broken.status, "retry");
  assert.match(broken.reason, /broke the contract/);
});

test("a command that does not finish in time is stopped and retried", async (t) => {
  const dir = await scratch(t);
  const program = await writeProgram(dir, "slow.mjs", "setTimeout(() => {}, 60000);");
  const reply = await createDelivery({ command: [node, program], timeoutMs: 100 })(makeEvent());
  assert.deepEqual(reply, { status: "retry", reason: "the command did not finish in time" });
});

test("a command that times out takes the processes it started with it", { timeout: 20000 }, async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "pid");
  // The shell waits for a child that holds the output pipes open.
  const deliver = createDelivery({ command: ["/bin/sh", "-c", 'sleep 60 & echo $! > "$0"; wait', file], timeoutMs: 200 });
  const reply = await deliver(makeEvent());
  assert.deepEqual(reply, { status: "retry", reason: "the command did not finish in time" });
  const pid = Number(await readFile(file, "utf8"));
  assert.ok(pid > 1);
  await until(() => processGone(pid));
});

test("a timed-out command with no process group to signal is killed itself, and the result does not wait", { timeout: 20000 }, async () => {
  const kills = [];
  // No process has this pid, so there is no group, and it never closes.
  const child = Object.assign(new EventEmitter(), {
    pid: 999999999,
    stdin: Object.assign(new EventEmitter(), { end() {} }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: (signal) => kills.push(signal),
  });
  const run = await runCommand({ argv: ["x"], input: "", timeoutMs: 5, spawn: () => child });
  assert.deepEqual([run.timedOut, run.signal, kills], [true, "SIGKILL", ["SIGKILL"]]);
});

test("an exit of unpoll while a command runs does not leave the command behind", { timeout: 20000 }, async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "pid");
  const module = new URL("../../src/delivery/index.mjs", import.meta.url).href;
  // Stands in for unpoll: it starts a command, then exits as a forced stop does.
  const program = await writeProgram(
    dir,
    "forced.mjs",
    `import { existsSync, readFileSync } from "node:fs";
import { runCommand } from ${JSON.stringify(module)};
const file = ${JSON.stringify(file)};
runCommand({ argv: ["/bin/sh", "-c", 'echo $$ > "$0"; exec sleep 60', file], input: "" });
setInterval(() => { if (existsSync(file) && readFileSync(file, "utf8").trim()) process.exit(1); }, 5);`,
  );
  const reply = await createDelivery({ command: [node, program] })(makeEvent());
  assert.match(reply.reason, /exited with code 1/);
  const pid = Number(await readFile(file, "utf8"));
  assert.ok(pid > 1);
  await until(() => processGone(pid));
});

test("a command that cannot start is a retry", async () => {
  const reply = await createDelivery({ command: ["./no-such-program-here"] })(makeEvent());
  assert.equal(reply.status, "retry");
  assert.match(reply.reason, /could not start/);
});

test("a command that closes its input early does not break delivery", async (t) => {
  const dir = await scratch(t);
  const program = await writeProgram(dir, "deaf.mjs", "process.exit(0);");
  const big = makeEvent({ data: { text: "x".repeat(2_000_000) } });
  assert.deepEqual(await createDelivery({ command: [node, program] })(big), { status: "delivered" });
});

test("a command stopped by a signal is a retry", async (t) => {
  const dir = await scratch(t);
  const program = await writeProgram(dir, "kill.mjs", 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 60000);');
  const reply = await createDelivery({ command: [node, program] })(makeEvent());
  assert.match(reply.reason, /was stopped by SIGTERM/);
});
