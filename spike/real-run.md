# Real run: unpoll against live Google

This note records the runs of unpoll against real Google, next to the spike record (`spike/spike.md`). It gives what ran, what each fault did, the verifiers' checks and the defects found.

**Date.** 2026-12-22, all times UTC. Run 1 (08:00 to 08:10) had Gmail only. Run 2 (09:49 to 10:10) ran both adapters, after the fixes for the two defects of run 1 were merged.

**Route.** Route B, as the spike records: the test Google Cloud project has billing off, so there is no Pub/Sub topic and no Gmail watch. Gmail ran in poll mode. Calendar ran in poll mode with real watch channels, whose address was a dead end on purpose (below).

**Grants.**

| Adapter | Grant | What was read |
|---|---|---|
| unpoll-gmail | The test mailbox, `gmail.readonly`, on the project's OAuth client. | Inbox history, message headers, profile. |
| unpoll-gcal | The test mailbox has no Calendar grant. A second account on the same OAuth client has one; it was used, read only, on two calendars and nothing else. | A public holiday calendar, and a throwaway calendar made for the run (no attendees, so nothing was sent; deleted after the run). |

**Hosts called.** `oauth2.googleapis.com`, `gmail.googleapis.com` and `www.googleapis.com` (Calendar). The harness refused every other host. No mail, invite or message was sent. The only writes were the throwaway calendar, its test events and the watch channels on it.

**Watch address.** `https://unpoll-real-run.invalid/hook`. Google accepts it, and a `.invalid` name never resolves, so no notification reaches anyone. So the channels are real (created, expired, stopped), but no push was received: every change came in through the poll.

## Setup

unpoll ran from this repository (Node 22.23) with `unpoll run`, a 30 second poll interval, a deliver command and an alert command. The deliver command kept only ids, keys and times. No address, subject or message text was written to the record.

- **Gmail** ran from a settings file alone in run 2: the module path, `account`, `oauth.clientId` and `acceptFilter: keep-everything`, with the refresh token and client secret in the environment. `unpoll doctor` with the token missing failed on that line by name. (Run 1 needed a wrapper module: defect 1.)
- **Calendar** could not run from a settings file alone in run 2 (defect 3, fixed since), so a small module built the Calendar client with `fetch` and gave it to `create()`. The package code ran unchanged. The same module could slow one page read, to place a kill, and ask Google for a 120 s channel (`params.ttl`).

## Results, Gmail

| Case | What was done | Result |
|---|---|---|
| Cold first run (run 2) | Empty state folder, settings file only. | Running 0.08 s after start; the start cursor was saved within 1 s. |
| First event (run 2) | Run stopped, saved cursor set 40 inbox messages back, run started. | First event delivered **4.5 s** after start, including the token refresh. |
| Cold first run (run 1) | Start cursor set 30 messages back through the wrapper. | First event **5.4 s** after start; the read took 5.0 s (1 history page, 30 message reads). |
| Flood with the bound (run 2) | The 40 message batch, `senderLimit` 5. One address sent 31 of the 40. | **14 delivered** (5 from that address, 9 from others), **26 capped**, 1 `sender-capped` alert, `capped: 26` in the health report. No repeat. |
| Live mail (run 1) | The run kept going. | One new message was delivered in the next read (241 ms). |
| Idle memory | Resident memory every 30 s while idle. | Run 2: **46 to 53 MB** (45.9, 50.6, 50.5, 50.3, 52.5, 51.3, 48.4). Run 1: 43 to 60 MB. |
| Paused process (run 1) | `SIGSTOP` for 180 s, six poll intervals, then `SIGCONT`. | The next read ran 0.6 s after the resume and missed nothing. No alert, no crash. Gmail has no channel on route B, so this pause is not past a channel expiry; Calendar's is (below). |
| 404 recovery (run 1) | Saved cursor set to history id 1; then a start cursor four and a half months old. | Gmail answered **404** both times. The source read the profile and saved its position (1.4 s); reads went on. |
| Kill in a batch (run 1) | `SIGKILL` while the messages of a 40 message batch were read; restart. | Nothing was saved before the kill. The restart read the batch again: **40 delivered, 40 distinct**. |
| Kill in delivery (run 1) | `SIGKILL` after the first delivery; restart. | **41 deliveries, 40 distinct events**: one was delivered twice, as at-least-once delivery allows. |
| Kill between history pages | Not run. | A week of this mailbox's history fits in one page (42 entries; a page holds 100). Making more mail needs a send or a write grant. Calendar's kill between pages ran instead. |

