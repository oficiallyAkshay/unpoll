import { createHash } from "node:crypto";
import { createFileStore } from "unpoll";
import { DELIVERED_STATUS, EPOCH_OFFSET_S, READ_STATUS, REVOKED_TYPE } from "./schema.mjs";
import { dataVersion, defaultOpen, openStore, readChat, readMessage, readStore } from "./store.mjs";

// unpoll refuses a module built for another version.
export const apiVersion = 1;

const DAY_S = 86400;
const OWN_CODES = new Set(["auth", "read-error", "config"]);
const hash = (x) => createHash("sha256").update(x).digest("hex").slice(0, 16);
const fail = (message, code = "read-error") => Object.assign(new Error(message), { code });
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const idOf = (chat, stanza) => `${chat}/${stanza}`;
const splitId = (id) => {
  const at = id.indexOf("/");
  return [Number(id.slice(0, at)), id.slice(at + 1)];
};

// What is kept of one message row: hashes and small numbers, never the text.
function record(row, reactions) {
  const x = [...new Set(reactions.map((r) => hash(`${r.sender}\0${r.emoji}`)))].sort();
  return {
    t: hash(row.text ?? ""),
    y: Number(row.type ?? 0),
    s: Number(row.status ?? 0),
    r: row.receipt ? hash(row.receipt) : "",
    x,
    d: Number(row.date ?? 0),
  };
}
const fingerprintOf = (r) => hash(`${r.t}|${r.y}|${r.s}|${r.r}|${r.x.join(",")}`);

