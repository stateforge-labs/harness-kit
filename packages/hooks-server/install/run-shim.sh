#!/bin/sh
# harness-hooks: command-hook entry for Claude Code and Codex.
#   sh run-shim.sh <harness> <Event>   (stdin: hook payload, stdout: the answer)
# Runs hook-shim.mjs, which sits next to this script, with the runtime recorded in HOOK_RUNTIME. Fails open:
# with no usable runtime it prints {} and leaves a marker. On SessionStart it may start a detached refresh.
# client.env is parsed here, never sourced.

harness=${1:-}
event=${2:-}
dir=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || dir=
state=${XDG_DATA_HOME:-${HOME:-}/.local/share}/harness-hooks
conf=${XDG_CONFIG_HOME:-${HOME:-}/.config}/harness-hooks
client_env=${HOOK_CLIENT_ENV:-$conf/client.env}

# A client.env that is a symlink, not ours, or writable by others is ignored (also when its directory is).
safe_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  [ -n "$(find "$1" -prune -user "$(id -u)" -print 2>/dev/null)" ] || return 1
  [ -z "$(find "$1" -prune \( -perm -020 -o -perm -002 \) -print 2>/dev/null)" ] || return 1
  d=$(dirname "$1")
  [ -d "$d" ] && [ -z "$(find "$d" -prune \( -perm -020 -o -perm -002 \) -print 2>/dev/null)" ]
}

usable() {
  case $1 in /*) [ -f "$1" ] && [ -x "$1" ] ;; *) return 1 ;; esac
}

# True when the file is missing or older than the given number of seconds (rounded up to whole minutes).
older_than() { # <file> <seconds>
  [ -f "$1" ] || return 0
  [ -n "$(find "$1" -prune -mmin "+$((($2 + 59) / 60))" -print 2>/dev/null)" ]
}

# Two stamps. refresh.stamp is touched by install.sh --refresh once it got an answer from the server: it holds the 24 h
# interval. refresh.attempt is touched here when a refresh starts: it holds a short retry, so a server that is down does
# not start a refresh at every session, and one that is back is tried again within minutes, not after a day.
maybe_refresh() {
  [ "$event" = SessionStart ] && [ -f "$state/current/install.sh" ] || return 0
  interval=${HOOK_REFRESH_INTERVAL_S:-86400}
  case $interval in '' | *[!0-9]*) interval=86400 ;; esac
  retry=${HOOK_REFRESH_RETRY_S:-900}
  case $retry in '' | *[!0-9]*) retry=900 ;; esac
  if [ "$interval" -gt 0 ]; then
    older_than "$state/refresh.stamp" "$interval" || return 0
    older_than "$state/refresh.attempt" "$retry" || return 0
  fi
  : >"$state/refresh.attempt" 2>/dev/null || return 0
  if command -v setsid >/dev/null 2>&1; then
    (setsid sh "$state/current/install.sh" --refresh --apply --quiet) </dev/null >/dev/null 2>&1 &
  else
    (nohup sh "$state/current/install.sh" --refresh --apply --quiet) </dev/null >/dev/null 2>&1 &
  fi
  return 0
}

maybe_refresh

runtime=
if usable "${HOOK_RUNTIME:-}"; then
  runtime=$HOOK_RUNTIME
elif safe_file "$client_env"; then
  value=
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in HOOK_RUNTIME=*) value=${line#HOOK_RUNTIME=} ;; esac
  done <"$client_env"
  usable "$value" && runtime=$value
fi

case $harness in
  '' | *[!a-z0-9-]*) runtime= ;;
esac

if [ -z "$runtime" ] || [ -z "$dir" ] || [ ! -f "$dir/hook-shim.mjs" ]; then
  if mkdir -p "$state" 2>/dev/null; then : >"$state/no-runtime" 2>/dev/null; fi
  echo '{}'
  exit 0
fi

[ ! -e "$state/no-runtime" ] || rm -f "$state/no-runtime" 2>/dev/null
exec "$runtime" "$dir/hook-shim.mjs" --harness "$harness"
