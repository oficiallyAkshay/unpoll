import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { runKit } from "unpoll/testing";
import * as whatsapp from "../src/index.mjs";
import { BASE, buildStore, tmp } from "./helpers.mjs";

const NOW = Date.UTC(2026, 0, 2);
const tick = () => new Promise((r) => setImmediate(r));

// Does what unpoll's poller does: compares the feed with the last snapshot and asks toEvent for each change.
function driver(source, snapshot = null) {
  let last = snapshot;
  return {
    get snapshot() {
      return last;
    },
    async step() {
      const feed = await source.poll();
      const before = last;
      last = { ...feed };
      if (before === null) return [];
      const events = [];
      for (const [id, value] of Object.entries(feed)) {
        if (!(id in before)) events.push(source.toEvent({ kind: "created", id, value, fingerprint: value }));
        else if (before[id] !== value) events.push(source.toEvent({ kind: "updated", id, value, fingerprint: value }));
      }
      for (const id of Object.keys(before)) if (!(id in feed)) events.push(source.toEvent({ kind: "deleted", id }));
      return events;
    },
  };
}

async function setup(extra = {}, { rows = 3, store: storeOptions } = {}) {
  const dir = tmp();
  const path = join(dir, "ChatStorage.sqlite");
  const store = buildStore(path, storeOptions);
  for (let pk = 1; pk <= rows; pk++) store.add(pk);
  const source = await whatsapp.create({ path, now: () => NOW, ...extra });
  return { dir, path, store, source, run: driver(source) };
}

test("every event kind is named once", async () => {
  const { store, run } = await setup();
  assert.deepEqual(await run.step(), []);
  store.add(10, { text: "hello" });
  let [e] = await run.step();
  assert.equal(e.type, "message.created");
  assert.equal(e.subject, "chat-one@test");
  assert.equal(e.data.text, "hello");
  assert.equal(e.data.stanzaId, "S10");
  store.set(1, "ZTEXT", "changed");
  [e] = await run.step();
  assert.equal(e.type, "message.edited");
  assert.equal(e.data.text, "changed");
  store.set(2, "ZMESSAGETYPE", 14);
  [e] = await run.step();
  assert.equal(e.type, "message.unsent");
  assert.equal("text" in e.data, false);
  store.react(3, "someone", "+1");
  [e] = await run.step();
  assert.equal(e.type, "reaction.added");
  assert.equal(e.data.reactionHashes.length, 1);
  store.unreact(3);
  [e] = await run.step();
  assert.equal(e.type, "reaction.removed");
  store.set(10, "ZMESSAGESTATUS", 2);
  [e] = await run.step();
  assert.equal(e.type, "receipt.delivered");
  store.set(10, "ZMESSAGESTATUS", 3);
  [e] = await run.step();
  assert.equal(e.type, "receipt.read");
  store.receipt(10, Buffer.from([1, 2, 3]));
  [e] = await run.step();
  assert.equal(e.type, "receipt.read");
  store.remove(10);
  [e] = await run.step();
  assert.equal(e.type, "message.deleted");
  assert.equal(e.subject, "chat-one@test");
  assert.deepEqual(await run.step(), []);
});

test("a deleted message of a vanished chat is reported with its row number alone", async () => {
  const { store, run } = await setup();
  await run.step();
  store.remove(1);
  store.db.exec("DELETE FROM ZWACHATSESSION WHERE Z_PK = 1");
  const [e] = await run.step();
  assert.equal(e.type, "message.deleted");
  assert.equal(e.subject, "chat-row:1");
  assert.equal(e.data.chatId, undefined);
});

