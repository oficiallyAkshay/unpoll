// Turns rows of the Messages store into event inputs, and moves the cursor.
//
// The cursor is plain JSON and is the only state: the last ROWID read, the
// newest message date seen, the delivered and read marks of own messages, the
// mark of the recoverable-delete table, and a window of the messages sent in the
// last 20 minutes (GUID -> ROWID, date and a hash of what can still change). It
// holds no text, chat id or handle. Apple dates are strings of nanoseconds, so
// no digit is lost in JSON.
import { createHash } from "node:crypto";
import { bodyOf, summaryKeys } from "./body.mjs";

// Apple dates count nanoseconds from 2001-01-01 UTC.
const APPLE_EPOCH_MS = 978307200000n;
const NS_PER_MS = 1000000n;
const EDIT_WINDOW_MS = 20 * 60 * 1000;

export const appleNow = (ms) => (BigInt(Math.trunc(ms)) - APPLE_EPOCH_MS) * NS_PER_MS;
const isoOf = (apple) => new Date(Number(BigInt(apple) / NS_PER_MS + APPLE_EPOCH_MS)).toISOString();
const big = (x) => (x == null ? 0n : BigInt(x));
const max = (a, b) => (a > b ? a : b);

// Reaction kinds by associated_message_type (2000..2006 add, 3000..3006 remove).
const REACTIONS = ["love", "like", "dislike", "laugh", "emphasize", "question", "emoji", "sticker"];
const reactionOf = (type) => REACTIONS[(type % 1000)] ?? "other";

