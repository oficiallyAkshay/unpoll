import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runKit } from "unpoll/testing";
import * as imessage from "../src/index.mjs";
import { extractAttributedBody } from "../src/body.mjs";
import { openStore } from "../src/store.mjs";
import { kinds, makeStore, testClock } from "./helpers.mjs";

const MINUTE = 60 * 1000;
const failed = (report) => report.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`);

function withStore(use) {
  return async () => {
    const store = makeStore();
    const sources = [];
    const open = (options = {}) => {
      const source = imessage.create({ path: store.path, now: store.clock.now, ...options });
      sources.push(source);
      return source;
    };
    try {
      await use(store, open);
    } finally {
      for (const s of sources) s.close();
      store.close();
    }
  };
}

// Each event kind once, through unpoll's own kit: a change in the store becomes
// valid events, a repeat read makes none, and a batch read again after a crash
// is dropped as duplicates.
const KIT_CASES = [
  ["message.created", (s) => s.add({ text: "hello" })],
  ["message.edited", (s, g) => s.edit(g.mine, "fixed")],
  ["message.unsent", (s, g) => s.unsend(g.mine)],
  ["message.deleted", (s, g) => s.remove(g.mine)],
  ["reaction.added", (s, g) => s.add({ type: 2001, target: `p:0/${g.mine}` })],
  ["reaction.removed", (s, g) => s.add({ type: 3001, target: `p:0/${g.mine}` })],
  ["receipt.delivered", (s, g) => s.deliver(g.mine)],
  ["receipt.read", (s, g) => s.markRead(g.mine)],
];

for (const [kind, change] of KIT_CASES) {
  test(`the kit passes the iMessage source for ${kind}`, async () => {
    const store = makeStore();
    const made = [];
    try {
      const guids = { mine: store.add({ text: "sent by me", fromMe: true }) };
      const report = await runKit(
        { apiVersion: imessage.apiVersion, create: (o) => made[made.push(imessage.create(o)) - 1] },
        {
          options: { path: store.path, now: store.clock.now },
          pollIntervalMs: imessage.pollIntervalMs,
          change: async (source) => {
            const before = await source.startCursor();
            change(store, guids);
            const batch = await source.readAfter(before);
            assert.ok(kinds(batch).includes(kind), `${kind} not in ${kinds(batch)}`);
          },
        },
      );
      assert.deepEqual(failed(report), []);
      assert.equal(report.ok, true);
    } finally {
      for (const s of made) s.close();
      store.close();
    }
  });
}

test(
  "every event kind carries the fields of the table",
  withStore(async (store, open) => {
    const mine = store.add({ text: "mine", fromMe: true });
    const theirs = store.add({ text: "theirs", files: [{ name: "/x/y/pic.jpg", type: "image/jpeg", size: 10 }] });
    const source = open();
    let cursor = await source.startCursor();
    store.add({ text: "new one" });
    store.add({ type: 2006, target: `p:0/${theirs}`, emoji: "👍", fromMe: true });
    store.edit(theirs, "theirs, edited");
    store.deliver(mine);
    store.markRead(mine);
    const batch = await source.readAfter(cursor);
    cursor = batch.cursor;
    const by = Object.fromEntries(batch.inputs.map((i) => [i.type, i]));
    assert.deepEqual(Object.keys(by).sort(), ["message.created", "message.edited", "reaction.added", "receipt.delivered", "receipt.read"]);
    assert.equal(by["message.created"].data.text, "new one");
    assert.equal(by["message.created"].untrusted, true);
    assert.equal(by["message.edited"].data.text, "theirs, edited");
    assert.deepEqual(by["message.edited"].data.attachments, [{ type: "image/jpeg", size: 10, name: "pic.jpg" }]);
    assert.equal(by["reaction.added"].data.target, theirs);
    assert.equal(by["reaction.added"].data.reaction, "emoji");
    assert.equal(by["reaction.added"].data.emoji, "👍");
    assert.equal(by["receipt.delivered"].data.guid, mine);
    assert.equal(by["receipt.read"].data.guid, mine);
    for (const input of batch.inputs) {
      assert.equal(input.account, "me");
      assert.match(input.dedupkey, /^imessage:/);
      assert.ok(!Number.isNaN(Date.parse(input.time)));
    }
  }),
);

test(
  "a body that is only in attributedBody is read",
  withStore(async (store, open) => {
    assert.equal(extractAttributedBody(Buffer.from("no body here")), null);
    const source = open();
    const cursor = await source.startCursor();
    store.add({ body: "only in the blob" });
    store.add({ body: "a longer body ".repeat(12) });
    const batch = await source.readAfter(cursor);
    assert.deepEqual(
      batch.inputs.map((i) => i.data.text),
      ["only in the blob", "a longer body ".repeat(12).trim()],
    );
  }),
);

test(
  "a restart in the middle of a delivery loses no message",
  withStore(async (store, open) => {
    const first = open({ maxRowsPerRead: 2 });
    const start = await first.startCursor();
    const sent = [1, 2, 3, 4, 5].map((k) => store.add({ text: `m${k}` }));
    const delivered = new Set();
    // The first batch reaches the host, then the reader stops before unpoll saves the cursor.
    for (const i of (await first.readAfter(start)).inputs) delivered.add(i.dedupkey);
    first.close();
    const second = open({ maxRowsPerRead: 2 });
    let cursor = start;
    for (let k = 0; k < 4; k += 1) {
      const batch = await second.readAfter(cursor);
      for (const i of batch.inputs) delivered.add(i.dedupkey);
      cursor = batch.cursor;
    }
    assert.deepEqual([...delivered].sort(), sent.map((g) => `imessage:${g}:created`));
  }),
);

test(
  "an edit and an unsend made while the reader was off are reported",
  withStore(async (store, open) => {
    const edited = store.add({ text: "first words" });
    const unsent = store.add({ text: "oops", fromMe: true });
    const first = open();
    const cursor = (await first.readAfter(await first.startCursor())).cursor;
    first.close();
    store.clock.advance(5 * MINUTE);
    store.edit(edited, "second words");
    store.unsend(unsent);
    // The reader comes back 30 minutes later: past the window, still reported.
    store.clock.advance(30 * MINUTE);
    const batch = await open().readAfter(cursor);
    assert.deepEqual(kinds(batch).sort(), ["message.edited", "message.unsent"]);
    assert.equal(batch.inputs.find((i) => i.type === "message.edited").data.text, "second words");
    assert.deepEqual(batch.cursor.window, {}, "messages past the window leave the cursor");
  }),
);

test(
  "a late row (older date, new ROWID) is reported with meta.late",
  withStore(async (store, open) => {
    store.add({ text: "newest" });
    const source = open();
    const cursor = await source.startCursor();
    store.add({ text: "on time", date: store.at(1000) });
    store.add({ text: "came late", date: store.at(-10 * MINUTE) });
    const batch = await source.readAfter(cursor);
    assert.equal(batch.inputs[0].data.meta, undefined);
    assert.deepEqual(batch.inputs[1].data.meta, { late: true });
  }),
);

test(
  "a date past 2^53 nanoseconds keeps every digit",
  withStore(async (store, open) => {
    const source = open();
    const cursor = await source.startCursor();
    const date = 789000000123456789n;
    assert.ok(date > BigInt(Number.MAX_SAFE_INTEGER));
    store.add({ text: "precise", date });
    const batch = await source.readAfter(cursor);
    assert.equal(batch.inputs[0].data.date, "789000000123456789");
    assert.equal(batch.cursor.newest, "789000000123456789");
  }),
);

test(
  "an unchanged data_version reads no message",
  withStore(async (store, open) => {
    const source = open();
    let cursor = await source.startCursor();
    store.add({ text: "one" });
    cursor = (await source.readAfter(cursor)).cursor;
    assert.equal(source.stats().reads, 1);
    const again = await source.readAfter(cursor);
    assert.deepEqual(again.inputs, []);
    assert.equal(source.stats().reads, 1, "the second read looked at rows");
    store.add({ text: "two" });
    assert.equal((await source.readAfter(cursor)).inputs.length, 1);
    assert.equal(source.stats().reads, 2);
  }),
);

test("a store without permission gives code auth, and a missing one code config", () => {
  const store = makeStore();
  try {
    chmodSync(store.path, 0o000);
    assert.throws(() => imessage.create({ path: store.path }), { code: "auth" });
    chmodSync(store.path, 0o600);
    assert.throws(() => imessage.create({ path: join(store.path, "..", "gone.db") }), { code: "config" });
  } finally {
    store.close();
  }
});

test("the store is opened read-only, in one place in the code", () => {
  const store = makeStore();
  try {
    const db = openStore(store.path);
    assert.throws(() => db.exec("INSERT INTO handle (id) VALUES ('x')"), /readonly|read-only/i);
    db.close();
  } finally {
    store.close();
  }
  const src = new URL("../src/", import.meta.url).pathname;
  const opens = [];
  for (const file of readdirSync(src)) {
    const text = readFileSync(join(src, file), "utf8");
    for (const m of text.matchAll(/new DatabaseSync\(([^)]*)\)/g)) opens.push(`${file}: ${m[1]}`);
  }
  assert.deepEqual(opens, ["store.mjs: path, { readOnly: true }"]);
});

test(
  "a delete of a message older than 20 minutes is reported from Recently Deleted",
  withStore(async (store, open) => {
    const old = store.add({ text: "an old one", date: store.at(-3 * 24 * 60 * MINUTE) });
    const source = open();
    const cursor = await source.startCursor();
    store.recoverableDelete(old);
    const batch = await source.readAfter(cursor);
    assert.deepEqual(kinds(batch), ["message.deleted"]);
    assert.equal(batch.inputs[0].data.guid, old);
    assert.equal(batch.inputs[0].data.recoverable, true);
    assert.equal(batch.inputs[0].dedupkey, `imessage:${old}:deleted`);
  }),
);

test(
  "the first run reports nothing old, and backfillDays reports those days",
  withStore(async (store, open) => {
    store.add({ text: "last week", date: store.at(-7 * 24 * 60 * MINUTE) });
    store.add({ text: "yesterday", date: store.at(-24 * 60 * MINUTE) });
    const plain = open();
    assert.deepEqual((await plain.readAfter(await plain.startCursor())).inputs, []);
    const back = open({ backfillDays: 2 });
    const batch = await back.readAfter(await back.startCursor());
    assert.deepEqual(batch.inputs.map((i) => i.data.text), ["yesterday"]);
    assert.throws(() => open({ backfillDays: 0 }), { code: "config" });
  }),
);

test("a planted text never reaches a log, an error or the saved cursor", async () => {
  const store = makeStore();
  const lines = [];
  const planted = ["PLANTED-TEXT-7731", "+15550000000", "iMessage;-;+15550000000"];
  const source = imessage.create({ path: store.path, now: store.clock.now, log: (line) => lines.push(JSON.stringify(line)) });
  try {
    const mine = store.add({ text: "PLANTED-TEXT-7731", fromMe: true });
    const start = await source.startCursor();
    store.add({ body: "PLANTED-TEXT-7731 again" });
    store.edit(mine, "PLANTED-TEXT-7731 edited");
    store.deliver(mine);
    const batch = await source.readAfter(start);
    assert.ok(batch.inputs.some((i) => i.data.text?.includes("PLANTED-TEXT-7731")), "the events carry the text");
    const saved = JSON.stringify([start, batch.cursor]);
    store.db.exec("DROP TABLE message");
    const error = await source.readAfter(batch.cursor).then(
      () => null,
      (err) => err,
    );
    assert.equal(error?.code, "read-error");
    for (const text of [...lines, error.message, error.stack, saved]) {
      for (const p of planted) assert.ok(!text.includes(p), `a private value reached: ${text.slice(0, 120)}`);
    }
  } finally {
    source.close();
    store.close();
  }
});

test("the package needs no database file in the tree", () => {
  const files = readdirSync(new URL("..", import.meta.url).pathname, { recursive: true });
  assert.deepEqual(files.filter((f) => /\.(db|sqlite)$/.test(String(f)) && !String(f).includes("node_modules")), []);
  assert.ok(new DatabaseSync(":memory:"));
});

test(
  "the 20-minute edit window: a message sent 15 minutes ago is watched, one sent 25 minutes ago is not",
  withStore(async (store, open) => {
    const inside = store.add({ text: "inside", date: store.at(-15 * MINUTE) });
    const outside = store.add({ text: "outside", date: store.at(-25 * MINUTE) });
    const source = open();
    const cursor = await source.startCursor();
    assert.deepEqual(Object.keys(cursor.window), [inside]);
    store.edit(inside, "inside, edited");
    store.edit(outside, "outside, edited");
    const batch = await source.readAfter(cursor);
    assert.deepEqual(batch.inputs.map((i) => [i.type, i.data.guid]), [["message.edited", inside]]);
  }),
);

test(
  "a message sent and edited between two reads gives a created and an edited event",
  withStore(async (store, open) => {
    const source = open();
    const cursor = await source.startCursor();
    const guid = store.add({ text: "first words" });
    store.edit(guid, "second words");
    const batch = await source.readAfter(cursor);
    assert.deepEqual(kinds(batch), ["message.created", "message.edited"]);
    assert.equal(batch.inputs[1].data.text, "second words");
  }),
);

test(
  "a message in two chats gives one event",
  withStore(async (store, open) => {
    const source = open();
    const cursor = await source.startCursor();
    const guid = store.add({ text: "in two chats" });
    store.db.exec("INSERT INTO chat (guid) VALUES ('second-chat')");
    store.db.exec("INSERT INTO chat_message_join (chat_id, message_id) VALUES (2, (SELECT ROWID FROM message WHERE guid = '" + guid + "'))");
    assert.deepEqual(kinds(await source.readAfter(cursor)), ["message.created"]);
  }),
);

test("a failed read gives fixed words in the error and the log, whatever the store says", async () => {
  const store = makeStore();
  const lines = [];
  const source = imessage.create({ path: store.path, now: store.clock.now, log: (line) => lines.push(line) });
  try {
    const cursor = await source.startCursor();
    store.add({ text: "PLANTED-TEXT-5512" });
    store.db.exec("DROP TABLE handle");
    const error = await source.readAfter(cursor).then(() => null, (err) => err);
    assert.equal(error?.code, "read-error");
    assert.match(error.message, /^a read of the Messages store failed \(\d+\)$/);
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.equal(line.message, "a read of the Messages store failed");
      assert.deepEqual(Object.keys(line.fields), ["code"]);
    }
  } finally {
    source.close();
    store.close();
  }
});

test(
  "a read that finds rows logs counts only",
  withStore(async (store, open) => {
    const lines = [];
    const source = open({ log: (line) => lines.push(line) });
    const cursor = await source.startCursor();
    store.add({ text: "PLANTED-TEXT-6623", fromMe: true });
    await source.readAfter(cursor);
    assert.ok(lines.length > 0);
    assert.ok(lines.every((l) => !JSON.stringify(l).includes("PLANTED")));
    assert.deepEqual(Object.keys(lines.at(-1).fields).sort(), ["events", "rowid"]);
  }),
);

test("without a path the store is read from the Messages folder of the home folder, and the account is me", () => {
  const store = makeStore();
  const home = mkdtempSync(join(tmpdir(), "unpoll-imessage-home-"));
  const saved = process.env.HOME;
  try {
    mkdirSync(join(home, "Library", "Messages"), { recursive: true });
    copyFileSync(store.path, join(home, "Library", "Messages", "chat.db"));
    process.env.HOME = home;
    const source = imessage.create({});
    source.close();
    assert.throws(() => imessage.create({ path: join(home, "other.db") }), { code: "config" });
  } finally {
    process.env.HOME = saved;
    store.close();
  }
});

test(
  "a read stamp on a message from another person gives no receipt, and the account option names every event",
  withStore(async (store, open) => {
    const theirs = store.add({ text: "theirs" });
    const source = open({ account: "second" });
    const cursor = await source.startCursor();
    store.markRead(theirs);
    store.deliver(theirs);
    store.add({ text: "new" });
    const batch = await source.readAfter(cursor);
    assert.deepEqual(batch.inputs.map((i) => i.type), ["message.created"]);
    assert.equal(batch.inputs[0].account, "second");
  }),
);

test("the package has no dependency to install", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(Object.keys(pkg.peerDependencies ?? {}), ["unpoll"]);
});

test("the package is in the root workspaces, has no dependency and is under 100 KB packed", () => {
  const dir = new URL("..", import.meta.url).pathname;
  const root = JSON.parse(readFileSync(join(dir, "..", "..", "package.json"), "utf8"));
  assert.ok(root.workspaces.includes("packages/imessage"));
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: dir, encoding: "utf8" }));
  assert.ok(packed.size < 100 * 1024, `packed size ${packed.size}`);
});

test(
  "the cursor moves only after delivery succeeded",
  withStore(async (store, open) => {
    const source = open();
    const start = await source.startCursor();
    const before = JSON.stringify(start);
    store.add({ text: "one" });
    const first = await source.readAfter(start);
    assert.equal(JSON.stringify(start), before, "a read changed the cursor it was given");
    // Delivery failed: the host never saved first.cursor, so it asks again from the old cursor.
    store.clock.advance(1000);
    const again = await source.readAfter(start);
    assert.deepEqual(again.inputs.map((i) => i.dedupkey), first.inputs.map((i) => i.dedupkey));
    assert.notEqual(JSON.stringify(first.cursor), before, "the cursor given back is the new one");
  }),
);
