# unpoll-imessage

The iMessage source for unpoll. It reads the Messages store (`chat.db`) on a Mac, read-only, and gives each change as one event. Not released yet.

## Use

```json
{ "name": "imessage", "instance": "main", "module": "unpoll-imessage", "pollIntervalMs": 1000, "options": { "backfillDays": 1 } }
```

The program that runs unpoll needs Full Disk Access (System Settings, Privacy & Security). Without it, `create()` throws an error with `code: "auth"`. A store that is not at the path throws `code: "config"`.

| Option | Default | What it does |
|---|---|---|
| `path` | `~/Library/Messages/chat.db` | The store to read |
| `account` | `me` | The account name on every event |
| `backfillDays` | none | The first read also reports the messages of these days; without it, the first read reports nothing old |
| `maxRowsPerRead` | 500 | The most new rows one read takes |
| `log` | none | A function that takes `{ level, message, fields }` |

## How it reads

- The store is opened read-only through `node:sqlite`, in one place (`src/store.mjs`). Nothing writes to it.
- A read looks at rows only when the store's `data_version` changed since the last read.
- Then it reads the rows past the saved ROWID, the messages of the last 20 minutes, and the delivered and read stamps of own messages past the saved marks.
- Apple dates are read as BigInt and given as strings of nanoseconds, so no date loses digits.
- unpoll saves each batch to its journal before it saves the cursor. A stop between the two reads the same batch again, and the same dedup keys are dropped.
- A row that arrives late (an older date with a new ROWID) has `data.meta.late` set to `true`.
- The cursor holds ROWIDs, message GUIDs, marks and hashes only: no text, chat id or handle. No log line or error holds a message, a name or a number.

## Events

| Type | When | Data |
|---|---|---|
| `message.created` | A row past the ROWID | `guid`, `rowid`, `date`, `fromMe`, `chat`, `handle`, `service`, `text`, `attachments` (type, size, file name), `meta.late` when late |
| `message.edited` | The body or edit stamp of a message of the last 20 minutes changed | as created, and `dateEdited` |
| `message.unsent` | The unsend stamp of a message of the last 20 minutes is set | `guid`, `rowid`, `date`, `fromMe`, `chat`, `handle`, `service`, `dateUnsent` |
| `message.deleted` | A message of the last 20 minutes is gone from the store, or any message moved to Recently Deleted | `guid`, `date`, `recoverable` (`true` from Recently Deleted) |
| `reaction.added` | A tapback row (type 2000 to 2007) | the message fields, `target` (the GUID it reacts to), `reaction` (love, like, dislike, laugh, emphasize, question, emoji, sticker), `emoji` |
| `reaction.removed` | A removed tapback (type 3000 to 3007) | as added |
| `receipt.delivered` | An own message got its delivered stamp | the message fields, `dateDelivered` |
| `receipt.read` | An own message got its read stamp | the message fields, `dateRead` |

Edits and unsends made up to 20 minutes after sending are seen, also when the reader was off during that time: the cursor keeps those messages until a read after the window.

What the store cannot show, so the source does not report it:
- A message deleted for good (not moved to Recently Deleted) more than 20 minutes after it was sent: its row is gone, and the source keeps no list of older GUIDs to compare.
- A read receipt of a message from another person: the store holds only the stamps of own messages.
- Who reacted in a group, beyond the handle of the reaction row.

Messages bodies that are only in `attributedBody` (most rows on recent macOS) are decoded from the typedstream blob by `src/body.mjs`, with no dependency.
