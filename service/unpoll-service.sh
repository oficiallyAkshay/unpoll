#!/bin/sh
# Wraps the unpoll process for a service manager (launchd or systemd).
# A stop signal sent to this script is passed on to unpoll, so unpoll stops
# cleanly and frees its lock and port; the script then waits for it.
# Exit 2 (usage), 3 (settings), 4 (sign-in needed), 5 (already running) and
# 6 (unhealthy) need a person, so a restart would only repeat the fault: this script reports
# them on standard error and exits 0, which both managers leave stopped. Exit 0
# (a clean stop) stays 0. Any other code passes through, so the manager restarts.
# UNPOLL_BIN names the program to run; the default is unpoll on the PATH.
"${UNPOLL_BIN:-unpoll}" "$@" &
child=$!
trap 'kill -TERM "$child" 2>/dev/null' TERM INT HUP
wait "$child"
code=$?
# A signal ends the first wait early; wait again for the real exit code.
wait "$child" 2>/dev/null
again=$?
[ "$again" -ne 127 ] && code=$again
case "$code" in
  2 | 3 | 4 | 5 | 6)
    echo "unpoll stopped with exit code $code, which needs a person: not restarting" >&2
    exit 0
    ;;
esac
exit "$code"
