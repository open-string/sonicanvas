#!/bin/bash
# Client for scripts/priv-helper.sh — send one whitelisted op, wait for its result.
#
# usage: scripts/priv-ctl.sh <op> [arg]
#   ops: ping | install-hal /abs/path.bundle.driver | remove-hal Name.driver | kick-coreaudiod | halt
# env: WAVWAY_PRIV_DIR (default /tmp), WAVWAY_PRIV_TIMEOUT seconds (default 90)
#
# Exit codes: op's rc from the helper; 69 helper not running; 70 fifo/timeout; 64 usage.

set -u

DIR="${WAVWAY_PRIV_DIR:-/tmp}"
FIFO="$DIR/wavway-priv.cmd"
LOG="$DIR/wavway-priv.log"
PIDF="$DIR/wavway-priv.pid"

op="${1:-}"
arg="${2:-}"
if [ -z "$op" ]; then
    echo "usage: priv-ctl.sh ping|install-hal <path>|remove-hal <name>|kick-coreaudiod|halt" >&2
    exit 64
fi

if [ -f "$PIDF" ]; then
    p=$(cat "$PIDF" 2>/dev/null)
    cmd=$(ps -p "$p" -o command= 2>/dev/null)
    case "$cmd" in
        *priv-helper.sh*" _loop"*) : ;;
        *) echo "helper not running (stale pidfile $PIDF)" >&2; exit 69 ;;
    esac
else
    echo "helper not running — start it with: sudo $(cd "$(dirname "$0")" && pwd)/priv-helper.sh start" >&2
    exit 69
fi
[ -p "$FIFO" ] || { echo "missing fifo $FIFO" >&2; exit 70; }

id="c$$-$(date +%s)-$RANDOM"
printf '%s|%s|%s\n' "$id" "$op" "$arg" > "$FIFO" || { echo "write to fifo failed" >&2; exit 70; }

timeout="${WAVWAY_PRIV_TIMEOUT:-90}"
end=$(( $(date +%s) + timeout ))
rc=""
while :; do
    line=$(grep -F "RESULT $id " "$LOG" 2>/dev/null | tail -1)
    if [ -n "$line" ]; then
        rc="${line##* }"
        break
    fi
    [ "$(date +%s)" -ge "$end" ] && break
    sleep 0.2
done

if [ -z "$rc" ]; then
    echo "timeout (${timeout}s) waiting for helper — inspect $LOG" >&2
    exit 70
fi
grep -F "OUT $id " "$LOG" | sed "s/^OUT $id //"
exit "$rc"