// What of a message can still change after it was sent: its body, edit and
// unsend stamps, and the summary blob. Only the hash is kept.
function stateHash(row) {
  const keys = [...summaryKeys(row.message_summary_info)].sort().join(",");
  const parts = [bodyOf(row), String(big(row.date_edited)), String(big(row.date_retracted)), keys];
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

// A store row once per message: the chat join can repeat a row.
function unique(rows) {
  const seen = new Set();
  return rows.filter((r) => (seen.has(r.rowid) ? false : seen.add(r.rowid)));
}

export function createFeed({ queries, account, now, maxRowsPerRead }) {
  const input = (type, row, key, data, extra = {}) => ({
    account,
    subject: "messages",
    type,
    time: isoOf(row.date ?? 0n),
    dedupkey: `imessage:${row.guid}:${key}`,
    dataschema: `urn:unpoll-imessage:${type}`,
    data,
    ...extra,
  });

  const base = (row) => ({
    guid: row.guid,
    rowid: Number(row.rowid),
    date: String(big(row.date)),
    fromMe: big(row.is_from_me) === 1n,
    chat: row.chat ?? null,
    handle: row.handle ?? null,
    service: row.service ?? null,
  });

  const files = (row) =>
    queries.files(row.rowid).map((f) => ({ type: f.type ?? null, size: f.size == null ? null : Number(f.size), name: f.path ? String(f.path).split("/").pop() : null }));

  const message = (type, row, key, extra = {}) => {
    const fromMe = big(row.is_from_me) === 1n;
    return input(type, row, key, { ...base(row), text: bodyOf(row), attachments: files(row), ...extra }, fromMe ? {} : { untrusted: true });
  };

  const change = (row, hash) => {
    if (big(row.date_retracted) > 0n) return [input("message.unsent", row, "unsent", { ...base(row), dateUnsent: String(big(row.date_retracted)) })];
    if (big(row.date_edited) > 0n) return [message("message.edited", row, `edited:${hash}`, { dateEdited: String(big(row.date_edited)) })];
    return [];
  };

  const windowEntry = (row) => ({ r: Number(row.rowid), d: String(big(row.date)), h: stateHash(row) });

  // The first cursor: the newest row now, or the newest row older than the
  // backfill. The marks start at the newest stamps, so nothing old is reported.
  function start({ backfillDays } = {}) {
    const nowApple = appleNow(now());
    const rowid = backfillDays ? queries.maxRowidBefore(nowApple - BigInt(backfillDays) * 86400000n * NS_PER_MS) : queries.maxRowid();
    const window = {};
    for (const row of unique(queries.rowsSince(nowApple - BigInt(EDIT_WINDOW_MS) * NS_PER_MS, queries.maxRowid()))) {
      if (Number(row.rowid) <= rowid && !(big(row.associated_message_type) >= 2000n)) window[row.guid] = windowEntry(row);
    }
    return {
      v: 1,
      rowid,
      newest: backfillDays ? "0" : String(queries.maxDate()),
      delivered: String(queries.maxDelivered()),
      read: String(queries.maxRead()),
      recovered: queries.maxRecovered(),
      window,
    };
  }

  function read(cursor) {
    const next = structuredClone(cursor);
    const inputs = [];
    const nowApple = appleNow(now());
    const windowStart = nowApple - BigInt(EDIT_WINDOW_MS) * NS_PER_MS;

    // Rows past the ROWID: messages and reactions.
    let newest = big(cursor.newest);
    const rows = queries.rowsAfter(cursor.rowid, maxRowsPerRead);
    for (const row of unique(rows)) {
      next.rowid = Number(row.rowid);
      const date = big(row.date);
      const type = Number(big(row.associated_message_type));
      if (type >= 2000 && type < 4000) {
        const added = type < 3000;
        inputs.push(
          input(added ? "reaction.added" : "reaction.removed", row, added ? "reaction" : "reaction-removed", {
            ...base(row),
            target: String(row.associated_message_guid ?? "").replace(/^(p:\d+\/|bp:)/, ""),
            reaction: reactionOf(type),
            emoji: row.associated_message_emoji ?? null,
          }),
        );
        continue;
      }
      const late = date < newest;
      inputs.push(message("message.created", row, "created", late ? { meta: { late: true } } : {}));
      newest = max(newest, date);
      if (date >= windowStart && cursor.window[row.guid] === undefined) {
        const entry = windowEntry(row);
        next.window[row.guid] = entry;
        inputs.push(...change(row, entry.h));
      }
    }
    next.newest = String(newest);

    // Messages of the last 20 minutes, kept in the cursor, so an edit or an
    // unsend is seen also when the reader was off while it happened.
    for (const [guid, held] of Object.entries(cursor.window)) {
      const row = queries.rowByGuid(guid);
      if (row === undefined) {
        inputs.push(input("message.deleted", { guid, date: big(held.d) }, "deleted", { guid, rowid: held.r, date: held.d, recoverable: false }));
        delete next.window[guid];
        continue;
      }
      const hash = stateHash(row);
      if (hash !== held.h) {
        inputs.push(...change(row, hash));
        next.window[guid] = { ...held, h: hash };
      }
    }
    for (const [guid, held] of Object.entries(next.window)) if (big(held.d) < windowStart) delete next.window[guid];

    // Deletes kept in the store's recoverable-delete table, of any age.
    for (const row of queries.recoveredAfter(cursor.recovered)) {
      next.recovered = max(next.recovered, Number(row.mark));
      inputs.push(input("message.deleted", row, "deleted", { guid: row.guid, date: String(big(row.date)), chat: row.chat ?? null, recoverable: true }));
      delete next.window[row.guid];
    }

    // Receipts of own messages, past the marks.
    for (const [type, key, rows] of [
      ["receipt.delivered", "delivered", queries.deliveredAfter(big(cursor.delivered))],
      ["receipt.read", "read", queries.readAfter(big(cursor.read))],
    ]) {
      const field = key === "delivered" ? "date_delivered" : "date_read";
      for (const row of unique(rows)) {
        const stamp = big(row[field]);
        next[key] = String(max(big(next[key]), stamp));
        inputs.push({ ...input(type, row, key, { ...base(row), [key === "delivered" ? "dateDelivered" : "dateRead"]: String(stamp) }), time: isoOf(stamp) });
      }
    }
    // A full page leaves rows past it for the next read.
    return { inputs, cursor: next, more: rows.length >= maxRowsPerRead };
  }

  return { start, read };
}
