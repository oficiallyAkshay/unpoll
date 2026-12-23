import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const tmp = () => mkdtempSync(join(tmpdir(), "wa-test-"));
export const BASE = Date.UTC(2026, 0, 1) / 1000 - 978307200;

// A store built in code with invented data, in the shape the adapter reads.
export function buildStore(path, { reactions = true, dropColumn } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT);
    CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZSTANZAID TEXT, ${dropColumn === "ZTEXT" ? "" : "ZTEXT TEXT,"} ZMESSAGETYPE INTEGER, ZMESSAGESTATUS INTEGER, ZMESSAGEDATE REAL);
    CREATE TABLE ZWAMESSAGEINFO (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZRECEIPTINFO BLOB);
    ${reactions ? "CREATE TABLE ZWAMESSAGEREACTION (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZSENDERJID TEXT, ZEMOJI TEXT);" : ""}`);
  db.prepare("INSERT INTO ZWACHATSESSION VALUES (1, ?)").run("chat-one@test");
  db.prepare("INSERT INTO ZWACHATSESSION VALUES (2, ?)").run("chat-two@test");
  const api = {
    db,
    add(pk, { chat = 1, stanza = `S${pk}`, text = `text ${pk}`, type = 0, status = 1, date = BASE + pk, receipt = null } = {}) {
      const cols = dropColumn === "ZTEXT" ? "(Z_PK, ZCHATSESSION, ZSTANZAID, ZMESSAGETYPE, ZMESSAGESTATUS, ZMESSAGEDATE)" : "(Z_PK, ZCHATSESSION, ZSTANZAID, ZTEXT, ZMESSAGETYPE, ZMESSAGESTATUS, ZMESSAGEDATE)";
      const vals = dropColumn === "ZTEXT" ? [pk, chat, stanza, type, status, date] : [pk, chat, stanza, text, type, status, date];
      db.prepare(`INSERT INTO ZWAMESSAGE ${cols} VALUES (${vals.map(() => "?").join(",")})`).run(...vals);
      db.prepare("INSERT INTO ZWAMESSAGEINFO (ZMESSAGE, ZRECEIPTINFO) VALUES (?, ?)").run(pk, receipt);
    },
    set(pk, column, value) {
      db.prepare(`UPDATE ZWAMESSAGE SET ${column} = ? WHERE Z_PK = ?`).run(value, pk);
    },
    receipt(pk, blob) {
      db.prepare("UPDATE ZWAMESSAGEINFO SET ZRECEIPTINFO = ? WHERE ZMESSAGE = ?").run(blob, pk);
    },
    react(pk, sender, emoji) {
      db.prepare("INSERT INTO ZWAMESSAGEREACTION (ZMESSAGE, ZSENDERJID, ZEMOJI) VALUES (?, ?, ?)").run(pk, sender, emoji);
    },
    unreact(pk) {
      db.prepare("DELETE FROM ZWAMESSAGEREACTION WHERE ZMESSAGE = ?").run(pk);
    },
    remove(pk) {
      db.prepare("DELETE FROM ZWAMESSAGE WHERE Z_PK = ?").run(pk);
      db.prepare("DELETE FROM ZWAMESSAGEINFO WHERE ZMESSAGE = ?").run(pk);
    },
    close: () => db.close(),
  };
  return api;
}
