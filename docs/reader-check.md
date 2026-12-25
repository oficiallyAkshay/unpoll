# Reader check

Packed commit: `634edd6be29b46e9389760c973f1178202d5f397`

Both readers were packed at that commit (`npm pack`), installed from the packed files into an empty folder together with the packed core, and loaded (`create` and `apiVersion` present). Each test name below was run on the same commit with `node --test` on its test file: iMessage 31 of 31, WhatsApp 25 of 25 (counts include the two tests added here). Each new test was seen to fail when its code was broken by hand. A test named in this file must exist: `test/reader-check.test.mjs` fails when one is missing.

Not checked: a real store, a release and the seven-day run (out of scope).

## iMessage (`packages/imessage/test/imessage.test.mjs`)

| # | Rule | Result | Test |
|---|---|---|---|
| 1 | Each event kind is reported once | pass | the kit passes the iMessage source for message.created; the kit passes the iMessage source for message.edited; the kit passes the iMessage source for message.unsent; the kit passes the iMessage source for message.deleted; the kit passes the iMessage source for reaction.added; the kit passes the iMessage source for reaction.removed; the kit passes the iMessage source for receipt.delivered; the kit passes the iMessage source for receipt.read |
| 2 | The store is opened read-only, in one place | pass | the store is opened read-only, in one place in the code |
| 3 | A restart in the middle of a delivery loses nothing and repeats nothing delivered | pass | a restart in the middle of a delivery loses no message |
| 4 | The first run reports nothing old unless `backfillDays` is set | pass | the first run reports nothing old, and backfillDays reports those days |
| 5 | A late row is reported with `meta.late` | pass | a late row (older date, new ROWID) is reported with meta.late |
| 6 | Unchanged `data_version` reads no message | pass | an unchanged data_version reads no message |
| 7 | No Full Disk Access gives `code: "auth"` | pass | a store without permission gives code auth, and a missing one code config |
| 8 | A planted text never reaches a log, an error or the saved state; no chat id or handle is saved | pass | a planted text never reaches a log, an error or the saved cursor |
| 9 | In the root `workspaces`, no dependency, under 100 KB packed | pass | the package is in the root workspaces, has no dependency and is under 100 KB packed |
| 13 | A body held only in `attributedBody` is read | pass | a body that is only in attributedBody is read |
| 14 | An edit or unsend within 20 minutes of sending is seen, also when the reader was off | pass | an edit and an unsend made while the reader was off are reported |
| 15 | Apple dates lose no digits | pass | a date past 2^53 nanoseconds keeps every digit |
| 16 | The cursor moves only after delivery succeeded | pass | the cursor moves only after delivery succeeded |

## WhatsApp (`packages/whatsapp/test/whatsapp.test.mjs`)

| # | Rule | Result | Test |
|---|---|---|---|
| 1 | Each event kind is reported once | pass | every event kind is named once |
| 2 | The store is opened read-only, in one place | pass | the store is only ever opened read-only |
| 3 | A restart in the middle of a delivery loses nothing and repeats nothing delivered | pass | a restart in the middle of a delivery loses nothing and repeats nothing delivered |
| 4 | The first run reports nothing old unless `backfillDays` is set | pass | the first run reports nothing old unless backfillDays is set |
| 5 | A late row is reported with `meta.late` | pass | a row that arrives late is reported with late set |
| 6 | Unchanged `data_version` reads no message | pass | an unchanged data_version reads no message |
| 7 | No Full Disk Access gives `code: "auth"` | pass | no permission gives code auth, and a missing store a read error |
| 8 | A planted text never reaches a log, an error or the saved state; no chat id or handle is saved | pass | a planted text or number never reaches an error or the state file |
| 9 | In the root `workspaces`, no dependency, under 100 KB packed | pass | the package is in the root workspaces, has no dependency and is under 100 KB packed |
| 10 | A missing column stops with an error that names it | pass | a missing column stops with an error that names it |
| 11 | An emptied or much smaller store gives an error and 0 events | pass | an emptied store gives an error and no event; a much smaller read waits, and the same rows 10 minutes later are real |
| 12 | 50,000 rows compare in under 2 seconds | pass | 50,000 rows compare in under 2 seconds |

Open faults: none
