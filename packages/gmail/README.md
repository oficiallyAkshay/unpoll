# unpoll-gmail

A Gmail source for unpoll. It reads the mailbox history as a cursor feed and hands every new inbox message to unpoll as one event. unpoll reads it on its poll interval; Google Pub/Sub pushes, when you set them up, only make the next read sooner.

Status: staging. Not yet released.

## What it does

- Reads what changed in the mailbox since the cursor unpoll saved and fetches each new inbox message (headers only), a bounded number per read.
- Repairs the cursor when Gmail says it is too old.
- With pushes: checks that a push really comes from your Pub/Sub subscription (ID token, audience and service account), and keeps the Gmail watch registered.
- Delivers a message only when the sender passed DMARC, unless you ask for everything (see the accept filter).

## What it does not do

- It never sends, replies to, labels or deletes mail. It asks Gmail for read access only.
- Newsletters and bulk mail are out of scope: there is no special handling for them. They go through the same DMARC rule as any other message, and only messages that land in the inbox are looked at.
- It does not fetch message bodies. An event carries the sender, subject, date, snippet and label ids.

## Using it

Install it next to unpoll (unpoll is an optional peer dependency). Create an OAuth client and authorize the mailbox with the `gmail.readonly` scope: [docs/setup.md](docs/setup.md), step 4.

### From a settings file

Name the package in unpoll's settings file. The refresh token, and the client secret when your OAuth client has one, come from the environment, never from the file:

```json
{
  "stateDir": "./unpoll-state",
  "sources": [
    {
      "name": "gmail",
      "instance": "inbox",
      "module": "unpoll-gmail",
      "options": {
        "account": "<your Gmail address>",
        "oauth": { "clientId": "your-client-id.apps.googleusercontent.com" }
      }
    }
  ]
}
```

Then set `GMAIL_REFRESH_TOKEN` (and `GMAIL_CLIENT_SECRET`, if any) and run `unpoll run --config settings.json --deliver-command ./handle-mail`. Each new inbox message reaches your command as one event within one poll interval.

| Option | Meaning |
|---|---|
| `account` | The mailbox this source serves. Required. |
| `oauth` | `{ clientId, refreshTokenEnv?, clientSecretEnv? }`. The two names default to `GMAIL_REFRESH_TOKEN` and `GMAIL_CLIENT_SECRET`. Required unless you pass `client`. |
| `maxMessagesPerRead` | The most messages one read fetches. Default 100. |
| `acceptFilter` | `strict` (default) or `keep-everything`; see below. |
| `trustedServerId` | The server id the DMARC check trusts. Default `mx.google.com`. |
| `apiBase`, `tokenUrl` | Other Gmail and token addresses, for a test server. |

A missing `account`, `oauth` or refresh token throws a `config` error when unpoll starts (exit 3).

### The cursor feed

unpoll calls `startCursor()` once, which gives the mailbox's current history id, and saves it. Each read then calls `readAfter(cursor)`, which lists the history after the cursor, fetches each new inbox message once, and gives the inputs with the cursor after them. unpoll saves the events first and the cursor after them.

A read stops after `maxMessagesPerRead` messages, with a cursor on the last history record it finished, so a large backlog arrives over several reads with no loss and no repeat. The bound keeps one read inside unpoll's time limit (one poll interval, never less than 30 seconds): at a measured 40 messages in 5.6 seconds, 100 messages take about 14 seconds, and a read past the limit is dropped and starts again from the same cursor.

### With pushes (embedding unpoll)

Pushes need a `verifier` object, so they are for a program that embeds unpoll. Give all three push settings, or none:

```js
import { startUnpoll } from "unpoll";
import { create, createGmailClient } from "unpoll-gmail";

const source = create({
  account: "<your Gmail address>",
  client: createGmailClient({ getAccessToken }), // or your own with listHistory, getMessage, getProfile, watch
  audience: "https://your-host.example/push",  // the audience set on the push subscription
  serviceAccountEmail: "<the push service account>",
  verifier,                                     // has verifyIdToken({ idToken, audience })
  topicName: "projects/your-project/topics/gmail-push",
  store,                                        // optional: get(key) and set(key, value), keeps the watch expiry
});
```

