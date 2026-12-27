# Setting up Calendar watch

Watch is optional. Without it the source polls only, and everything in the README still works. Set it up when you want changes to arrive sooner than your poll interval.

## What you need

- A Google Cloud project with the Google Calendar API enabled.
- OAuth credentials for the account whose calendars you follow, granted the read-only scope:

  ```
  https://www.googleapis.com/auth/calendar.readonly
  ```

  This scope is enough for `events.list`, `events.watch` and `channels.stop`. Ask for nothing wider.
- A public HTTPS address that reaches your server and presents a certificate Google accepts. Google does not push to plain HTTP.
- Somewhere to keep the state file (mode 600). It holds the channel tokens.

## Steps

1. In the Google Cloud console, create or pick a project and enable the Calendar API.
2. Set up the OAuth consent screen and create OAuth credentials. Request only `calendar.readonly`.
3. Authorise the account once and keep the refresh token in your own secret store, never in a repository.
4. Give the source those credentials. In unpoll's settings file, set `oauth` with your client id and put the refresh token in `GCAL_REFRESH_TOKEN` (the client secret, if any, in `GCAL_CLIENT_SECRET`):

   ```json
   {
     "name": "gcal",
     "instance": "work",
     "module": "unpoll-gcal",
     "options": {
       "oauth": { "clientId": "your-client-id.apps.googleusercontent.com" },
       "address": "https://example.org/hooks/gcal",
       "stateFile": "./gcal-state.json"
     }
   }
   ```

   In your own code you can instead pass a client you built (for example `google.calendar({ version: "v3", auth })`) as `client`.
5. Set `address` and `stateFile`, as above or as in the README.
6. Route requests that arrive at `address` to the source: pass the body (an empty string) and the headers to `parse()`.

On the first poll the source arms one channel per calendar. Google then sends a first ping with state `sync`; the source accepts it and delivers nothing for it.

## What a ping looks like

A ping is an HTTP POST with headers and no body. The source reads these headers:

| Header | Use |
|---|---|
| `X-Goog-Channel-Id` | Must match an accepted channel. |
| `X-Goog-Channel-Token` | Must match that channel's token. |
| `X-Goog-Resource-State` | `sync` for the first ping, other values for changes. |
| `X-Goog-Message-Number` | Part of the ping's `dedupkey`. |
| `X-Goog-Channel-Expiration` | Used when no message number is present. |

A ping with a body, an unknown channel or a wrong token is refused with an error and logged with the token hidden. Return a 2xx response to Google only for a ping `parse()` accepted.

## Limits to plan for

- Pings carry no event content and are not fully reliable. Keep polling on.
- Channels expire. The source replaces a channel on a poll when less than 24 hours remain, so poll at least daily, and far more often in practice.
- Each channel belongs to one calendar and one address. Changing `address` makes the next poll arm new channels and stop the old ones.