test("runKit passes on a synthetic store", async () => {
  const dir = tmp();
  const path = join(dir, "s.sqlite");
  const store = buildStore(path);
  store.add(1);
  let next = 2;
  const report = await runKit(whatsapp, { options: { path }, change: () => store.add(next++) });
  assert.deepEqual(report.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`), []);
  assert.equal(report.ok, true);
});

test("the first run reports nothing old unless backfillDays is set", async () => {
  const a = await setup({}, { rows: 3 });
  assert.deepEqual(await a.run.step(), []);
  const recent = Math.floor(NOW / 1000) - 978307200 - 3600;
  const old = Math.floor(NOW / 1000) - 978307200 - 20 * 86400;
  const dir = tmp();
  const path = join(dir, "b.sqlite");
  const store = buildStore(path);
  store.add(1, { date: old });
  store.add(2, { date: recent });
  const source = await whatsapp.create({ path, now: () => NOW, backfillDays: 2 });
  const run = driver(source);
  assert.deepEqual(await run.step(), []);
  const events = await run.step();
  assert.deepEqual(events.map((e) => [e.type, e.data.stanzaId, e.data.meta]), [["message.created", "S2", undefined]]);
});

test("a restart in the middle of a delivery loses nothing and repeats nothing delivered", async () => {
  const dir = tmp();
  const stateFile = join(dir, "state.json");
  const { store, path, source, run } = await setup({ stateFile });
  await run.step();
  store.set(1, "ZMESSAGESTATUS", 3);
  store.add(7);
  const first = await run.step();
  await tick();
  const before = JSON.parse(JSON.stringify(run.snapshot));
  // The process stops before unpoll saves its snapshot: the snapshot is the older one.
  const older = { ...before };
  delete older["1/S7"];
  older["1/S1"] = "stale";
  const again = driver(await whatsapp.create({ path, stateFile, now: () => NOW }), older);
  const repeat = await again.step();
  assert.deepEqual(repeat.map((e) => [e.type, e.dedupkey]).sort(), first.map((e) => [e.type, e.dedupkey]).sort());
  // What was delivered and saved is not repeated.
  const settled = driver(await whatsapp.create({ path, stateFile, now: () => NOW }), before);
  assert.deepEqual(await settled.step(), []);
  void source;
});

test("a row that arrives late is reported with late set", async () => {
  const { store, run } = await setup();
  await run.step();
  store.add(20, { date: BASE + 100 });
  let [e] = await run.step();
  assert.equal(e.data.meta, undefined);
  store.add(21, { date: BASE - 500 });
  [e] = await run.step();
  assert.equal(e.type, "message.created");
  assert.deepEqual(e.data.meta, { late: true });
});

test("an unchanged data_version reads no message", async () => {
  const dir = tmp();
  const path = join(dir, "v.sqlite");
  const store = buildStore(path);
  store.add(1);
  let reads = 0;
  const openDatabase = (p, o) => {
    const db = new (Object.getPrototypeOf(store.db).constructor)(p, o);
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (/FROM ZWAMESSAGE m/.test(sql)) reads += 1;
      return prepare(sql);
    };
    return db;
  };
  const source = await whatsapp.create({ path, openDatabase });
  const one = await source.poll();
  assert.equal(reads, 1);
  assert.equal(await source.poll(), one);
  assert.equal(reads, 1);
  store.add(2);
  await source.poll();
  assert.equal(reads, 2);
});

test("an emptied store gives an error and no event", async () => {
  const { store, run } = await setup();
  await run.step();
  for (const pk of [1, 2, 3]) store.remove(pk);
  await assert.rejects(run.step(), (err) => err.code === "read-error");
});

test("a much smaller read waits, and the same rows 10 minutes later are real", async () => {
  let t = NOW;
  const { store, run } = await setup({ now: () => t }, { rows: 10 });
  await run.step();
  for (let pk = 1; pk <= 6; pk++) store.remove(pk);
  await assert.rejects(run.step(), /far fewer/);
  t += 5 * 60000;
  await assert.rejects(run.step(), /far fewer/);
  t += 5 * 60000;
  const events = await run.step();
  assert.deepEqual(events.map((e) => e.type), Array(6).fill("message.deleted"));
  assert.deepEqual(await run.step(), []);
});

test("a much smaller read that comes back before the wait ends reports nothing", async () => {
  let t = NOW;
  const { store, run } = await setup({ now: () => t }, { rows: 10 });
  await run.step();
  for (let pk = 1; pk <= 6; pk++) store.remove(pk);
  await assert.rejects(run.step(), /far fewer/);
  for (let pk = 1; pk <= 6; pk++) store.add(pk);
  t += 11 * 60000;
  assert.deepEqual(await run.step(), []);
});

test("a missing column stops with an error that names it", async () => {
  const { run } = await setup({}, { store: { dropColumn: "ZTEXT" } });
  await assert.rejects(run.step(), (err) => /ZWAMESSAGE\.ZTEXT/.test(err.message));
});

test("no permission gives code auth, and a missing store a read error", async () => {
  const denied = Object.assign(new Error("authorization denied"), { code: "EPERM" });
  const dir = tmp();
  const path = join(dir, "p.sqlite");
  buildStore(path).close();
  const source = await whatsapp.create({ path, openDatabase: () => { throw denied; } });
  await assert.rejects(source.poll(), { code: "auth" });
  if (process.getuid?.() !== 0) {
    chmodSync(path, 0);
    await assert.rejects((await whatsapp.create({ path })).poll(), { code: "auth" });
    chmodSync(path, 0o600);
  }
  await assert.rejects((await whatsapp.create({ path: join(dir, "none.sqlite") })).poll(), { code: "read-error" });
});

test("the store is only ever opened read-only", async () => {
  const dir = tmp();
  const path = join(dir, "r.sqlite");
  buildStore(path).add(1);
  const seen = [];
  const source = await whatsapp.create({
    path,
    openDatabase: (p, o) => {
      seen.push(o);
      return new (Object.getPrototypeOf(buildStore(join(tmp(), "x.sqlite")).db).constructor)(p, o);
    },
  });
  await source.poll();
  assert.deepEqual(seen, [{ readOnly: true }]);
  const src = new URL("../src/", import.meta.url).pathname;
  const users = readdirSync(src).filter((f) => /DatabaseSync|node:sqlite/.test(readFileSync(join(src, f), "utf8")));
  assert.deepEqual(users, ["store.mjs"]);
});

test("a read-only store refuses a write through the handle", async () => {
  const dir = tmp();
  const path = join(dir, "w.sqlite");
  buildStore(path).add(1);
  let handle;
  const source = await whatsapp.create({ path, openDatabase: (p, o) => (handle = new (Object.getPrototypeOf(buildStore(join(tmp(), "y.sqlite")).db).constructor)(p, o)) });
  await source.poll();
  assert.throws(() => handle.exec("DELETE FROM ZWAMESSAGE"));
});

test("50,000 rows compare in under 2 seconds", async () => {
  const dir = tmp();
  const path = join(dir, "big.sqlite");
  const store = buildStore(path);
  store.db.exec("BEGIN");
  const add = store.db.prepare("INSERT INTO ZWAMESSAGE VALUES (?, 1, ?, ?, 0, 1, ?)");
  for (let pk = 1; pk <= 50000; pk++) add.run(pk, `S${pk}`, `text ${pk}`, BASE + pk);
  store.db.exec("COMMIT");
  const source = await whatsapp.create({ path });
  const run = driver(source);
  await run.step();
  store.set(5, "ZTEXT", "changed");
  // CPU time, not wall time: a busy machine must not fail the test.
  const began = process.cpuUsage();
  const events = await run.step();
  const used = process.cpuUsage(began);
  const took = (used.user + used.system) / 1000;
  assert.equal(events.length, 1);
  assert.ok(took < 2000, `took ${Math.round(took)} ms`);
});

test("a planted text or number never reaches an error or the state file", async () => {
  const dir = tmp();
  const stateFile = join(dir, "state.json");
  const planted = "PLANTED-TEXT-9d41";
  const number = "15550001234";
  const { store, run } = await setup({ stateFile });
  store.db.prepare("UPDATE ZWACHATSESSION SET ZCONTACTJID = ? WHERE Z_PK = 1").run(`${number}@s.test`);
  store.add(30, { text: planted });
  await run.step();
  store.add(31, { text: `${planted} two` });
  store.set(30, "ZTEXT", `${planted} edited`);
  store.react(1, `${number}@s.test`, "😀");
  await run.step();
  store.remove(30);
  await run.step();
  await tick();
  const state = readFileSync(stateFile, "utf8");
  assert.ok(state.length > 10);
  assert.equal(state.includes(planted), false);
  assert.equal(state.includes(number), false);
  assert.equal(state.includes("😀"), false);
  for (const pk of [1, 2, 3, 30, 31]) store.remove(pk);
  const errors = [];
  await run.step().catch((e) => errors.push(e));
  store.db.exec("DROP TABLE ZWAMESSAGEINFO");
  await run.step().catch((e) => errors.push(e));
  assert.ok(errors.length >= 1);
  for (const e of errors) assert.equal(`${e.message} ${e.stack}`.includes(planted), false);
});

test("the state file holds no receipt bytes and has mode 600", async () => {
  const dir = tmp();
  const stateFile = join(dir, "state.json");
  const { store, run } = await setup({ stateFile });
  await run.step();
  store.receipt(1, Buffer.from("PLANTED-RECEIPT"));
  store.set(1, "ZMESSAGESTATUS", 3);
  const [e] = await run.step();
  assert.equal(e.type, "receipt.read");
  await tick();
  const state = readFileSync(stateFile, "utf8");
  assert.equal(state.includes("PLANTED-RECEIPT"), false);
  assert.equal(state.includes("80,76,65,78"), false);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
});

test("each change of one message has its own dedupkey, and a re-added row is created again", async () => {
  const { store, run } = await setup();
  await run.step();
  store.set(1, "ZTEXT", "first");
  const [a] = await run.step();
  store.set(1, "ZTEXT", "second");
  const [b] = await run.step();
  assert.notEqual(a.dedupkey, b.dedupkey);
  store.remove(1);
  const [d1] = await run.step();
  assert.equal(d1.type, "message.deleted");
  assert.equal(d1.data.chatId, "chat-one@test");
  store.add(1, { text: "second" });
  const [again] = await run.step();
  assert.equal(again.type, "message.created");
  store.set(1, "ZTEXT", "third");
  await run.step();
  store.remove(1);
  const [d2] = await run.step();
  assert.notEqual(d1.dedupkey, d2.dedupkey);
});

test("only message events from others carry untrusted, and a row with no stanza id is skipped", async () => {
  const { store, run } = await setup();
  await run.step();
  store.add(40, { stanza: null });
  assert.deepEqual(await run.step(), []);
  store.add(41);
  let [e] = await run.step();
  assert.equal(e.untrusted, true);
  store.set(41, "ZMESSAGESTATUS", 2);
  [e] = await run.step();
  assert.equal(e.type, "receipt.delivered");
  assert.equal(e.untrusted, false);
});

test("an error of the database carrying a planted text is passed on in fixed words", async () => {
  const dir = tmp();
  const path = join(dir, "e.sqlite");
  buildStore(path).add(1);
  for (const code of [undefined, "ERR_SQLITE_ERROR"]) {
    const source = await whatsapp.create({
      path,
      openDatabase: (p, o) => {
        const db = new (Object.getPrototypeOf(buildStore(join(tmp(), "z.sqlite")).db).constructor)(p, o);
        const prepare = db.prepare.bind(db);
        db.prepare = (sql) => {
          if (/table_info/.test(sql)) throw Object.assign(new Error("PLANTED-TEXT-3318"), { code });
          return prepare(sql);
        };
        return db;
      },
    });
    const error = await source.poll().then(() => null, (err) => err);
    assert.equal(error?.code, "read-error");
    assert.equal(`${error.message} ${error.stack}`.includes("PLANTED"), false);
  }
});

test("100 changes reported in one poll write the state file once", async () => {
  const dir = tmp();
  const path = join(dir, "ChatStorage.sqlite");
  const db = buildStore(path);
  for (let pk = 1; pk <= 3; pk++) db.add(pk);
  let data = null;
  let writes = 0;
  const store = {
    read: async () => structuredClone(data),
    write: async (next) => {
      writes += 1;
      data = structuredClone(next);
    },
  };
  const source = await whatsapp.create({ path, store, now: () => NOW });
  let last = await source.poll();
  await source.poll();
  writes = 0;
  for (let pk = 4; pk <= 103; pk++) db.add(pk);
  const feed = await source.poll();
  let events = 0;
  for (const [id, value] of Object.entries(feed)) {
    if (id in last) continue;
    source.toEvent({ kind: "created", id, value, fingerprint: value });
    events += 1;
    await tick(); // the pipeline awaits between events
  }
  assert.equal(events, 100);
  assert.equal(writes, 0, "no write while changes are reported");
  await source.poll(); // the next poll writes what the last one reported
  assert.equal(writes, 1);
  assert.equal(Object.keys(data.rows).length, 103);
  db.close();
});

test("the path is required, and the account is primary unless set", async () => {
  await assert.rejects(Promise.resolve().then(() => whatsapp.create({})));
  const a = await setup();
  await a.run.step();
  a.store.add(30);
  assert.equal((await a.run.step())[0].account, "primary");
  const b = await setup({ account: "second" });
  await b.run.step();
  b.store.add(30);
  assert.equal((await b.run.step())[0].account, "second");
});

test("a message that changes in several ways at once gives one event, the first of unsent, edited, reaction, receipt", async () => {
  const { store, run } = await setup();
  await run.step();
  store.set(1, "ZTEXT", "changed");
  store.set(1, "ZMESSAGETYPE", 14);
  store.set(1, "ZMESSAGESTATUS", 3);
  store.react(1, "someone", "+1");
  let events = await run.step();
  assert.deepEqual(events.map((e) => e.type), ["message.unsent"]);
  store.set(2, "ZTEXT", "changed");
  store.set(2, "ZMESSAGESTATUS", 3);
  store.react(2, "someone", "+1");
  events = await run.step();
  assert.deepEqual(events.map((e) => e.type), ["message.edited"]);
  store.react(3, "someone", "+1");
  store.set(3, "ZMESSAGESTATUS", 3);
  events = await run.step();
  assert.deepEqual(events.map((e) => e.type), ["reaction.added"]);
});

test("the package has no dependency to install", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(Object.keys(pkg.peerDependencies ?? {}), ["unpoll"]);
});

test("the package is in the root workspaces, has no dependency and is under 100 KB packed", () => {
  const dir = new URL("..", import.meta.url).pathname;
  const root = JSON.parse(readFileSync(join(dir, "..", "..", "package.json"), "utf8"));
  assert.ok(root.workspaces.includes("packages/whatsapp"));
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: dir, encoding: "utf8" }));
  assert.ok(packed.size < 100 * 1024, `packed size ${packed.size}`);
});
