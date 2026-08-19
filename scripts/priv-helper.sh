#!/bin/bash
# wavway privileged helper — authorize once, then automate whitelisted root tasks.
#
# Why: installing HAL audio drivers (/Library/Audio/Plug-Ins/HAL) and restarting
# coreaudiod need root, and the agent's shell is non-interactive (cannot type a
# sudo password). The user runs `sudo scripts/priv-helper.sh start` ONCE in their
# own terminal; a tiny root daemon then executes a strict whitelist of tasks on
# demand via a FIFO, logging everything.
#
# Ops (client: scripts/priv-ctl.sh):
#   ping                                -> liveness probe
#   install-hal /Users/yihui/lab/**.driver -> rm+cp bundle into HAL dir, chown root:wheel
#   remove-hal <Name.driver>            -> rm bundle (name validated, no paths)
#   kick-coreaudiod                     -> launchctl kickstart -k system/...coreaudiod
#   halt                                -> daemon exits and cleans pidfile
#
# Security posture:
#   - FIFO is owned by the invoking user (mode 640): only that user (or root) can send commands
#   - install sources must live under /Users/yihui/lab/ and end in .driver
#   - remove takes a bare bundle name validated against ^[A-Za-z0-9._-]+\.driver$
#   - every request/result is appended to the log for auditing
#   - /tmp is wiped on reboot, so the helper is session-scoped by construction
#
# Selftest (no root, fake HAL dir; kick-coreaudiod is refused in this mode):
#   WAVWAY_PRIV_DIR=/tmp/wwtest WAVWAY_PRIV_HAL_DIR=/tmp/wwtest/hal scripts/priv-helper.sh start

set -u

PRIV_DIR="${WAVWAY_PRIV_DIR:-/tmp}"
HAL_DIR="${WAVWAY_PRIV_HAL_DIR:-/Library/Audio/Plug-Ins/HAL}"
SELFTEST=0
[ "$HAL_DIR" != "/Library/Audio/Plug-Ins/HAL" ] && SELFTEST=1
FIFO="$PRIV_DIR/wavway-priv.cmd"
LOG="$PRIV_DIR/wavway-priv.log"
PIDF="$PRIV_DIR/wavway-priv.pid"
USER_NAME="${SUDO_USER:-$(id -un)}"

log()   { echo "$(date '+%F %T') $*" >> "$LOG"; }
emit()  { echo "OUT $1 $2" >> "$LOG"; }   # per-request output lines (no timestamp; id orders them)

is_running() {
    [ -f "$PIDF" ] || return 1
    local p cmd
    p=$(cat "$PIDF" 2>/dev/null) || return 1
    [ -n "$p" ] || return 1
    # kill -0 alone is not enough: pids get recycled (a stale pidfile can point at
    # an unrelated root process) — verify the command line is really our loop
    cmd=$(ps -p "$p" -o command= 2>/dev/null) || return 1
    case "$cmd" in
        *priv-helper.sh*" _loop"*) return 0 ;;
        *) return 1 ;;
    esac
}

