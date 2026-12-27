# Adapters

An adapter is a module that turns one service's changes into unpoll events. Adapters for Gmail and Calendar are the packages unpoll-gmail and unpoll-gcal, in `packages/gmail` and `packages/gcal` of this repository. This guide is about the interface only.

Source contract and kit list: Experimental

## The module

A module exports two things:

- `apiVersion`: the number 1. unpoll refuses a module built for another version.
- `create(options)`: returns the source, or a promise of it. `options` is the `options` object of the settings entry. A throw is reported as a settings error (exit 3).

The module is named in the settings by its `module` field: a path starting with a dot, an absolute path, or a package name.

## The source

A source has a `name` (the adapter part of the event's `source` member, which is one URI built from the name, the instance and the account) and reads a feed (by polling or, optionally, by a cursor), takes pushes, or both. A source with none of these is refused, and so is one with only half of a pair, even beside a whole pair, or one that both polls and reads a cursor.

### Polling

- `poll({ signal })` resolves with an object mapping an id to an item. Items must survive JSON unchanged. The argument is optional to use: a `poll()` that takes none still works.
- A poll has one poll interval to finish, and never less than 30 seconds. After that it counts as failed, the next poll starts, and whatever the late call brings is ignored. `signal` is an `AbortSignal` that aborts when unpoll stops waiting for the poll: it ran out of time, or the run stops. Pass it to your network calls (for example `fetch(url, { signal })`) so that late calls end and do not pile up.
- `toEvent(change)` returns the event members the adapter knows: `account`, `subject`, `dataschema` (a URI), `data`, and optionally `type`, `time`, `dedupkey`, `untrusted`. Extra labels go inside `data`. It may also give `sender`, the address that caused the change: it is not an event member, and unpoll uses it only to cap the events of one address (`senderLimit` in the setup guide). Inputs of `readAfter` and `toInputs` may give it too. An input that uses a name from before 1.0 is refused with an invalid-event error that names the new field.

unpoll compares each poll with the last saved one and calls `toEvent` for each change. The change has an id, a kind, a revision and an optional fingerprint, and unpoll builds the default dedup key from them. The first poll only saves the feed and makes no events. The saved feed is committed after the events are saved, so a crash repeats changes, and the dedup key drops them.

### Cursor feed (optional, 1.1)

A source whose store is too large to read whole on every poll can read a cursor feed instead of `poll()` and `toEvent()`. A 1.0 source needs no change.

- `startCursor()` returns the first cursor, or a promise of it. unpoll calls it once per instance, when it has no saved cursor, and saves the result before the first read, so a restart goes on from there.
- `readAfter(cursor, { signal })` resolves with `{ inputs, cursor }`: the event inputs past `cursor`, each with the members of `toEvent` above and its own `dedupkey`, and the cursor after them. The time limit and `signal` are the same as for `poll`.
- A cursor must survive JSON unchanged, and must not be `null`.

unpoll saves the inputs to the journal first and the new cursor after them. A crash in between reads the same batch again, and the dedup key drops it. So keys must be stable: the same row gives the same key on every read.

### Pushes

- `parse(body, headers)` reads the raw body and throws if it is not a push for this source. With several push sources, the first whose `parse` does not throw takes the push.
- `toInputs(notification)` returns a list of event inputs, each with the members above, including a `dedupkey`.
- After a push, a source that also polls or reads a cursor starts its next read at once. So a source whose pushes carry no content, such as Gmail, returns an empty list: the push makes the read sooner, and the poll interval stays the safety net.

unpoll checks the token before `parse` runs, so a push handler never sees an unauthenticated body.

### What unpoll fills in

`specversion`, `id`, `sequence`, `recordedtime`, `datacontenttype`, and defaults for `truncated` (false) and `untrusted` (true), plus `source` (built from the source name, the instance and the account) and `instance`. Set `untrusted` to false only for data you control. An input that does not make a valid event is refused with an invalid-event error. For a push, the sender gets an error reply. For a poll or a cursor read, unpoll moves that one change to the quarantine with the reason, raises a quarantined alert, delivers the other changes, and saves the snapshot or the cursor, so one bad change does not stop the feed. The change is not read again from the feed; fix the adapter, and look in the quarantine folder of the state folder for what was set aside.

## Poll interval per source (optional, 1.1)

A source entry in the settings can set its own `pollIntervalMs`, a whole number of milliseconds from 1 up. It applies to polling and cursor sources, and overrides the global `pollIntervalMs` for that entry only. Without it, the entry uses the global value.

```json
{ "name": "chat", "instance": "main", "module": "unpoll-chat", "pollIntervalMs": 1000 }
```

## Sign-in problems

If a poll throws an error with `code` set to `auth` and `transient` set to false, unpoll stops with exit 4 so that a person signs in again. Other poll errors are logged, counted for health, and retried at the next interval.

## Checking an adapter

The package exports a kit from `unpoll/testing`: `import { runKit } from "unpoll/testing"`. `runKit(module, { options, change, push, pollIntervalMs })` loads the module and runs it against the real pipeline with fake time and a fake host. It checks that:

- the module exports the right version and `create`;
- the source has a name and polls, takes pushes, or both;
- `poll()` returns plain JSON;
- the first poll makes no event, a change makes events that keep the contract, and an unchanged feed makes none;
- `parse` reads a valid push and refuses a bad body, `toInputs` makes valid events (or none, for a source that also reads), and the same push again is dropped;
- for a cursor feed: `startCursor` and `readAfter` give plain JSON, the first read saves the cursor, a change makes events that keep the contract, a read with nothing new makes none, and a batch read again from the older cursor is dropped;
- when you pass `pollIntervalMs`: one read finishes within it.

For polling or a cursor feed, pass `change(source)`, a function that makes the feed differ. When the settings entry sets `pollIntervalMs`, pass the same value. For pushes, pass `push: { body, headers }` with a valid body. The result is `{ ok, results }`, one entry per check. Run it from a `node --test` file in your adapter.
