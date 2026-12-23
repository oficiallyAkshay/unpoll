import { homedir } from "node:os";
import { join } from "node:path";
import { createFeed } from "./feed.mjs";
import { CodedError, createQueries, openStore } from "./store.mjs";

// unpoll refuses a module built for another version.
export const apiVersion = 1;

// The store is read once a second, and only when it changed.
export const pollIntervalMs = 1000;

const MAX_ROWS_PER_READ = 500;

// The iMessage source: a cursor feed over the Messages store (chat.db), opened
// read-only. A read looks at the store only when its data_version changed, and
// then reads the rows past the ROWID, the messages of the last 20 minutes (for
// edits, unsends and deletes) and the delivered and read stamps of own messages
// past the marks. unpoll saves each batch to its journal before the cursor, so a
// stop between the two reads the batch again and the same keys are dropped.
//
// options (plain JSON):
//   path             the store (default: ~/Library/Messages/chat.db)
//   account          the account name on every event (default: "me")
//   backfillDays     the first read also reports the messages of these days
//   maxRowsPerRead   the most new rows one read takes (default 500)
//   log              a function that takes { level, message, fields }
//   now              replaceable for tests
export function create(options = {}) {
  const {
    path = join(homedir(), "Library", "Messages", "chat.db"),
    account = "me",
    backfillDays,
    maxRowsPerRead = MAX_ROWS_PER_READ,
    log = () => {},
    now = () => Date.now(),
  } = options;
  if (typeof account !== "string" || account === "") throw new CodedError("config", "account must be a non-empty string");
  if (backfillDays !== undefined && !(Number.isSafeInteger(backfillDays) && backfillDays >= 1)) throw new CodedError("config", "backfillDays must be a whole number from 1 up");
  if (!(Number.isSafeInteger(maxRowsPerRead) && maxRowsPerRead >= 1)) throw new CodedError("config", "maxRowsPerRead must be a whole number from 1 up");

  const db = openStore(path);
  const queries = createQueries(db);
  const feed = createFeed({ queries, account, now, maxRowsPerRead });
  const say = (level, message, fields = {}) => log({ level, message, fields });

  // A store fault is passed on in fixed words with its code only: the SQLite
  // message can quote a row.
  const guarded = (job) => {
    try {
      return job();
    } catch (err) {
      say("warn", "a read of the Messages store failed", { code: err?.errcode ?? err?.code ?? null });
      throw new CodedError("read-error", `a read of the Messages store failed (${err?.errcode ?? err?.code ?? "no code"})`);
    }
  };

  // The last version and the cursor it gave: an unchanged store with the same
  // cursor reads no row.
  let seen = null;
  let reads = 0;

  return {
    name: "imessage",

    async startCursor() {
      return guarded(() => feed.start({ backfillDays }));
    },

    async readAfter(cursor) {
      return guarded(() => {
        const version = queries.dataVersion();
        const key = JSON.stringify(cursor);
        if (seen && seen.version === version && seen.key === key) {
          say("debug", "the Messages store did not change");
          return { inputs: [], cursor };
        }
        reads += 1;
        const { inputs, cursor: next, more } = feed.read(cursor);
        seen = more ? null : { version, key: JSON.stringify(next) };
        say("info", "the Messages store was read", { events: inputs.length, rowid: next.rowid });
        return { inputs, cursor: next };
      });
    },

    // How many reads looked at the store's rows.
    stats: () => ({ reads }),

    close: () => db.isOpen && db.close(),
  };
}