## Results, Calendar

| Case | What was done | Result |
|---|---|---|
| Cold first run, large calendar | Holiday calendar, 317 events, empty state. | First full listing (2 pages, 250 and 67) done **0.8 s** after start. The first poll saves the feed and makes no event, as the adapter guide says. |
| Cold first run to first event | Throwaway calendar, empty; one event added 4 s after start. | First poll 0.7 s after start. First event delivered **31.4 s** after start, 27 s after the change: one poll interval, since no push is received. |
| 410 recovery | Holiday calendar: Google answered **410 `fullSyncRequired`** to every sync token it gave, even one a second old. A made-up sync token gave the same. | Each 410 fell back to a full listing (0.6 to 0.8 s); no event was made from it. On the throwaway calendar the same incremental call answered 200. So on a holiday calendar every poll is a full listing. |
| Channel expiry and paused process | 120 s channel armed 09:52:57. `SIGSTOP` at 09:53:18; two events added at 09:53:30; `SIGCONT` at 09:56:20, 203 s later and 83 s after the channel expired. | The poll ran **0.2 s** after the resume. It delivered **both events**, armed a new channel and stopped the expired one. No alert, no crash. |
| Flood | 300 events added to the throwaway calendar while unpoll was stopped (100 s at 3 a second). | Read as one incremental listing of 2 pages (250 and 50) and delivered in **15.2 s**. No bound applied: the Calendar adapter names no sender (defect 5). |
| Kill between pages | The same flood. `SIGKILL` after page 1 was saved (253 items and the page token in the state file) and before page 2 was read; restart. | The restart read page 2 from the saved page token. **303 delivered, 303 distinct** (the 300 and the 3 before), nothing lost. |
| Idle memory | Resident memory every 30 s. | **36 to 61 MB** (54.8, 60.7, 39.1, 50.7, 47.9, 36.1), with 303 to 305 events held. |
| Short channels | With a 120 s channel, every poll armed a new channel and stopped the old one (8 channels in run 2), since the adapter re-arms a channel with under 24 hours left. | Correct for a test channel; Google's default channel lasts longer than a day, so this does not happen in normal use. |
| Holiday calendar push | `events.watch` on a holiday calendar. | Google answered **400 `pushNotSupportedForRequestedResource`**. So the channel cases ran on the throwaway calendar. |

## Verifiers, checked the same day

| Verifier | Planted failure | Flagged | Real run |
|---|---|---|---|
| The kit (`runKit`), Calendar | `poll()` gives an item with a `Date` in it. | **Yes**, 10:00:13: "the items do not survive JSON unchanged" (8 steps, 7 pass). | Live throwaway calendar, a real channel and a push sample: **11 of 11** steps pass (10:00:18). |
| The kit, Gmail | `readAfter()` gives a `null` cursor. | **Yes**, 10:00:29 (and 08:05 in run 1): "readAfter() did not give a cursor that survives JSON unchanged". | Run 1, live Gmail through the cursor feed: **9 of 9** steps pass (08:05). Run 2's live Gmail kit result was not kept. |
| The redaction script (`scripts/redact.mjs`) | A copy of the run summary with a token shape, a made-up address and a snippet. | **Yes**, 10:00:57 (and 08:09 in run 1): one token, one address and one text mark. | The run summary (counts and times only): no mark, same content. |

The Calendar kit first failed its push step on a source with no `address`: the source still offers `parse()`, and with no channel it refuses every push. That is defect 4.

## Defects

Each has its own fix ticket that blocks the ticket of this run. All five fixes are merged. Defects 1 and 2 were run live again in run 2; the fixes for defects 3, 4 and 5 were merged after run 2 and are checked by their own tests, not by a third live run.

