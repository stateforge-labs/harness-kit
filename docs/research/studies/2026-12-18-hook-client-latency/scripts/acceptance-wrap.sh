#!/bin/bash
# G13 acceptance, Codex timing: wraps one hook command and appends the wall time around it (microseconds) to $ACCEPT_WRAP_TSV.
# usage: acceptance-wrap.sh <variant> <Event> <command> [args...]   (bash builtin EPOCHREALTIME, so the timer forks nothing;
# the measured span is the fork+exec of the command, its run and its exit, not bash's own start)
variant=$1 event=$2
shift 2
t0=${EPOCHREALTIME/./}
"$@"
rc=$?
t1=${EPOCHREALTIME/./}
printf '%s\t%s\t%s\t%s\n' "$variant" "$event" "$((t1 - t0))" "$rc" >>"${ACCEPT_WRAP_TSV:?}"
exit "$rc"