// Build the WhatsApp source: it reads the whole message store of the desktop app,
// read-only, and gives every message row as id -> fingerprint. unpoll compares
// that with its last snapshot, and toEvent names what changed.
//
// options:
//   path          the store file (ChatStorage.sqlite).
//   account       the account name set on every event (default: "primary").
//   stateFile     path of the state file (mode 600): hashes only. Without it state stays in memory.
//   backfillDays  report the messages of the last n days on the first run (default 0: nothing old).
//   confirmMs     how long a much smaller read waits before it is taken as real (default 10 minutes).
//   store         a { read, write } pair that replaces the state file (tests).
//   openDatabase  replaces how the store is opened (tests); it always gets { readOnly: true }.
//   now           replaceable for tests.
export async function create(options = {}) {
  const { path, account = "primary", stateFile, backfillDays = 0, confirmMs = 600000, openDatabase = defaultOpen, now = () => Date.now() } = options;
  if (typeof path !== "string" || path === "") throw new TypeError("path must name the WhatsApp store file");
  if (!Number.isFinite(backfillDays) || backfillDays < 0) throw new TypeError("backfillDays must be 0 or more");

  let state = { rows: null, count: 0, maxDate: 0, suspect: null, backfillFrom: null };
  const store = options.store ?? (stateFile ? createFileStore({ path: stateFile }) : null);
  if (store) {
    try {
      state = { ...state, ...(await store.read()) };
    } catch {
      throw fail("the state file could not be read", "config");
    }
  }
  let dirty = false;
  // State is marked changed as changes are reported and written once, at the
  // start of the next poll, never per event. Writes go one after the other; a
  // failed one leaves the state marked unsaved, so the next poll tries again.
  let writing = Promise.resolve();
  const flush = () => {
    if (!dirty || !store) return writing;
    dirty = false;
    const snapshot = structuredClone(state);
    const write = writing.then(() => store.write(snapshot));
    writing = write.catch(() => {
      dirty = true;
    });
    return write;
  };
  const touch = () => {
    dirty = true;
  };

  let db = null;
  let current = new Map(); // id -> record of the last read, in memory
  let feed = null;
  let version = null;
  let maxPrev = state.maxDate;
  const handle = () => (db ??= openStore(path, openDatabase));
  const reset = () => {
    try {
      db?.close();
    } catch {}
    db = null;
    version = null;
  };

  const source = {
    name: "whatsapp",

    async poll() {
      await flush();
      try {
        const conn = handle();
        if (feed && version !== null && dataVersion(conn) === version) return feed;
        const rows = new Map();
        const nextFeed = {};
        const all = createHash("sha256");
        let maxDate = state.maxDate;
        const v = readStore(conn, (row, reactions) => {
          if (typeof row.stanza !== "string" || row.stanza === "") return;
          const id = idOf(row.chat, row.stanza);
          const rec = record(row, reactions);
          rows.set(id, rec);
          const fp = fingerprintOf(rec);
          nextFeed[id] = fp;
          all.update(`${id}=${fp};`);
          if (rec.d > maxDate) maxDate = rec.d;
        });
        const signature = all.digest("hex");
        const size = rows.size;
        if (state.count > 0 && size === 0) throw fail("the WhatsApp store read gave no message; the last read held some");
        if (state.count > 0 && size < state.count / 2) {
          const t = now();
          const same = state.suspect && state.suspect.signature === signature;
          if (!same) {
            state.suspect = { signature, at: t };
            touch();
          }
          if (t - state.suspect.at < confirmMs) throw fail("the WhatsApp store read gave far fewer messages than the last one; trying again later");
        }
        state.suspect = null;
        current = rows;
        maxPrev = state.maxDate;
        state.maxDate = maxDate;
        state.count = size;
        let out = nextFeed;
        feed = nextFeed;
        version = v;
        if (state.rows === null) {
          // The first run: what is there is the baseline, except what backfillDays asks to report.
          const from = backfillDays > 0 ? now() / 1000 - EPOCH_OFFSET_S - backfillDays * DAY_S : null;
          state.backfillFrom = from;
          state.rows = {};
          if (from !== null) out = {};
          for (const [id, rec] of rows) {
            if (from !== null && rec.d >= from) continue;
            state.rows[id] = { rec, fp: nextFeed[id] };
            if (from !== null) out[id] = nextFeed[id];
          }
          // A backfill holds the recent messages back from this first feed: the next poll returns the full feed and reports them.
        }
        touch();
        return out;
      } catch (err) {
        if (err?.code !== "auth") reset();
        // Only the reader's own errors pass on: a database error can quote a row.
        throw OWN_CODES.has(err?.code) ? err : fail("the WhatsApp store could not be read");
      }
    },

    toEvent(change) {
      const [chatRow, stanza] = splitId(change.id);
      const known = state.rows?.[change.id] ?? null;
      let conn = null;
      try {
        conn = handle();
      } catch {}
      if (change.kind === "deleted") {
        const chatId = conn ? readChat(conn, chatRow) : null;
        if (state.rows) delete state.rows[change.id];
        touch();
        return {
          account,
          subject: chatId ?? `chat-row:${chatRow}`,
          type: "message.deleted",
          dataschema: "urn:unpoll-whatsapp:message",
          dedupkey: `${change.id}#deleted@${known?.fp ?? ""}`,
          data: { chatRow, ...(chatId ? { chatId } : {}), stanzaId: stanza },
        };
      }
      const rec = current.get(change.id);
      const replay = known && known.fp === change.fingerprint && known.kind;
      const kind = replay || kindOf(change.kind, known?.rec, rec);
      const late = replay ? known.late === true : change.kind === "created" && rec.d < maxPrev && !(state.backfillFrom != null && rec.d >= state.backfillFrom);
      const row = conn ? readMessage(conn, chatRow, stanza) : null;
      const data = {
        chatRow,
        ...(row?.chatId ? { chatId: row.chatId } : {}),
        stanzaId: stanza,
        status: rec.s,
        messageType: rec.y,
      };
      if (kind === "message.created" || kind === "message.edited") data.text = row?.text ?? "";
      if (kind.startsWith("reaction.")) {
        data.reactionCount = rec.x.length;
        if (known?.rec) data.reactionHashes = kind === "reaction.added" ? rec.x.filter((h) => !known.rec.x.includes(h)) : known.rec.x.filter((h) => !rec.x.includes(h));
      }
      if (late) data.meta = { late: true };
      state.rows ??= {};
      state.rows[change.id] = { rec, fp: change.fingerprint, kind, ...(late ? { late: true } : {}) };
      touch();
      return {
        account,
        subject: row?.chatId ?? `chat-row:${chatRow}`,
        type: kind,
        ...(kind === "message.created" ? { time: new Date((rec.d + EPOCH_OFFSET_S) * 1000).toISOString() } : {}),
        dataschema: "urn:unpoll-whatsapp:message",
        dedupkey: `${change.id}#${kind}@${change.fingerprint}`,
        untrusted: kind === "message.created" || kind === "message.edited",
        data,
      };
    },
  };
  return source;
}

// Name one change by what differs from the last reported record. When several
// parts changed at once, the first of these wins: unsent, edited, reaction, receipt.
function kindOf(change, before, now) {
  if (change === "created") return "message.created";
  if (!before) return "message.edited";
  if (now.y === REVOKED_TYPE && before.y !== REVOKED_TYPE) return "message.unsent";
  if (now.t !== before.t) return "message.edited";
  if (!sameList(now.x, before.x)) return now.x.some((h) => !before.x.includes(h)) ? "reaction.added" : "reaction.removed";
  if (now.s !== before.s || now.r !== before.r) return now.s >= READ_STATUS ? "receipt.read" : now.s >= DELIVERED_STATUS ? "receipt.delivered" : "message.edited";
  return "message.edited";
}
