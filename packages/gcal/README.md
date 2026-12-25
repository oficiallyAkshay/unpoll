# unpoll-gcal

A Google Calendar source for [unpoll](https://github.com/oficiallyAkshay/unpoll). It follows one or more calendars and hands unpoll an event whenever one is created, changed or cancelled.

Status: staging. Not yet released.

## What it does

- Lists each calendar through the Calendar API and keeps a sync token per calendar, so every later pass fetches only what changed.
- Optionally arms one `events.watch` channel per calendar, so Google tells your server when something changed instead of you waiting for the next poll.
- Gives every event a `dedupkey`, so the same change is never delivered twice.
- Keeps its state (sync tokens, channels, a record of cancelled events) in a file with mode 600, or in memory.

Calendar pings carry no content and are not fully reliable: they can arrive late, twice, or not at all. For that reason polling always runs. With watch set up, polling is the safety net; without it, polling is the only mode.

Requires Node 22 or later. There are no runtime dependencies. Give it an OAuth client id and a refresh token, or your own Calendar API client, and, for push, an HTTPS address Google can reach.

## Using it

### From a settings file

Name the package in unpoll's settings file. Authorise the account once with the single read-only scope `https://www.googleapis.com/auth/calendar.readonly` ([docs/watch-setup.md](docs/watch-setup.md), steps 1 to 3). The refresh token, and the client secret when your OAuth client has one, come from the environment, never from the file:

```json
{
  "stateDir": "./unpoll-state",
  "sources": [
    {
      "name": "gcal",
      "instance": "work",
      "module": "unpoll-gcal",
      "options": {
        "account": "work",
        "calendars": ["primary"],
        "oauth": { "clientId": "your-client-id.apps.googleusercontent.com" }
      }
    }
  ]
}
```

Then set `GCAL_REFRESH_TOKEN` (and `GCAL_CLIENT_SECRET`, if any), and run `unpoll run --config settings.json --deliver-command ./handle-event`. Each new or changed event reaches your command as one event within one poll interval. The client built from `oauth` calls only `https://www.googleapis.com` and `https://oauth2.googleapis.com`. Set `UNPOLL_TOKEN` only when `address` is set, because only then does the source take pushes.

| Option | Meaning |
|---|---|
| `oauth` | `{ clientId, refreshTokenEnv?, clientSecretEnv? }`. The two names default to `GCAL_REFRESH_TOKEN` and `GCAL_CLIENT_SECRET`. Required unless you pass `client`. |
| `apiBase`, `tokenUrl` | Other Calendar and token addresses, for a test server. |

The other options are in the table below. A missing `oauth` or refresh token stops unpoll at start with a settings error (exit 3), and `unpoll doctor` names the variable. A refused refresh token is a sign-in error (exit 4).

### 1. Or give it a Calendar client

The source calls three methods and does nothing else with the network:

| Method | Needed for |
|---|---|
| `events.list` | always |
| `events.watch` | push only (when you set `address`) |
| `channels.stop` | push only |

The `calendar` client from the `googleapis` package has this shape. Authorise it with the single read-only scope `https://www.googleapis.com/auth/calendar.readonly`. The full setup, including the Google Cloud steps, is in [docs/watch-setup.md](docs/watch-setup.md).

### 2. Create the source

```js
import { google } from "googleapis";
import { create } from "unpoll-gcal";

const client = google.calendar({ version: "v3", auth });

const source = await create({
  client,
  calendars: ["primary"],
  account: "work",
  address: "https://example.org/hooks/gcal", // leave out to poll only
  stateFile: "/var/lib/myapp/gcal-state.json",
});
```

| Option | Default | Meaning |
|---|---|---|
| `client` | built from `oauth` | The Calendar API client. A given client wins over `oauth`. |
| `calendars` | `["primary"]` | Calendar ids to follow. |
| `account` | `"primary"` | Name set on every event. |
| `address` | none | Public HTTPS push URL. Without it the source only polls and has no `parse()` or `toInputs()`, so unpoll needs no push token for it. |
| `stateFile` | none | Path of the state file. Without it state is kept in memory and a restart starts with a full listing. |
| `store` | none | A `{ read, write }` pair that replaces the state file. |
| `log` | silent | A function that takes `{ level, message, fields }`. Tokens never appear in it. |

### 3. Use it with unpoll

unpoll loads the module, calls `create(options)` and takes it from there:

- It calls `poll()` on its own schedule. The poll interval belongs to unpoll, not to this package; this package sets none. Choose it as the delay you can accept when a ping is lost.
- `poll()` returns the current feed, and unpoll compares it with the last one and passes each difference to `toEvent()`.
- When your server receives a push at `address`, pass its body and headers to `parse()`, then the result to `toInputs()`.
- The module exports `apiVersion` (currently `1`). unpoll refuses a module built for another version.

See the unpoll documentation for how to register a source and set the poll interval.

### Polling as the safety net, or the only mode

Every `poll()` does three things for each calendar: syncs it, checks its watch channel, and re-arms the channel if needed. So a lost ping costs at most one poll interval.

- Push and polling together: set `address`. Pings make changes show up sooner; polls catch whatever a ping missed.
- Polling only: leave `address` out. No channel is ever created, `events.watch` and `channels.stop` are not needed on the client, and the source has no `parse()` or `toInputs()`, so unpoll opens no push listener for it.

### What it delivers

Each event is a CloudEvents 1.0 event. The source sets these fields; unpoll stamps the rest (`specversion`, `id`, `source`, `sequence`, `recordedtime`):

| Field | Value |
|---|---|
| `type` | `created`, `updated` or `deleted`, from the change unpoll found |
| `subject` | The calendar id |
| `time` | When unpoll saw the change |
| `dataschema` | `urn:unpoll-gcal:event` |
| `dedupkey` | See below |
| `data` | The event's kept fields (with `organizer` and `creator`, their addresses or null), or `{ calendarId, eventId, status: "cancelled" }` for a cancelled event. A cancelled occurrence of a repeating meeting keeps its fields, with `status: "cancelled"`, its series in `recurringEventId` and its start in `originalStartTime` |

The source also names the sender of a created or changed event: the organizer's address, or the creator's when there is no organizer, lowercased. It is not an event member; unpoll caps the events of one address by it (`senderLimit`). A cancelled event names no sender.

The `dedupkey`:

- Live event: `<calendarId>/<eventId>@<etag>`. A change gives a new etag, so a new key.
- Cancelled event: `<calendarId>/<eventId>#cancelled@<hash>`, where the hash is taken from the sync token the cancellation was found with.

A push also gives one notice with `type: "changed"`, `dataschema: "urn:unpoll-gcal:push"` and no event content. The changed events themselves come from the refresh the push starts and from `poll()`.

The details of syncing, resync and channel handling are in [docs/how-it-works.md](docs/how-it-works.md).

## Extending it

- The public surface is `apiVersion` and `create`, pinned by `test/api/api.test.mjs`. Change it on purpose or not at all.
- `src/sync.mjs` holds the listing, the sync token and the 410 resync. `src/channel.mjs` holds watch channel arming and renewal. `src/push.mjs` reads and checks push headers. The state file is the core's `createFileStore` (folder mode 700, file mode 600); state is written once per poll. `src/constants.mjs` holds the intervals.
- To keep state somewhere other than a file, pass `store` with `read()` and `write(state)`. Both may be async. State holds channel tokens, so protect it as you would a password.
- To follow more data than the fields kept today (summary, start, end, status, etag, updated, recurringEventId, originalStartTime, and the organizer and creator addresses), change `itemOf` in `src/sync.mjs`; the etag must stay, because the `dedupkey` depends on it.
- Tests run offline against a fake client; no Google account is needed. `create` also accepts `now`, `randomUUID` and `randomToken` for tests.

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request or reporting a vulnerability.

## Tests

Run `node --test` with Node 22 or later.

## Licence

MIT, see `LICENSE`.

## Health

A calendar that fails three polls in a row is reported to unpoll's health check as degraded, by calendar id (`degraded()` on the source). The poll itself still counts as good while another calendar works.
