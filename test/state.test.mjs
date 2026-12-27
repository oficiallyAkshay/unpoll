import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateEvent } from "../src/contract/index.mjs";
import { openState, STATE_SCHEMA_VERSION } from "../src/state/index.mjs";
import { atomicWrite } from "../src/ports/index.mjs";
import { makeEvent } from "../src/testing/index.mjs";
import { scratch } from "./e2e/helpers.mjs";

const entry = (sequence, instance = "main") => ({
  v: 1,
  instance,
  sequence,
  event: makeEvent({ instance, sequence }),
  attempts: 0,
  nextAt: 0,
  lastError: null,
});

test("open creates a private state folder and tightens one that is too open", async (t) => {
  const base = await scratch(t);
  const dir = join(base, "state");
  await openState(dir);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, "journal"))).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, "quarantine"))).mode & 0o777, 0o700);
  const loose = join(base, "loose");
  await mkdir(loose, { mode: 0o755 });
  await chmod(loose, 0o755);
  await openState(loose);
  assert.equal((await stat(loose)).mode & 0o777, 0o700);
});

test("values are stored per kind and name, read back whole and kept private", async (t) => {
  const dir = join(await scratch(t), "state");
  const state = await openState(dir);
  assert.equal(await state.get("instance", "main"), null);
  await state.put("instance", "main", { sequence: 3, seen: ["a"] });
  await state.put("snapshot", "main", { items: {}, tombstones: {} });
  assert.deepEqual(await state.get("instance", "main"), { sequence: 3, seen: ["a"] });
  assert.deepEqual(await state.get("snapshot", "main"), { items: {}, tombstones: {} });
  const file = join(dir, "instance", "main.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const reopened = await openState(dir);
  assert.deepEqual(await reopened.get("instance", "main"), { sequence: 3, seen: ["a"] });
});

test("names with separators or dots stay inside the state folder", async (t) => {
  const dir = join(await scratch(t), "state");
  const state = await openState(dir);
  await state.put("instance", "../../escape", { n: 1 });
  await state.put("instance", "a/b", { n: 2 });
  assert.deepEqual(await state.get("instance", "../../escape"), { n: 1 });
  assert.deepEqual(await state.get("instance", "a/b"), { n: 2 });
  assert.deepEqual((await readdir(join(dir, "instance"))).length, 2);
  await assert.rejects(state.get("../x", "main"), TypeError);
});

test("the journal lists entries in sequence order per instance and drops them", async (t) => {
  const state = await openState(join(await scratch(t), "state"));
  for (const seq of [10, 9, 2]) await state.putEntry(entry(seq));
  await state.putEntry(entry(1, "other"));
  const { entries } = await state.listEntries();
  assert.deepEqual(entries.map((e) => [e.instance, e.sequence]), [["main", 2], ["main", 9], ["main", 10], ["other", 1]]);
  await state.dropEntry(entries[0]);
  await state.dropEntry(entries[0]);
  assert.equal((await state.listEntries()).entries.length, 3);
});

test("quarantine keeps the entry out of the journal and lists it", async (t) => {
  const dir = join(await scratch(t), "state");
  const state = await openState(dir);
  const e = { ...entry(4), attempts: 8, lastError: "boom" };
  await state.putEntry(e);
  await state.quarantineEntry(e);
  assert.equal((await state.listEntries()).entries.length, 0);
  const held = await state.listQuarantine();
  assert.equal(held.length, 1);
  assert.equal(held[0].lastError, "boom");
  assert.equal((await stat(join(dir, "quarantine", (await readdir(join(dir, "quarantine")))[0]))).mode & 0o077, 0);
});

test("a journal file that cannot be read is set aside, not lost and not looped on", async (t) => {
  const dir = join(await scratch(t), "state");
  const state = await openState(dir);
  await state.putEntry(entry(1));
  await writeFile(join(dir, "journal", "main", "000000000002.json"), "{ half");
  const { entries, damaged } = await state.listEntries();
  assert.deepEqual(entries.map((e) => e.sequence), [1]);
  assert.equal(damaged.length, 1);
  assert.equal(await readFile(join(dir, "quarantine", damaged[0]), "utf8"), "{ half");
  assert.deepEqual((await state.listEntries()).damaged, []);
});

test("the journal lists file names without reading them, and a file gone since it was listed is neither an entry nor damaged", async (t) => {
  const dir = join(await scratch(t), "state");
  const state = await openState(dir);
  for (const seq of [10, 2]) await state.putEntry(entry(seq));
  await writeFile(join(dir, "journal", "main", ".1.tmp"), "{ half");
  const journal = await state.listJournal();
  assert.deepEqual(journal, [{ folder: "main", files: ["000000000002.json", "000000000010.json"] }]);
  assert.equal((await state.readEntry("main", journal[0].files[0])).entry.sequence, 2);
  await state.dropEntry(entry(2));
  assert.deepEqual(await state.readEntry("main", journal[0].files[0]), { entry: null, damaged: null });
  // After the first listing the names are kept by the calls that change them.
  await state.putEntry(entry(11));
  assert.deepEqual(await state.listJournal(), [{ folder: "main", files: ["000000000010.json", "000000000011.json"] }]);
  assert.deepEqual(await readdir(join(dir, "quarantine")), []);
});

test("crash point: a write cut short leaves the old content and the next open sweeps the leftover", async (t) => {
  const dir = join(await scratch(t), "state");
  const crashing = await openState(dir, {
    write: async (path, data) => {
      await writeFile(join(dir, `.${Date.now()}.tmp`), data);
      throw new Error("killed");
    },
  });
  const state = await openState(dir);
  await state.put("instance", "main", { sequence: 1 });
  await assert.rejects(crashing.put("instance", "main", { sequence: 2 }), /killed/);
  await assert.rejects(crashing.putEntry(entry(1)), /killed/);
  assert.ok((await readdir(dir)).some((f) => f.endsWith(".tmp")));
  const after = await openState(dir);
  assert.deepEqual(await after.get("instance", "main"), { sequence: 1 });
  assert.equal((await after.listEntries()).entries.length, 0);
  assert.ok(!(await readdir(dir)).some((f) => f.endsWith(".tmp")));
});

test("open writes the schemaVersion into the state folder and keeps it on later opens", async (t) => {
  const dir = join(await scratch(t), "state");
  await openState(dir);
  const mark = join(dir, "schema.json");
  assert.deepEqual(JSON.parse(await readFile(mark, "utf8")), { schemaVersion: STATE_SCHEMA_VERSION });
  assert.equal((await stat(mark)).mode & 0o777, 0o600);
  await openState(dir);
  assert.deepEqual(JSON.parse(await readFile(mark, "utf8")), { schemaVersion: STATE_SCHEMA_VERSION });
});

test("open migrates an older folder (one with no mark, or an older mark) and keeps its values", async (t) => {
  for (const older of [null, { schemaVersion: 0 }]) {
    const dir = join(await scratch(t), "state");
    const first = await openState(dir);
    await first.put("instance", "main", { sequence: 3 });
    if (older === null) await rm(join(dir, "schema.json"));
    else await writeFile(join(dir, "schema.json"), JSON.stringify(older));
    const state = await openState(dir);
    assert.deepEqual(await state.get("instance", "main"), { sequence: 3 });
    assert.deepEqual(JSON.parse(await readFile(join(dir, "schema.json"), "utf8")), { schemaVersion: STATE_SCHEMA_VERSION });
  }
});

test("open migrates events journaled and quarantined in the envelope from before CloudEvents", async (t) => {
  const dir = join(await scratch(t), "state");
  const old = {
    v: 1, id: "x", sequence: 0, source: "gmail", instance: "main", account: "a@b.c", entity: "inbox", kind: "created",
    dedupKey: "k", occurredAt: "2026-01-01T00:00:00.000Z", receivedAt: "2026-01-01T00:00:01.000Z", dataType: "gmail.message",
    data: { id: "m1" }, truncated: false, meta: {}, untrusted: true,
  };
  const stored = (sequence) => JSON.stringify({ v: 1, instance: "main", sequence, event: { ...old, sequence }, attempts: 0, nextAt: 0, queuedAt: 0, lastError: null });
  await mkdir(join(dir, "journal", "main"), { recursive: true });
  await mkdir(join(dir, "quarantine"), { recursive: true });
  await writeFile(join(dir, "journal", "main", "000000000000.json"), stored(0));
  await writeFile(join(dir, "quarantine", "main-000000000001.json"), stored(1));
  await writeFile(join(dir, "journal", "main", "000000000002.json"), "{ half");
  const state = await openState(dir);
  const { entries, damaged } = await state.listEntries();
  assert.equal(damaged.length, 1);
  const [journaled] = entries;
  const [held] = await state.listQuarantine();
  for (const [entry, sequence] of [[journaled, 0], [held, 1]]) {
    assert.equal(validateEvent(entry.event).ok, true, JSON.stringify(validateEvent(entry.event)));
    assert.deepEqual(
      [entry.event.type, entry.event.subject, entry.event.dedupkey, entry.event.sequence, entry.event.source, entry.event.dataschema],
      ["created", "inbox", "k", sequence, "unpoll://gmail/main/a%40b.c", "urn:unpoll:dataschema:gmail.message"],
    );
    assert.equal("meta" in entry.event, false);
  }
});

test("open refuses a folder written by a newer unpoll, and one whose mark is unreadable", async (t) => {
  const dir = join(await scratch(t), "state");
  await openState(dir);
  const mark = join(dir, "schema.json");
  await writeFile(mark, JSON.stringify({ schemaVersion: STATE_SCHEMA_VERSION + 1 }));
  await assert.rejects(openState(dir), { code: "config", message: /schemaVersion 2, but this unpoll reads up to 1/ });
  assert.deepEqual(JSON.parse(await readFile(mark, "utf8")), { schemaVersion: STATE_SCHEMA_VERSION + 1 });
  for (const bad of ["{ half", "{}", JSON.stringify({ schemaVersion: "1" }), JSON.stringify({ schemaVersion: -1 })]) {
    await writeFile(mark, bad);
    await assert.rejects(openState(dir), { code: "config" }, bad);
  }
});

test("open uses the given write and remove and the real ones by default", async (t) => {
  const dir = join(await scratch(t), "state");
  const calls = [];
  const state = await openState(dir, {
    write: (path, data) => { calls.push("write"); return atomicWrite(path, data); },
    remove: async (path) => { calls.push("remove"); await rm(path, { force: true }); },
  });
  await state.putEntry(entry(1));
  await state.dropEntry(entry(1));
  assert.deepEqual(calls, ["write", "remove"]);
});

test("a stray file in the quarantine is neither listed nor counted, and the pipeline starts", async (t) => {
  const dir = join(await scratch(t), "state");
  const state = await openState(dir);
  await state.quarantineEntry(entry(1));
  await writeFile(join(dir, "quarantine", ".DS_Store"), "\u0000\u0001 not json");
  assert.equal(await state.countQuarantine(), 1);
  assert.equal((await state.listQuarantine()).length, 1);
  const { createPipeline } = await import("../src/pipeline/index.mjs");
  const { createFakeClock, createFakeHost, createFakeRandom } = await import("../src/testing/index.mjs");
  const pipeline = createPipeline({ state, host: createFakeHost(), clock: createFakeClock(), random: createFakeRandom() });
  await pipeline.recover();
});

for (const [kind, bad] of [
  ["snapshot", { items: "no" }],
  ["cursor", null],
  ["instance", { sequence: "x", seen: 1 }],
  ["health", ["not", "an", "object"]],
]) {
  test(`a damaged ${kind} value is set aside with an alert and the kind starts empty`, async (t) => {
    const dir = join(await scratch(t), "state");
    const told = [];
    const state = await openState(dir, { onDamaged: (name) => told.push(name) });
    await mkdir(join(dir, kind), { recursive: true });
    // Unreadable text, then a readable value of the wrong shape.
    for (const text of ["{ half", JSON.stringify(bad)]) {
      if (kind === "cursor" && text === "null") continue;
      await writeFile(join(dir, kind, "main.json"), text);
      assert.equal(await state.get(kind, "main"), null);
      assert.equal(await state.get(kind, "main"), null);
    }
    const expected = kind === "cursor" ? 1 : 2;
    assert.equal(told.length, expected);
    assert.ok(told.every((n) => n === `damaged-${kind}-main.json`));
    assert.equal((await readdir(join(dir, "quarantine"))).includes(`damaged-${kind}-main.json`), true);
    await state.put(kind, "main", kind === "instance" ? { sequence: 1, seen: [] } : kind === "snapshot" ? { items: {}, rev: 0 } : { ok: 1 });
    assert.notEqual(await state.get(kind, "main"), null);
  });
}

test("a held event file that cannot be parsed is set aside with an alert and the list goes on", async (t) => {
  const dir = join(await scratch(t), "state");
  const told = [];
  const state = await openState(dir, { onDamaged: (name) => told.push(name) });
  const good = makeEvent({ instance: "main", sequence: 2 });
  await writeFile(join(dir, "quarantine", "000000000001.json"), "{cut sh");
  await writeFile(join(dir, "quarantine", "000000000002.json"), JSON.stringify(good));
  await writeFile(join(dir, "quarantine", "000000000003.json"), "[1]");
  assert.deepEqual(await state.listQuarantine(), [good]);
  assert.deepEqual(told, ["damaged-000000000001.json", "damaged-000000000003.json"]);
  assert.equal(await state.countQuarantine(), 1);
  assert.equal(await readFile(join(dir, "quarantine", "damaged-000000000001.json"), "utf8"), "{cut sh");
  assert.deepEqual(await state.listQuarantine(), [good]);
  assert.equal(told.length, 2);
});