1. **Fixed (run 1).** unpoll-gmail could not deliver mail through unpoll: it had no cursor feed and unpoll gave no intake for its `run(intake)`. It now gives `startCursor()` and `readAfter()`, and run 2 ran it from a settings file alone.
2. **Fixed (run 1).** No bound per sender address. `senderLimit` now caps one address in a window; run 2 shows 26 of 40 capped and reported.
3. **Fixed (after run 2).** unpoll-gcal could not run from a settings file. `create()` needs a Calendar client object with `events.list`, which JSON cannot give, so `unpoll run` with the package named in a settings file stops with a settings error. Expected: like Gmail, an `oauth` setting (client id, with the refresh token and secret from the environment) builds the client.
4. **Fixed (after run 2).** A poll-only unpoll-gcal still took pushes. With no `address`, the source still has `parse()` and `toInputs()`. So `unpoll doctor` fails "a source takes pushes and no token is set", `unpoll run` needs `UNPOLL_TOKEN` and opens a push listener it never uses, and the kit fails "parse() reads a valid push". Expected: with no `address`, the source has no `parse()` or `toInputs()`, as the Gmail source has none without its push settings.
5. **Fixed (after run 2).** unpoll-gcal named no sender, so a Calendar flood was never bounded. 300 events from one organizer went through whole. Expected: each event gives the organizer's (or else the creator's) address as `sender`, so `senderLimit` caps it.

## Contacts run

**Date.** 2026-12-23, times in UTC offsets from the start of each case. Poll interval 15 s.

**Grant.** A test account, `contacts.readonly` and `contacts` (the second only to make and delete the throwaway contacts). unpoll-gcontacts read only; the harness made the writes.

**Route.** `unpoll run` from this repository, unpoll-gcontacts started from a settings file alone: `oauth.clientId`, with the refresh token and client secret in the environment. A local forwarder in front of `people.googleapis.com` counted each read and its status; it kept no body. The account held 5 contacts before and after the run. The only writes were 4 throwaway contacts (1 + 3), all deleted; no contact of the account was changed.

| Case | What was done | Result |
|---|---|---|
| Cold first run | Empty state folder, settings file only. | State saved **0.4 s** after start, mode 600, 5 contacts held, 1 full read. **0 events**, also after 2 more polls (2 incremental reads, all 200). |
| Create | One throwaway contact made. | **1 event**, 10.7 s later (one poll interval). No repeat in the next 2 polls. |
| Update | The same contact's name changed. | **1 event**, 25.4 s later. No repeat in the next 2 polls. |
| Delete | The same contact deleted. | **1 event** with `deleted: true`, 10.1 s later. No repeat. Totals: 3 events, 3 distinct. |
| Sync token Google does not accept | Run stopped, saved token replaced with a made-up one, run started. Same answer to an empty and a short token, asked directly. | Google answered **400 `INVALID_ARGUMENT`** ("Request contains an invalid argument."): no `EXPIRED_SYNC_TOKEN`, no 410. Before the fix (defect 1) every poll failed with that 400 and the source never recovered (4 failed reads in 50 s). After it: 1 refused read, then **1 full read (200) with 0 events**, 5 contacts held, then incremental reads (200). |
| Truly expired token | Not run. | Google expires a token only after about 7 days, so none could be made in a run. The 400 `EXPIRED_SYNC_TOKEN` and 410 paths rest on the fake and the documented answer, as before. |
| Kill during delivery | 3 throwaway contacts made; the deliver command held for 20 s; `SIGKILL` after the first delivery; restart. | The restart delivered the rest at once: **4 deliveries, 3 distinct** (one repeated, as at-least-once delivery allows). Then the 3 contacts deleted: **3 delete events**. |
| Idle memory | Resident memory every 30 s, idle, 5 minutes. | **47 to 58 MB** (57.1, 57.7, 57.9, 51.5, 54.3, 51.9, 54.5, 54.9, 52.9, 47.3). 3 events held. |

## Contacts defects

1. **Fixed here, with tests.** A sync token that Google does not accept at all (damaged or made up) is answered **400 `INVALID_ARGUMENT`**, which unpoll-gcontacts did not take for an expired token. Every poll failed with that 400 and never made the full read. Now the client names that reason and the sync takes it as a refused token: one full read, no event for unchanged contacts. A 400 on the full read too is an error, not a loop of full reads. Tests: `gcontacts.test.mjs` (2) and `client.test.mjs` (1).