Load it through unpoll's `load` option and pass `source.verify` as unpoll's `verify` option. The source then also has:

| Piece | Job |
|---|---|
| `verify` | Checks the bearer ID token of a push. |
| `parse` | Reads the Pub/Sub body. A push for another mailbox is marked foreign. |
| `toInputs` | Gives no input: a push only says "something changed", so unpoll starts the next read at once. |
| `renewWatch` | Registers or renews the Gmail watch. Call it on a timer. |

### Event fields

Each message becomes an input with these fields. unpoll adds the rest of the CloudEvents 1.0 event.

| Field | Value |
|---|---|
| `type` | `gmail.message.added` |
| `subject` | `mailbox` |
| `time` | When Gmail received the message |
| `dataschema` | `urn:unpoll-gmail:gmail.message.v1` |
| `dedupkey` | `message.added:<messageId>` |
| `untrusted` | `true` |
| `data` | `messageId`, `threadId`, `from`, `subject`, `date`, `snippet`, `labelIds`, and the DMARC result (`dmarc`, `dmarcPass`) |

### The dedup key

The dedup key of a message is `message.added:<messageId>`. unpoll saves the cursor only after the events of a read, so a failed read is read again from the same cursor, and the dedup key makes the repeat harmless.

### The accept filter

`acceptFilter` takes one of two values:

| Value | Effect |
|---|---|
| `strict` (default) | Deliver a message only when the sender passed DMARC with an aligned domain. |
| `keep-everything` | Deliver every inbox message and record the DMARC result in `data.dmarc` (the result word, such as `pass` or `fail`) and `data.dmarcPass` (true only when it passed with an aligned domain). |

The default stays `strict`. Whether `keep-everything` should become the default is an open question the owner has not ruled on. Any other value throws a `config` error.

### The DMARC check

The check reads the `Authentication-Results` header that the receiving server added, because a sender can add headers of its own. Only a header whose server id (the text before the first `;`) equals `trustedServerId` counts, and the first such header is used. `trustedServerId` defaults to `mx.google.com`. The message passes when that header says `dmarc=pass` and its `header.from` domain equals the domain of the `From` address. No trusted header means no pass.

### Recovery after a 404

Gmail answers 404 when the saved cursor is too old. The read then takes the mailbox's current history id, calls your optional `backfill` function to fill the gap, and gives that id as the new cursor. If either step fails, the read fails and the cursor is left alone. Without a `backfill`, mail in the gap is not delivered, and the source calls your optional `log` function once with a `warn` entry that says mail was skipped and names the span: `fromHistoryId` (the old cursor), `toHistoryId` (the new one) and `at` (the time). The entry holds no mail content. A message deleted before it was read (a 404 on that message) is skipped.

### Watch renewal

A Gmail watch lasts about 7 days. `renewWatch` reads the stored expiry and renews when less than 4 days are left, or when no watch is stored yet; pass `{ force: true }` to renew now. A dead push channel costs at most one poll interval, as unpoll keeps reading.

Troubleshooting is in [docs/troubleshooting.md](docs/troubleshooting.md).

## Extending it

- The Gmail client, the verifier and the store are injected, so tests run with no network and no account. Write your own client or store as long as it has the methods listed above.
- A non-2xx answer from the client must throw an error whose `code` (or `status`) is the HTTP status; the 404 recovery depends on it.
- `src/` holds one file per job: `client.mjs` (the Gmail calls; the token refresh comes from `unpoll/auth`), `push.mjs` (envelope and token check), `cursor.mjs` (the bounded history read and dedup key), `dmarc.mjs` (sender check), `watch.mjs` (watch renewal), `index.mjs` (the source).
- Changing the public API means updating the snapshot test in `test/api`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the rest.

## Tests

Run this with Node 22 or later:

```
node --test
```

Tests run offline with made-up values.

## License

MIT. Report vulnerabilities as described in [CONTRIBUTING.md](CONTRIBUTING.md).
