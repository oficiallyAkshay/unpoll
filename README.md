# unpoll

**Never miss a change in a personal tool: unpoll turns every feed into one saved, retried event.**

<p align="center"><img alt="unpoll banner" src="assets/banner.svg"></p>

<p align="center">
  <a href="https://github.com/oficiallyAkshay/clonometer"><img alt="clones of this repository, last seven days and all time" src="https://img.shields.io/badge/dynamic/json?url=https://raw.githubusercontent.com/oficiallyAkshay/unpoll/badges/clones.json&query=$.badge&label=clones&logo=github&logoColor=white"></a>
</p>

unpoll keeps a personal tool's change feeds alive and delivers each change to your program as one event shape. It receives change pings, saves each change to disk before acting on it, hands it to your program, retries failures and raises an alert when something needs a person.

Status: staging. Not yet released.

To install, add the unpoll package from npm, then follow the [setup guide](docs/setup.md).

## What it does

- Watches one or more sources. A source is a small module (an adapter) that polls a feed (or reads it by a cursor), takes pushes, or both.
- Turns every change into one event with the same members, whatever the source.
- Delivers each event to your program: a command that reads one line of JSON, or a function when you embed unpoll.
- Delivers at least once. An event is saved before delivery, so a crash or a failed delivery repeats it, and nothing is lost. Your program should drop repeats by event id.
- Retries a failed delivery with growing waits. After the allowed attempts, or when your program refuses an event for good, the event moves to a quarantine and an alert is raised. A saved event that is broken or cannot be read also moves to the quarantine with an alert, and the events after it go on.

## The name still polls

Despite the name, polling stays on. Polling at the interval you choose is the safety net: a push that never arrives, or a tunnel that is down, costs you at most one interval. For a source whose pings carry no content, such as Calendar, polling is the only dependable mode. Pushes make delivery faster; they do not replace the poll.

In poll mode, the first poll of a source only saves its feed. Events begin with the changes seen after that.

## The event

Every event is one JSON object and a valid [CloudEvents](https://cloudevents.io) 1.0 event, with exactly these members, and none other. The first nine are CloudEvents members. The last seven are lowercase CloudEvents extensions, each a string, an integer or a boolean.

| Member | Meaning |
|---|---|
| specversion | CloudEvents version, the string "1.0" |
| id | Unique id of this event |
| source | One URI built from the adapter, the instance and the account |
| type | Kind of change |
| subject | What changed, such as a mailbox or a calendar |
| time | When the change happened at the source (ISO 8601 with a zone) |
| datacontenttype | Media type of data, always "application/json" |
| dataschema | URI of the shape of data |
| data | The change itself, shaped by dataschema |
| sequence | Position in the stream of its instance, counting from 0 |
| recordedtime | When unpoll received the notification |
| dedupkey | Same key means same change, so repeats can be dropped |
| untrusted | True when data came from outside and must not be followed as instructions |
| instance | Which configured watch of that adapter produced it |
| account | Account the change belongs to |
| truncated | True when data was cut to fit a size limit |

A JSON Schema and TypeScript types for the event are generated from one description. The types come with the contract export of the package, and the schema file sits in the generated folder under the contract source. Treat `data` as untrusted unless the event says otherwise.

## A flood from one address

One address that sends many messages could flood your program. So unpoll caps the events of one sender address of one source entry: 20 in 10 minutes by default, set by `senderLimit` and `senderWindowMs` (see the setup guide; `senderLimit` 0 turns it off). The events past the cap are not delivered, but they are not lost without a word: each is counted in `capped` of the health report, and a `sender-capped` alert names the address once in each window. Other addresses go on. The cap applies when the adapter names the sender; the Gmail adapter names the From address, and the Calendar adapter names the organizer of an event (or its creator).

## Delivering to your program

There are two ways to receive events.

**Command mode.** Set a deliver command. unpoll starts it for each event, with no shell, and writes the event as one line of JSON, then a newline, to its standard input. The command may be a single program, or a JSON list of strings when it needs arguments.

- Exit 0 means delivered. If the command also prints a JSON reply, that reply decides: a status of delivered, retry or permanent, with an optional reason, and for retry an optional wait in milliseconds. Output that is not such a reply counts as delivered.
- Any other exit, a command that cannot start, or a command that runs past the time limit (30 seconds by default) is a retry. A command past the limit is killed with every process it started.
- A permanent reply, or a retry after the last allowed attempt (14 by default, about 28 minutes of retries), moves the event to the quarantine.
- Events of one instance are delivered in order. A retry holds back the later events of that instance.

**Deliver hook.** A program that embeds unpoll passes a deliver function instead of a command. The function gets the event and resolves with the same reply: delivered, retry or permanent. A function that throws is a retry.

unpoll only hands over events. It never calls the source on your program's behalf.

## Receiving pushes

When a source takes pushes, unpoll listens for HTTP on the local machine only (127.0.0.1, port 8787, path /push by default). Senders must present the shared token as a bearer token; the token is read from the environment, never from a settings file. unpoll does not do TLS and does not need a public address: put any tunnel or proxy in front of the local port, and let it handle the certificate. A health check answers at /healthz without a token. See the tunnel guide.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Clean stop |
| 1 | Failure |
| 2 | Usage error |
| 3 | Settings are not valid |
| 4 | A source needs a new sign-in |
| 5 | Another unpoll is already running on this state folder |
| 6 | Unhealthy: an instance stopped after a failed write of its state |
| 7 | The stop alert for a stop with code 4 or 6 was not sent. The service manager restarts unpoll, up to 5 runs in a row. After that unpoll ends with the stop's own code, which the wrapper turns into a clean stop |

Codes 3 to 6 need a person, so the service wrapper in the package reports them and stops instead of restarting. With an alert command set, `run` also tells it about each of these stops.

## Adapters

Each adapter reads one service and is its own package in `packages/` of this repository. Its README holds its setup, event fields and limits; their internals are not described here.

| Adapter | What it watches | README |
|---|---|---|
| unpoll-gmail | Every new message that lands in the Gmail inbox | [packages/gmail](packages/gmail/README.md) |
| unpoll-gcal | Every event created, changed or cancelled in one or more Google Calendars | [packages/gcal](packages/gcal/README.md) |
| unpoll-gcontacts | Google Contacts. Not released yet | [packages/gcontacts](packages/gcontacts/README.md) |
| unpoll-imessage | iMessage. Not released yet | [packages/imessage](packages/imessage/README.md) |
| unpoll-whatsapp | WhatsApp. Not released yet | [packages/whatsapp](packages/whatsapp/README.md) |

## Guides

- [Setup](docs/setup.md): install, settings, the deliver command, running as a service, checking with doctor.
- [Tunnels](docs/tunnel.md): getting pushes to the local listener.
- [Adapters](docs/adapters.md): what a source module exports and how to check one.

## Tests

Run `node --test` with Node 22 or later.

MIT licensed.
