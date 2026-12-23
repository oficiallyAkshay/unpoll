// The only place that opens the store, and it opens it read-only, through node:sqlite.
import { accessSync, constants } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA } from "./schema.mjs";

const fail = (message, code) => Object.assign(new Error(message), { code });
const DENIED = /EPERM|EACCES|not authorized|authorization denied|operation not permitted|permission denied/i;

export const defaultOpen = (path, options) => new DatabaseSync(path, options);

// Open the store read-only. No permission (Full Disk Access) throws code "auth";
// a store that cannot be opened (a missing file, a closed or moved app) throws "read-error".
export function openStore(path, open = defaultOpen) {
  try {
    accessSync(path, constants.R_OK);
  } catch (err) {
    if (err?.code === "EPERM" || err?.code === "EACCES") throw fail("no permission to read the WhatsApp store; give Full Disk Access", "auth");
    throw fail("the WhatsApp store could not be read", "read-error");
  }
  let db;
  try {
    db = open(path, { readOnly: true });
    db.prepare("PRAGMA data_version").get();
  } catch (err) {
    try {
      db?.close();
    } catch {}
    if (DENIED.test(`${err?.code ?? ""} ${err?.message ?? ""}`)) throw fail("no permission to read the WhatsApp store; give Full Disk Access", "auth");
    throw fail("the WhatsApp store could not be read", "read-error");
  }
  return db;
}

const dataVersion = (db) => db.prepare("PRAGMA data_version").get().data_version;

// Names the first missing table or column; returns whether the reaction table exists.
function checkSchema(db) {
  let reactions = false;
  for (const [key, { table, columns }] of Object.entries(SCHEMA)) {
    const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (have.length === 0 && key === "reaction") continue;
    if (key === "reaction") reactions = true;
    for (const column of columns) {
      if (!have.includes(column)) throw fail(`the WhatsApp store has no ${have.length ? "column" : "table"} ${have.length ? `${table}.${column}` : table}`, "read-error");
    }
  }
  return reactions;
}

// Every message row as plain values, one at a time, plus the reactions by message row.
export function readStore(db, each) {
  const reactions = checkSchema(db);
  const { message: m, info: i } = SCHEMA;
  const rows = db.prepare(
    `SELECT m.Z_PK AS pk, m.ZCHATSESSION AS chat, m.ZSTANZAID AS stanza, m.ZTEXT AS text, m.ZMESSAGETYPE AS type, ` +
      `m.ZMESSAGESTATUS AS status, m.ZMESSAGEDATE AS date, i.ZRECEIPTINFO AS receipt ` +
      `FROM ${m.table} m LEFT JOIN ${i.table} i ON i.ZMESSAGE = m.Z_PK ORDER BY m.Z_PK`,
  );
  const byMessage = new Map();
  if (reactions) {
    const r = SCHEMA.reaction;
    for (const x of db.prepare(`SELECT ZMESSAGE AS message, ZSENDERJID AS sender, ZEMOJI AS emoji FROM ${r.table}`).iterate()) {
      if (!byMessage.has(x.message)) byMessage.set(x.message, []);
      byMessage.get(x.message).push(x);
    }
  }
  for (const row of rows.iterate()) each(row, byMessage.get(row.pk) ?? []);
  return dataVersion(db);
}

export { dataVersion };

// One message, read again when its event is made.
export function readMessage(db, chatRow, stanza) {
  const { message: m } = SCHEMA;
  const row = db
    .prepare(
      `SELECT m.ZTEXT AS text, m.ZMESSAGETYPE AS type, m.ZMESSAGESTATUS AS status, m.ZMESSAGEDATE AS date, c.ZCONTACTJID AS chatId ` +
        `FROM ${m.table} m LEFT JOIN ${SCHEMA.chat.table} c ON c.Z_PK = m.ZCHATSESSION WHERE m.ZCHATSESSION = ? AND m.ZSTANZAID = ?`,
    )
    .get(chatRow, stanza);
  return row ?? null;
}

export function readChat(db, chatRow) {
  const row = db.prepare(`SELECT ZCONTACTJID AS chatId FROM ${SCHEMA.chat.table} WHERE Z_PK = ?`).get(chatRow);
  return row?.chatId ?? null;
}
