# unpoll-gcontacts

The Google Contacts source for [unpoll](../../README.md). It reads the contacts of an account by sync token and delivers each change as one event: a contact created, updated or deleted.

Not released yet: the package is marked private until its release.

## What an event holds

An event names a contact and its etag, and nothing else: no name, number or address. The embedder reads the contact itself. A deleted contact is an event with `deleted: true`.

The saved state holds, for each contact, the resource name and the etag (nothing derived from its content), and the sync token. Changes are decided by etag alone. The state file has mode 600 and its folder mode 700. No log and no error text holds a token or any contact data.

## Settings

```json
{ "name": "gcontacts", "instance": "main", "module": "unpoll-gcontacts",
  "options": { "oauth": { "clientId": "..." }, "personFields": "names,emailAddresses,phoneNumbers" } }
```

| Option | Meaning |
|---|---|
| `oauth` | `{ clientId, refreshTokenEnv?, clientSecretEnv? }`; the variables default to `GCONTACTS_REFRESH_TOKEN` and `GCONTACTS_CLIENT_SECRET` |
| `client` | an embedder's own People client with `people.connections.list` |
| `personFields` | the contact fields that count (default `names,emailAddresses,phoneNumbers`); a change makes one full read |
| `account` | the account name set on every event (default `primary`) |
| `stateFile` / `store` | where the state is kept (default: memory) |
| `readsPerMinute` | a lower limit than 90 |

## How it reads

- The first read, a change of `personFields` and an expired token each make one full read. A full read reports only the contacts whose etag differs from the saved state, and a contact that is gone as a delete.
- An expired token is a 410, or a 400 that names `EXPIRED_SYNC_TOKEN`.
- At most 90 reads a minute; a 429 waits (the `Retry-After` time, else a doubling backoff) and reads again, five reads at most.
- A permission or sign-in refusal is an error with `code: "auth"`.
- The package only reads. It makes no write call to Google, and it does not read contact groups.
