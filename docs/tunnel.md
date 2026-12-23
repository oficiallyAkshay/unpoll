# Tunnels

Some sources push: the service they watch sends a ping when something changes. Pings arrive over HTTPS from the internet, but unpoll never leaves the local machine. A tunnel or reverse proxy connects the two.

## What unpoll gives you

- It listens on 127.0.0.1, port 8787, path /push, by default. Change them with the host, port and path settings.
- It accepts only POST on the path. Any other method or path gets 404.
- It reads the body up to a limit (65536 bytes by default) before it checks the token; a larger body gets 413.
- It requires `Authorization: Bearer <token>`, matched against the token in `UNPOLL_TOKEN`. A missing or wrong token gets 401.
- A body that no source accepts gets 400.
- It answers 204 only after the change is saved to disk. If saving fails it answers 503, so the sender retries.
- It drops clients that are slow to send headers (10 seconds) or the whole request (15 seconds), because it may sit behind a public address.
- GET /healthz answers 200 without a token, for a tunnel or proxy health probe.

unpoll does not terminate TLS. The certificate is the tunnel's job.

## Choosing a tunnel

Any tool that forwards a public HTTPS address to a local port works. What matters:

| Need | Why |
|---|---|
| A stable public address | The service you watch is told where to send pings; an address that changes breaks it |
| HTTPS with a valid certificate | Most services refuse plain HTTP or a self-signed certificate |
| Forwards the Authorization header | unpoll rejects a push without it |
| Forwards POST bodies unchanged | The body is what the source reads |

Point the tunnel at `http://127.0.0.1:8787` (or your host and port). Do not change the listener to listen on all addresses just to reach a tunnel on the same machine; keep it on 127.0.0.1.

## Configuring the sender

Give the service you watch the public address plus the path, and give it the same token as `UNPOLL_TOKEN` as a bearer token. If the service cannot send an Authorization header, put a proxy between that adds it. How a given service is told its push address belongs to its adapter: see the [Gmail setup guide](../packages/gmail/docs/setup.md) and the [Calendar watch setup guide](../packages/gcal/docs/watch-setup.md).

## When the tunnel is down

Nothing is lost. Polling continues at your chosen interval and finds the same changes, and a repeat of a change is dropped by its dedup key. Calendar pings carry no content, so for Calendar the poll is what finds the change.

## Checking

With unpoll running, send a test push from the same machine with your token and a body that one of your sources accepts. A 204 means the change was saved. A 401 means the token differs; a 400 means no source accepted the body.
