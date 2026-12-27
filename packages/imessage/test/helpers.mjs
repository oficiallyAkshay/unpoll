// A synthetic Messages store, built in code with invented data. No database
// file is committed: each test makes its own in a temporary folder.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { appleNow } from "../src/feed.mjs";

const SCHEMA = `
CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, attributedBody BLOB,
  handle_id INTEGER DEFAULT 0, service TEXT, date INTEGER, date_read INTEGER DEFAULT 0, date_delivered INTEGER DEFAULT 0,
  is_from_me INTEGER DEFAULT 0, associated_message_guid TEXT, associated_message_type INTEGER DEFAULT 0,
  associated_message_emoji TEXT, message_summary_info BLOB, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0);
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL);
CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL);
CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, PRIMARY KEY (chat_id, message_id));
CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT, mime_type TEXT, total_bytes INTEGER);
CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
CREATE TABLE chat_recoverable_message_join (chat_id INTEGER, message_id INTEGER, delete_date INTEGER, PRIMARY KEY (chat_id, message_id));
`;

// An attributedBody blob as iMessage writes it: a typedstream with one NSString.
export function typedstream(text) {
  const bytes = Buffer.from(text, "utf8");
  const len = bytes.length < 128 ? Buffer.from([bytes.length]) : Buffer.concat([Buffer.from([0x81]), Buffer.from([bytes.length & 0xff, bytes.length >> 8])]);
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from("streamtyped", "ascii"),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from("NSAttributedString\0", "ascii"),
    Buffer.from([0x84, 0x84, 0x08]),
    Buffer.from("NSObject\0", "ascii"),
    Buffer.from([0x85, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from("NSString", "ascii"),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]),
    len,
    bytes,
    Buffer.from([0x86, 0x84]),
  ]);
}

// A clock the test moves by hand.
export function testClock(start = Date.now()) {
  let at = start;
  return { now: () => at, advance: (ms) => void (at += ms) };
}

// A fresh store with one chat and one handle. The writer is the "Messages app":
// a second connection, so the reader's data_version moves on each write.
export function makeStore({ clock = testClock() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "unpoll-imessage-"));
  const path = join(dir, "chat.db");
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO handle (id) VALUES (?)").run("+12125550100");
  db.prepare("INSERT INTO chat (guid) VALUES (?)").run("iMessage;-;+12125550100");
  let n = 0;
  const at = (offsetMs = 0) => appleNow(clock.now() + offsetMs);

  const store = {
    path,
    clock,
    db,
    // Adds a message and gives its guid.
    add({ text = `message ${n + 1}`, body, fromMe = false, date = at(), type = 0, target, emoji, guid, files = [], chat = 1 } = {}) {
      n += 1;
      const id = guid ?? `GUID-${String(n).padStart(4, "0")}`;
      const r = db
        .prepare(
          `INSERT INTO message (guid, text, attributedBody, handle_id, service, date, is_from_me, associated_message_type, associated_message_guid, associated_message_emoji)
           VALUES (?, ?, ?, 1, 'iMessage', ?, ?, ?, ?, ?)`,
        )
        .run(id, body === undefined ? text : null, body === undefined ? null : typedstream(body), date, fromMe ? 1 : 0, type, target ?? null, emoji ?? null);
      db.prepare("INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)").run(chat, r.lastInsertRowid);
      for (const f of files) {
        const a = db.prepare("INSERT INTO attachment (filename, mime_type, total_bytes) VALUES (?, ?, ?)").run(f.name, f.type, f.size);
        db.prepare("INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)").run(r.lastInsertRowid, a.lastInsertRowid);
      }
      return id;
    },
    edit(guid, text) {
      db.prepare("UPDATE message SET text = ?, date_edited = ? WHERE guid = ?").run(text, at(), guid);
    },
    unsend(guid) {
      db.prepare("UPDATE message SET text = NULL, attributedBody = NULL, date_retracted = ? WHERE guid = ?").run(at(), guid);
    },
    remove(guid) {
      const row = db.prepare("SELECT ROWID AS id FROM message WHERE guid = ?").get(guid);
      db.prepare("DELETE FROM chat_message_join WHERE message_id = ?").run(row.id);
      db.prepare("DELETE FROM message WHERE ROWID = ?").run(row.id);
    },
    // Moves a message to Recently Deleted, as Messages does.
    recoverableDelete(guid) {
      const row = db.prepare("SELECT ROWID AS id FROM message WHERE guid = ?").get(guid);
      db.prepare("DELETE FROM chat_message_join WHERE message_id = ?").run(row.id);
      db.prepare("INSERT INTO chat_recoverable_message_join (chat_id, message_id, delete_date) VALUES (1, ?, ?)").run(row.id, at());
    },
    deliver(guid) {
      db.prepare("UPDATE message SET date_delivered = ? WHERE guid = ?").run(at(), guid);
    },
    markRead(guid) {
      db.prepare("UPDATE message SET date_read = ? WHERE guid = ?").run(at(), guid);
    },
    at,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return store;
}

export const kinds = (batch) => batch.inputs.map((i) => i.type);
