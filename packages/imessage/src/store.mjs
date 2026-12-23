// The one place the Messages store is opened, and every query it gets. The
// store is opened read-only through node:sqlite; nothing here writes to it.
// Apple dates are nanoseconds since 2001 and pass 2^53, so every value is read
// as a BigInt and no date loses digits.
import { accessSync, constants } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export class CodedError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// macOS answers a process without Full Disk Access with "authorization denied"
// or "unable to open"; a file that is there but cannot be read is the same fault.
function openFault(path, err) {
  try {
    accessSync(path, constants.F_OK);
  } catch {
    return new CodedError("config", "the Messages store was not found at the given path");
  }
  return new CodedError("auth", `the Messages store cannot be read: give this program Full Disk Access (${err?.errcode ?? err?.code ?? "no code"})`, { transient: false });
}

export function openStore(path) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.prepare("SELECT 1 FROM message LIMIT 1").get();
  } catch (err) {
    db?.close();
    throw openFault(path, err);
  }
  return db;
}

const columnsOf = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

// Columns an older macOS lacks are read as NULL.
const OPTIONAL = ["attributedBody", "message_summary_info", "date_edited", "date_retracted", "associated_message_type", "associated_message_guid", "associated_message_emoji", "date_delivered", "date_read"];

export function createQueries(db) {
  const have = columnsOf(db, "message");
  const col = (name) => (have.has(name) ? `m.${name}` : `NULL`) + ` AS ${name}`;
  const select = `SELECT m.ROWID AS rowid, m.guid AS guid, m.date AS date, m.text AS text, m.is_from_me AS is_from_me,
    m.service AS service, ${OPTIONAL.map(col).join(", ")}, h.id AS handle, c.guid AS chat
    FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
    LEFT JOIN chat_message_join j ON j.message_id = m.ROWID LEFT JOIN chat c ON c.ROWID = j.chat_id`;
  const prep = (sql) => {
    const s = db.prepare(sql);
    s.setReadBigInts(true);
    return s;
  };
  const attachments = hasTable(db, "message_attachment_join") && hasTable(db, "attachment");
  const recoverable = hasTable(db, "chat_recoverable_message_join");
  const q = {
    version: prep("PRAGMA data_version"),
    maxRow: prep("SELECT COALESCE(MAX(ROWID), 0) AS v FROM message"),
    maxDate: prep("SELECT COALESCE(MAX(date), 0) AS v FROM message"),
    maxRowBefore: prep("SELECT COALESCE(MAX(ROWID), 0) AS v FROM message WHERE date < ?"),
    after: prep(`${select} WHERE m.ROWID > ? ORDER BY m.ROWID LIMIT ?`),
    since: prep(`${select} WHERE m.date >= ? AND m.ROWID <= ? ORDER BY m.ROWID`),
    byGuid: prep(`${select} WHERE m.guid = ? LIMIT 1`),
    maxDelivered: have.has("date_delivered") ? prep("SELECT COALESCE(MAX(date_delivered), 0) AS v FROM message WHERE is_from_me = 1") : null,
    maxRead: have.has("date_read") ? prep("SELECT COALESCE(MAX(date_read), 0) AS v FROM message WHERE is_from_me = 1") : null,
    delivered: have.has("date_delivered") ? prep(`${select} WHERE m.is_from_me = 1 AND m.date_delivered > ? ORDER BY m.date_delivered`) : null,
    read: have.has("date_read") ? prep(`${select} WHERE m.is_from_me = 1 AND m.date_read > ? ORDER BY m.date_read`) : null,
    files: attachments
      ? prep(`SELECT a.mime_type AS type, a.total_bytes AS size, a.filename AS path FROM message_attachment_join x
          JOIN attachment a ON a.ROWID = x.attachment_id WHERE x.message_id = ? ORDER BY a.ROWID`)
      : null,
    maxRecovered: recoverable ? prep("SELECT COALESCE(MAX(rowid), 0) AS v FROM chat_recoverable_message_join") : null,
    recovered: recoverable
      ? prep(`SELECT r.rowid AS mark, m.guid AS guid, m.date AS date, c.guid AS chat FROM chat_recoverable_message_join r
          JOIN message m ON m.ROWID = r.message_id LEFT JOIN chat c ON c.ROWID = r.chat_id WHERE r.rowid > ? ORDER BY r.rowid`)
      : null,
    inRecovered: recoverable
      ? prep("SELECT 1 AS v FROM chat_recoverable_message_join r JOIN message m ON m.ROWID = r.message_id WHERE m.guid = ?")
      : null,
  };
  const one = (stmt, ...args) => (stmt ? (stmt.get(...args)?.v ?? 0n) : 0n);
  return {
    dataVersion: () => q.version.get().data_version,
    maxRowid: () => Number(one(q.maxRow)),
    maxDate: () => one(q.maxDate),
    maxRowidBefore: (date) => Number(one(q.maxRowBefore, date)),
    rowsAfter: (rowid, limit) => q.after.all(BigInt(rowid), BigInt(limit)),
    rowsSince: (date, rowid) => q.since.all(date, BigInt(rowid)),
    rowByGuid: (guid) => q.byGuid.get(guid),
    maxDelivered: () => one(q.maxDelivered),
    maxRead: () => one(q.maxRead),
    deliveredAfter: (mark) => (q.delivered ? q.delivered.all(mark) : []),
    readAfter: (mark) => (q.read ? q.read.all(mark) : []),
    files: (rowid) => (q.files ? q.files.all(BigInt(rowid)) : []),
    maxRecovered: () => Number(one(q.maxRecovered)),
    recoveredAfter: (mark) => (q.recovered ? q.recovered.all(BigInt(mark)) : []),
    isRecovered: (guid) => (q.inRecovered ? q.inRecovered.get(guid) !== undefined : false),
  };
}
