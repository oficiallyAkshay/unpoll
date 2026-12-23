# unpoll-whatsapp

WhatsApp source for [unpoll](../../README.md). It compares the whole message store of the WhatsApp desktop app on every poll and delivers every change of a message as one CloudEvents event. Private until its release (`"private": true`).

The adapter reads the store only through `node:sqlite`, opened read-only in one place (`src/store.mjs`). It has no dependency. Names of tables and columns are in `src/schema.mjs`.

## Options

| Option | Meaning |
|---|---|
| `path` | The store file (`ChatStorage.sqlite`). Required. |
| `account` | Account name on every event (default `primary`). |
| `stateFile` | State file, mode 600. Without it, state stays in memory. |
| `backfillDays` | Report the messages of the last n days on the first run. Default 0: nothing old. |
| `confirmMs` | How long a much smaller read waits before it counts as real. Default 10 minutes. |

## Events

`poll()` gives `{ "<chat row>/<stanza id>": fingerprint }` for every message row. The fingerprint is a hash of the text, type, status, receipt blob and reactions. If `PRAGMA data_version` did not change, `poll()` returns the last feed with no read of any message.

| Type | When | Data |
|---|---|---|
| `message.created` | A row is new to unpoll | `chatId`, `stanzaId`, `text`, `status`, `messageType`; `meta.late: true` when its date is older than rows already seen |
| `message.edited` | The text hash changed | as above |
| `message.unsent` | The message type became revoked | no text |
| `message.deleted` | The row is gone | `chatId` (or only `chatRow` when the chat is gone), `stanzaId` |
| `reaction.added`, `reaction.removed` | The set of reactions changed | `reactionCount`, `reactionHashes` (hashes, not emoji) |
| `receipt.delivered`, `receipt.read` | The status or the receipt blob changed | `status` |

## Errors

- No Full Disk Access: `code: "auth"`.
- The app is closed, or the file is missing or locked: `code: "read-error"`.
- A missing table or column: an error that names it. Never a mass delete.
- An empty read after a read with rows: an error, 0 events.
- A read with less than half of the saved rows: an error, 0 events. If a read 10 minutes later gives the same rows, the deletes are reported.

## State

Saved state holds hashes and small numbers only, keyed by the store's own chat row and the stanza id. A chat id (it can be a phone number) and a message text are never saved, logged or put in an error text.

## What the store cannot show

- A message that changed in two ways between two polls gives one event; the first of unsent, edited, reaction, receipt wins.
- The text before an edit, and the emoji of a removed reaction, are not kept (hashes only).
- The names of tables for reactions, receipts and the revoked type are assumed from the desktop store; if the store has no reaction table, no reaction event is made. These names were not checked against a live probe.
- A message read before this adapter ran, and then deleted, is reported as deleted, but a message created and deleted between two polls is never seen.