handle() {
    local id="$1" op="$2" arg="$3" rc=0 out name target
    log "REQ $id op=$op arg=$arg"
    case "$op" in
        ping)
            emit "$id" "pong"
            ;;
        install-hal)
            name="${arg##*/}"
            if [ "${arg#/Users/yihui/lab/}" = "$arg" ] || [ ! -d "$arg" ] || [ "${name%.driver}" = "$name" ]; then
                emit "$id" "refused: source must be an existing bundle under /Users/yihui/lab/ ending in .driver"
                rc=22
            else
                target="$HAL_DIR/$name"
                rm -rf "$target"
                if out=$(cp -R "$arg" "$target" 2>&1); then
                    chown -R root:wheel "$target" 2>/dev/null
                    xattr -cr "$target" 2>/dev/null
                    emit "$id" "installed $target"
                else
                    out="${out//$'\n'/ ; }"
                    emit "$id" "cp failed: $out"
                    rc=73
                fi
            fi
            ;;
        remove-hal)
            if [[ "$arg" =~ ^[A-Za-z0-9._-]+\.driver$ ]]; then
                if rm -rf "$HAL_DIR/$arg" 2>/dev/null; then
                    emit "$id" "removed $HAL_DIR/$arg"
                else
                    emit "$id" "rm failed"
                    rc=73
                fi
            else
                emit "$id" "refused: bundle name must match ^[A-Za-z0-9._-]+\\.driver$"
                rc=22
            fi
            ;;
        kick-coreaudiod)
            if [ "$SELFTEST" = 1 ]; then
                emit "$id" "refused: disabled in selftest mode"
                rc=22
            elif out=$(launchctl kickstart -k system/com.apple.audio.coreaudiod 2>&1); then
                emit "$id" "coreaudiod restarted"
            elif killall coreaudiod 2>/dev/null; then
                # kickstart may be denied (SIP); killall is equivalent — launchd restarts it
                emit "$id" "coreaudiod killed (launchd will restart it)"
            else
                out="${out//$'\n'/ ; }"
                emit "$id" "kickstart failed: $out"
                rc=73
            fi
            ;;
        halt)
            emit "$id" "halting"
            log "RESULT $id 0"
            rm -f "$PIDF"
            exit 0
            ;;
        *)
            emit "$id" "unknown op: $op"
            rc=22
            ;;
    esac
    log "RESULT $id $rc"
}

loop() {
    log "=== helper loop start (selftest=$SELFTEST hal=$HAL_DIR user=$USER_NAME) ==="
    if ! exec 3<>"$FIFO"; then
        log "FATAL: cannot open $FIFO"
        exit 71
    fi
    local line id rest1 op arg
    while IFS= read -r line <&3; do
        [ -z "$line" ] && continue
        id=${line%%|*}
        rest1=${line#*|}
        op=${rest1%%|*}
        arg=${rest1#*|}
        handle "$id" "$op" "$arg"
    done
    log "=== helper loop end ==="
}

start() {
    if [ "$(id -u)" != 0 ] && [ "$SELFTEST" != 1 ]; then
        echo "must run as root: sudo $0 start" >&2
        exit 77
    fi
    if is_running; then
        echo "already running (pid $(cat "$PIDF"))"
        exit 0
    fi
    rm -f "$PIDF" 
    mkdir -p "$PRIV_DIR" "$HAL_DIR" || { echo "cannot mkdir" >&2; exit 71; }
    if [ -e "$FIFO" ] && [ ! -p "$FIFO" ]; then
        echo "$FIFO exists and is not a FIFO; inspect and remove it first" >&2
        exit 1
    fi
    [ -p "$FIFO" ] || mkfifo "$FIFO" || exit 1
    chown "$USER_NAME" "$FIFO" 2>/dev/null
    chmod 640 "$FIFO"
    touch "$LOG" "$PIDF"
    chmod 644 "$LOG" "$PIDF"

    nohup "$0" _loop >/dev/null 2>&1 </dev/null &
    local loop_pid=$!
    sleep 0.3
    if ! kill -0 "$loop_pid" 2>/dev/null; then
        rm -f "$PIDF"
        echo "helper failed to start; see $LOG" >&2
        exit 71
    fi
    echo "$loop_pid" > "$PIDF"
    echo "helper started pid $loop_pid (fifo $FIFO, log $LOG, hal $HAL_DIR)"
}

stop() {
    if is_running; then
        local p
        p=$(cat "$PIDF")
        kill "$p" 2>/dev/null
        rm -f "$PIDF"
        echo "stopped pid $p"
    else
        echo "not running"
    fi
}

status() {
    if is_running; then
        local cfg
        cfg=$(grep 'helper loop start' "$LOG" 2>/dev/null | tail -1 | sed 's/.*helper loop start //')
        echo "running pid $(cat "$PIDF") ${cfg:+($cfg)}"
    else
        echo "not running"
    fi
}

case "${1:-}" in
    start)   start ;;
    stop)    stop ;;
    status)  status ;;
    _loop)   loop ;;
    *)       echo "usage: $0 start|stop|status" >&2; exit 64 ;;
esac
