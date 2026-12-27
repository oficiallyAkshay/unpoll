# Setup

unpoll needs Node 22 or later.

## Install

Install the package so that the `unpoll` program is on your path:

```
npm install --global unpoll
```

The package is not released yet; until it is, run it from a checkout of the repository.

## Settings

unpoll reads settings from four layers, later layers winning: built-in defaults, a JSON settings file, `UNPOLL_*` environment variables, then command line flags. A setting that is not on the list below is refused.

| Setting | Flag | Environment | Default |
|---|---|---|---|
| stateDir | --state-dir | UNPOLL_STATE_DIR | none, required |
| host | --host | UNPOLL_HOST | 127.0.0.1 |
| port | --port | UNPOLL_PORT | 8787 |
| path | --path | UNPOLL_PATH | /push |
| bodyLimitBytes | | UNPOLL_BODY_LIMIT_BYTES | 65536 |
| pollIntervalMs | --poll-interval-ms | UNPOLL_POLL_INTERVAL_MS | 60000 |
| jitter | | UNPOLL_JITTER | 0.1 |
| maxAttempts | --max-attempts | UNPOLL_MAX_ATTEMPTS | 14 |
| senderLimit | | UNPOLL_SENDER_LIMIT | 20 (0 turns the cap off) |
| senderWindowMs | | UNPOLL_SENDER_WINDOW_MS | 600000 (10 minutes) |
| backoff | | | base 1000 ms, factor 2, at most 300000 ms, jitter 0.2 |
| sources | | | none |

`senderLimit` caps the events of one sender address of one source entry in each window of `senderWindowMs`. The events past the cap are not saved or delivered. Each is counted in `capped` of the health report, and the first one of each window raises one `sender-capped` alert that names the address. Events of other addresses go on. Only a source that names the sender of a change is capped. The Gmail adapter names the From address. The Calendar adapter names the organizer of a created or changed event, or its creator when it has no organizer; a cancelled event names no sender.

Also:

- `--config <file>` or `UNPOLL_CONFIG` names the settings file.
- `--deliver-command` or `UNPOLL_DELIVER_COMMAND` names the program that receives events. Required to run.
- `--alert-command` or `UNPOLL_ALERT_COMMAND` names a program that receives alerts, as one line of JSON.
- `UNPOLL_TOKEN` holds the shared token that trusts pushes. It is read from the environment only. It is needed when a source takes pushes. The deliver and alert commands do not get it, nor any other secret: they get only the system names (`PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR`, `TZ`) and the names this list defines (`UNPOLL_CONFIG`, `UNPOLL_DELIVER_COMMAND`, `UNPOLL_ALERT_COMMAND`, and the `UNPOLL_` names in the settings table above).

A settings file is one JSON object. Each entry of `sources` has a `name`, an `instance` (unique), a `module`, optional `options` and an optional `pollIntervalMs` that overrides the global one for that entry:

```
{
  "stateDir": "/var/lib/unpoll",
  "pollIntervalMs": 60000,
  "sources": [
    { "name": "example", "instance": "example-main", "module": "./my-adapter.mjs", "options": {} }
  ]
}
```

A module path starting with a dot is taken from the folder of the settings file. See the adapter guide.

## The deliver command

The command receives one event per run as one line of JSON on standard input. A plain program path works; a command with arguments is given as a JSON list of strings, for example `["node","handler.mjs"]`. No shell is involved, so nothing is split or expanded.

Exit 0 for delivered. Any other exit is retried. To refuse an event for good, exit 0 and print `{"status":"permanent","reason":"..."}`. To retry later, print `{"status":"retry","retryAfterMs":5000}` (and exit 0). The README describes the full rules.

## Check, then run

```
unpoll doctor --config config.json --deliver-command ./handle-event
unpoll run --config config.json --deliver-command ./handle-event
```

`doctor` only reads. It checks the settings, that the state folder can be written, that the commands exist, that each source loads, that a token is set when a source takes pushes, whether a process is running, and the last saved health report. It prints one line per check and exits with the code of the first failed check.

`run` keeps the feeds alive until it gets a stop signal, then finishes cleanly. It holds a lock on the state folder, so a second run on the same folder exits with 5. A lock left from before the last reboot is taken over.

A deliver or alert command that runs past the time limit is killed together with every process it started.

When `run` ends for a reason that needs a person (exit 3, 4, 5 or 6) and an alert command is set, the alert command is told. A usage error (exit 2), such as a missing deliver command, sends no alert.

## Running as a service

The package carries templates in `service/`: a launchd agent, a systemd unit, and a wrapper script both use. The wrapper passes a stop signal on to unpoll. For exit codes 2, 3, 4, 5 and 6, which need a person, it prints a note and exits 0 so the manager does not restart in a loop; any other failure passes through and is restarted. Put the token in the service environment from a file only you can read.

Both templates name an alert command, `/usr/local/bin/handle-unpoll-alert`: write that program, or change or remove the line. `doctor` checks it when you give it the same setting. The launchd template writes unpoll's log to `/usr/local/var/log/unpoll.log`; the folder must exist and you must be able to write to it. systemd keeps the log in the journal.

## State and health

The state folder holds the journal of events not yet delivered, the quarantine, the saved snapshot of each polled feed, and a health report. It is created with owner-only permissions. Health is ok, degraded (events in quarantine, an event waiting over 10 minutes, or three polls in a row failing) or unhealthy (a failed write of the state). A health alert is raised each time the level changes, and again every 10 minutes while the level is degraded or unhealthy. Any other alert with the same code and message is passed on once every 10 minutes at most. A run that ends with a non-zero code saves the report as stopped, with that code, and `doctor` fails on it until a later run finds itself healthy.

## A quarantined event

An event that used all its attempts, or that your program refused for good, is moved to the `quarantine` folder inside the state folder, one `.json` file for each event, and a `quarantined` alert is raised. Nothing delivers a quarantined event again. A file whose name starts with `damaged-` is a saved file that could not be read. To inspect an event, open its file: it holds the event and `lastError`, the reason. To clear the alert, remove the file once you have dealt with the event; health is no longer degraded when the folder holds no event file.
