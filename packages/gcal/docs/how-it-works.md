# How it works

This page describes what the code does today.

## One poll

For each calendar, in order, `poll()` does:

1. Sync the calendar (below).
2. Check the watch channel, and arm or replace it if needed. Skipped when no `address` is set.
3. After all calendars, return the feed: every known event of every calendar, keyed `<calendarId>/<eventId>`.

If a sync fails, the other calendars still run, and the first error is thrown at the end. A failed channel step is logged as a warning and does not fail the poll.

One call runs at a time: a refresh started by a push and a poll never overlap.

## Sync token

The first pass for a calendar lists everything (`events.list` with `showDeleted: true`, 250 per page) and stores the `nextSyncToken` Google returns. Every later pass lists with that token and applies only the changes. The cursor, including the page token while a listing is half read, is saved after each page, so a failure resumes where it stopped.

## Full listing

A full listing runs, in place of an incremental one:

- on the first pass, or when there is no stored token;
- when the last full listing is 24 hours old or older (a check on drift);
- when Google answers 410, meaning the sync token is no longer valid. The code reads a 410 as `err.code` or `err.response.status`.

A full listing compares the result with what was held. An event that is gone counts as cancelled. A cancelled occurrence of a repeating meeting stays in the feed in both listings, with `status: "cancelled"`, `recurringEventId` and `originalStartTime`.

## Poll interval

This package sets no poll interval. unpoll calls `poll()` on the schedule you give it. The only timers inside the package are the 24 hour full listing and the 24 hour channel renewal floor, both in `src/constants.mjs`.

## Watch channels

- One channel per calendar. `events.watch` is called with type `web_hook`, your address and a random 24 byte token.
- A channel is replaced when it has under 24 hours left, when `address` changed, or when the last sync failed with 404 or 410. A rate limit (429), a server error (5xx) or a network error leaves the channel in place.
- When a calendar is removed from `calendars`, its channels move to a retired list in the state, and the next poll stops them with `channels.stop`. Pings from them are refused from that point.
- The new channel is saved as pending before `events.watch` runs, goes live first, and only then is the old one stopped with `channels.stop`. A channel that cannot be stopped stays on a retired list, and stays accepted, until a later poll stops it. A 404 on stop counts as stopped.
- If `events.watch` fails, the pending channel is cleared and polling carries on.

## Pushes

`parse(body, headers)` refuses a push that has a body, or whose channel id and token do not both match an accepted channel (current, pending or retired). Every candidate is compared in full, in constant time. Unless the state is `sync`, an accepted push starts a refresh of that calendar with the stored sync token. `toInputs()` then gives one notice with `dataschema: "urn:unpoll-gcal:push"`, or nothing for `sync`.

## dedupkey

| Case | Key |
|---|---|
| Live event | `<calendarId>/<eventId>@<etag>` |
| Cancelled event | `<calendarId>/<eventId>#cancelled@<first 16 hex characters of the SHA-256 of the sync token the cancellation was found with>` |
| Push notice | `<calendarId>/push@<channelId>:<message number>`, or the state and expiration when there is no message number |

## State

The state file holds, per calendar, the cursor, the time of the last full listing, the known events, the channel, the pending channel and the retired channels, plus a record of the last 1000 cancelled events and the channels of removed calendars that are not stopped yet. It is written through a temporary file with mode 600. Without it, the next pass is a full listing.
