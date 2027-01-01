#!/bin/sh
# harness-hooks: command-hook entry for Claude Code, Codex and Antigravity.
#   sh run-shim.sh <harness> <Event>   (stdin: hook payload, stdout: the answer)
# Runs hook-shim.mjs, which sits next to this script, with the runtime recorded in HOOK_RUNTIME. With no usable runtime it leaves a
# marker and prints {}, or the harness's refusal when the client fails closed. On SessionStart it may start a detached refresh.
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

# trim() of the clients on a string (as install.sh does): ASCII blanks, and at both ends these Unicode blanks as UTF-8 byte strings: U+00A0,
# U+1680, U+2000..U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF. Nothing else is removed.
js_blanks=$(printf '\302\240 \341\232\200 \342\200\200 \342\200\201 \342\200\202 \342\200\203 \342\200\204 \342\200\205 \342\200\206 \342\200\207 \342\200\210 \342\200\211 \342\200\212 \342\200\250 \342\200\251 \342\200\257 \342\201\237 \343\200\200 \357\273\277')
trim() {
  t=$1
  more=1
  while [ "$more" = 1 ]; do
    more=0
    n=${t#"${t%%[![:space:]]*}"}
    n=${n%"${n##*[![:space:]]}"}
    for q in $js_blanks; do
      case $n in "$q"*) n=${n#"$q"} ;; esac
      case $n in *"$q") n=${n%"$q"} ;; esac
    done
    if [ "$n" != "$t" ]; then more=1; fi
    t=$n
  done
  printf '%s' "$t"
}

# Closed when the environment or client.env says exactly `closed`. A file that is not safe can still close (never open or redirect). The
# key is read exactly (trim() of the clients, last line wins). A line that only the wide rule takes for HOOK_SHIM_FAIL (the key reduced
# to [A-Za-z0-9_], the value to [a-z]) can only add closed. When tr fails the file cannot be judged: closed.
is_closed() {
  [ "${HOOK_SHIM_FAIL:-}" = closed ] && return 0
  [ -f "$client_env" ] && [ ! -L "$client_env" ] && [ -n "$(find "$client_env" -prune -user "$(id -u)" -print 2>/dev/null)" ] || return 1
  fv=
  wide=0
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in *=*) ;; *) continue ;; esac
    key=$(printf '%s' "${line%%=*}" | LC_ALL=C tr -cd 'A-Za-z0-9_') || return 0
    case $(trim "$line") in '#'*) continue ;; esac
    if [ "$key" = HOOK_SHIM_FAIL ] && [ "$(trim "${line%%=*}")" != HOOK_SHIM_FAIL ]; then
      val=$(printf '%s' "${line#*=}" | LC_ALL=C tr -cd 'abcdefghijklmnopqrstuvwxyz') || return 0
      [ "$val" = closed ] && wide=1
    fi
    tl=$(trim "$line")
    case $tl in '#'* | '') continue ;; esac
    if [ "$(trim "${tl%%=*}")" = HOOK_SHIM_FAIL ]; then fv=$(trim "${tl#*=}"); fi
  done <"$client_env"
  [ "$fv" = closed ] || [ "$wide" = 1 ]
}

# The refusal in the harness's own format (as the binary and the shim give it). Only the events that can block get one.
deny_answer() {
  reason=${HOOK_SHIM_DENY_REASON:-"harness-hooks: the hook server did not answer, so this call is refused (fail-closed)."}
  reason=$(printf '%s' "$reason" | sed 's/\\/\\\\/g; s/"/\\"/g' | LC_ALL=C tr -d '\000-\037')
  case $harness:$event in
    antigravity:PreToolUse)
      printf '{"decision":"deny","reason":"%s"}\n' "$reason" ;;
    antigravity:PreInvocation | antigravity:PostInvocation)
      printf '{"injectSteps":[{"errorMessage":{"userMessage":"%s"}}],"terminationBehavior":"terminate"}\n' "$reason" ;;
    claude:PreToolUse | codex:PreToolUse)
      printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason" ;;
    claude:PermissionRequest | codex:PermissionRequest)
      printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"%s"}}}\n' "$reason" ;;
    *) echo '{}' ;;
  esac
}

if [ -z "$runtime" ] || [ -z "$dir" ] || [ ! -f "$dir/hook-shim.mjs" ]; then
  if mkdir -p "$state" 2>/dev/null; then : >"$state/no-runtime" 2>/dev/null; fi
  if is_closed; then deny_answer; else echo '{}'; fi
  exit 0
fi

[ ! -e "$state/no-runtime" ] || rm -f "$state/no-runtime" 2>/dev/null
exec "$runtime" "$dir/hook-shim.mjs" --harness "$harness" --event "$event"
