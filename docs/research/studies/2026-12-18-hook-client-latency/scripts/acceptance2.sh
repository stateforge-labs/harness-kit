#!/bin/bash
# G13 latency acceptance, round 2 (socket activation, exec form, daily refresh). Sources acceptance.sh for its helpers.
#   ACCEPT_SCRATCH=<dir> bash acceptance2.sh all [N_WARM] [N_ACT]
# phases: setup | forms [N] | refresh [N] | codex-sub | activation [N] | collect | teardown   (ACCEPT_WORK=<dir> from setup)
# Part 3 starts real user units with a unique name prefix in ~/.config/systemd/user and always removes them again (trap + teardown).
export ACCEPT_ONLY_A=1
# shellcheck source=acceptance.sh
. "$(dirname "${BASH_SOURCE[0]}")/acceptance.sh"

FORM_PHASES=(fexec fshell texec tshell)   # our binary exec form, our binary shell form, /bin/true exec form, /bin/true shell form
PLUGIN_BASENAME=harness-hooks

make_form_plugins() { # copies of the rendered plugin with only SessionStart, in each form
  local s bin src n
  s=$(state_of a); bin=$s/current/bin/harness-hooks; src=$s/rendered/claude-marketplace/harness-hooks
  for n in fexec fshell texec tshell frefresh; do
    rm -rf "${WORK:?}/var/$n"; mkdir -p "$WORK/var/$n"; cp -r "$src/." "$WORK/var/$n/"
    python3 -I - "$WORK/var/$n/hooks/hooks.json" "$n" "$bin" <<'PY'
import json, sys
path, name, bin_ = sys.argv[1:4]
handler = {"fexec": {"command": bin_, "args": ["hook", "claude", "SessionStart"]}, "frefresh": {"command": bin_, "args": ["hook", "claude", "SessionStart"]},
           "fshell": {"command": f"{bin_} hook claude SessionStart"}, "texec": {"command": "/bin/true", "args": []}, "tshell": {"command": "/bin/true"}}[name]
json.dump({"hooks": {"SessionStart": [{"hooks": [{"type": "command", **handler, "timeout": 10}]}]}}, open(path, "w"))
PY
  done
}

form_once() { # <phase> <n>
  local phase=$1 n=$2
  local s; s=$(state_of a)
  if [ "$phase" = frefresh ]; then rm -f "${s:?}/refresh.stamp" "${s:?}/refresh.attempt"; else touch "$s/refresh.stamp" "$s/refresh.attempt"; fi
  claude_once a "$phase" "$n" "Reply with the single word ok." --plugin-dir "$WORK/var/$phase"
  [ "$phase" != frefresh ] || sleep 4   # the background install.sh --refresh finishes before the next run
}

phase_forms() { # N runs of each form, in rotating order; one warm-up per form first
  local n=${1:-40} i k p
  make_form_plugins; stop_agent a
  for p in "${FORM_PHASES[@]}"; do form_once "$p" 0; done
  for i in $(seq "$n"); do
    for k in 0 1 2 3; do form_once "${FORM_PHASES[$(((k + i) % 4))]}" "$i"; done
  done
}

phase_refresh() { # the daily-refresh SessionStart: both stamps deleted before each run
  local n=${1:-10} i
  make_form_plugins
  for i in $(seq "$n"); do form_once frefresh "$i"; done
}

# ---------------------------------------------------------------- part 3: live socket activation (real systemctl --user)

sbenv() { # a and b as in acceptance.sh; s (activation sandbox) keeps the REAL runtime dir, so %t/harness-hooks/agent.sock is the unit's socket
  local d=$WORK/sb-$1
  if [ "$1" = s ]; then
    SBE=(XDG_CONFIG_HOME="$d/home/.config" XDG_DATA_HOME="$d/home/.local/share" XDG_STATE_HOME="$d/home/.local/state" "XDG_RUNTIME_DIR=/run/user/$(id -u)" "CODEX_HOME=$d/home/.codex")
    return
  fi
  SBE=(XDG_CONFIG_HOME="$d/home/.config" XDG_DATA_HOME="$d/home/.local/share" XDG_RUNTIME_DIR="$d/run" "CODEX_HOME=$d/home/.codex")
  if [ "$1" = b ]; then SBE+=("PATH=$WORK/binb:$RB:$PATH"); fi
}

UDIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
RT=/run/user/$(id -u)
ACT_NOTES=
act_note() { echo "$*" | mask >>"$WORK/act-notes.txt"; }
svc() { systemctl --user "$@"; }

act_cleanup() { # always: disable and remove the units and the drop-in, reload, forget failures
  [ -n "${PREFIX:-}" ] || return 0
  case $PREFIX in hh-accept-*) ;; *) return 0 ;; esac
  svc disable --now "$PREFIX-agent.socket" "$PREFIX-relay.socket" >/dev/null 2>&1 || true
  svc stop "$PREFIX-agent.service" >/dev/null 2>&1 || true
  rm -f "${UDIR:?}/${PREFIX:?}-agent.socket" "${UDIR:?}/${PREFIX:?}-relay.socket" "${UDIR:?}/${PREFIX:?}-agent.service"
  rm -rf "${UDIR:?}/${PREFIX:?}-agent.service.d" "${UDIR:?}/${PREFIX:?}-agent.socket.d" "${UDIR:?}/${PREFIX:?}-relay.socket.d"
  svc daemon-reload >/dev/null 2>&1 || true
  svc reset-failed >/dev/null 2>&1 || true
  # the socket files outlive their units, and an agent started on demand after a failed activation outlives them too
  rm -f "${RT:?}/harness-hooks/agent.sock" "${RT:?}/${PREFIX:?}/agent.sock"
  rmdir "$RT/harness-hooks" "$RT/$PREFIX" 2>/dev/null || true
  { echo "# after cleanup: systemctl --user list-unit-files | grep harness"; svc list-unit-files 2>&1 | grep harness || echo "(empty)"; ls "$UDIR" 2>&1 | grep -i harness || echo "(no harness file in $UDIR)"; } | mask >"$WORK/act-cleanup.txt" 2>&1
}

act_setup() {
  PREFIX=hh-accept-$$
  trap act_cleanup EXIT
  if [ -e "$RT/harness-hooks/agent.sock" ] || svc list-unit-files 2>/dev/null | grep -q "harness-hooks"; then
    echo "a real harness-hooks agent socket or unit exists: stopping" >&2; exit 3
  fi
  stop_agent a   # the on-demand agent of sandbox a would hold the relay port
  local d=$WORK/sb-s login=$WORK/login-s.json
  mkdir -p "$d/home" "$UDIR"
  curl -fsS "$HU/install/install.sh" -o "$WORK/install.sh"
  curl -fsS "$FRONT/__mint" >"$login" && chmod 600 "$login"
  env -i HOME="$d/home" PATH="$WORK/bin:$RB:/usr/bin:/bin" XDG_CONFIG_HOME="$d/home/.config" XDG_DATA_HOME="$d/home/.local/share" XDG_STATE_HOME="$d/home/.local/state" \
    XDG_RUNTIME_DIR="$RT" DBUS_SESSION_BUS_ADDRESS="unix:path=$RT/bus" LANG=C HOOK_TEST_SEAMS=1 HOOK_UNIT_PREFIX="$PREFIX" HOOK_SYSTEMD_USER_DIR="$UDIR" HOOK_TOKEN_STORE=file \
    sh "$WORK/install.sh" --url "$HU" --issuer "$ISSUER" --login-file "$login" --apply >"$WORK/logs/install-s.log" 2>&1
  rm -f "${login:?}"
  grep -E "units:|activation|login" "$WORK/logs/install-s.log" | mask >>"$WORK/act-notes.txt"
  # the drop-in: the user manager starts the service with the sandbox's HOME and XDG dirs; the runtime dir stays the real one
  mkdir -p "$UDIR/$PREFIX-agent.service.d"
  cat >"$UDIR/$PREFIX-agent.service.d/test.conf" <<DROP
[Unit]
StartLimitIntervalSec=0
[Service]
Environment=HOME=$d/home
Environment=XDG_CONFIG_HOME=$d/home/.config
Environment=XDG_DATA_HOME=$d/home/.local/share
Environment=XDG_STATE_HOME=$d/home/.local/state
Environment=HOOK_TOKEN_STORE=file
DROP
  # the HOOK_UNIT_PREFIX seam also renames the socket directory (%t/<prefix>/agent.sock), but the agent expects %t/harness-hooks/agent.sock:
  # point the sandbox unit at the real path (no real agent uses it, checked above)
  sed -i "s#%t/$PREFIX/agent.sock#%t/harness-hooks/agent.sock#" "$UDIR/$PREFIX-agent.socket"
  # the test restarts the units every few seconds: no start rate limit on the sockets either
  for u in agent relay; do mkdir -p "$UDIR/$PREFIX-$u.socket.d"; printf '[Unit]\nStartLimitIntervalSec=0\n' >"$UDIR/$PREFIX-$u.socket.d/test.conf"; done
  svc daemon-reload
  svc stop "$PREFIX-agent.socket" "$PREFIX-relay.socket" "$PREFIX-agent.service" >/dev/null 2>&1 || true
  rmdir "$RT/$PREFIX" 2>/dev/null || true
  svc reset-failed >/dev/null 2>&1 || true
  svc start "$PREFIX-agent.socket" "$PREFIX-relay.socket"
  {
    echo "# unit files written by install.sh (sandbox prefix $PREFIX)"
    for n in agent.socket relay.socket agent.service; do echo "## $PREFIX-$n"; cat "$UDIR/$PREFIX-$n"; done
    echo "## drop-in test.conf"; cat "$UDIR/$PREFIX-agent.service.d/test.conf"
    echo "## is-active / is-enabled"; svc is-active "$PREFIX-agent.socket" "$PREFIX-relay.socket"; svc is-enabled "$PREFIX-agent.socket"
  } 2>&1 | mask >"$WORK/act-units.txt"
}

svc_stop() { # the service is inactive and both sockets listen with nothing pending. Stopping the service alone does not do it: from the
  # fourth cycle on, systemd started the service again within 250 ms of every `systemctl --user stop <service>` (journal in acceptance2-activation-notes.txt),
  # so the sockets are stopped with it and started again.
  svc stop "$PREFIX-agent.socket" "$PREFIX-relay.socket" "$PREFIX-agent.service" >/dev/null 2>&1 || true
  rm -f "${RT:?}/harness-hooks/agent.sock"
  svc reset-failed >/dev/null 2>&1 || true
  svc start "$PREFIX-agent.socket" "$PREFIX-relay.socket" >/dev/null 2>&1 || echo "WARNING: sockets did not start" >&2
  [ "$(svc is-active "$PREFIX-agent.socket")" = active ] || echo "WARNING: agent.socket not active" >&2
  [ "$(svc is-active "$PREFIX-agent.service")" != active ] || echo "WARNING: service still active" >&2
  sleep 0.3
}
probe() { # <event> <session id>  -> ms, rc, answer
  sbenv s
  env "${SBE[@]}" python3 -I "$HERE/acceptance2-probe.py" "$(state_of s)/current/bin/harness-hooks" claude "$1" "$2"
}
rows_since() { awk -F'\t' -v t="$1" 'NR>1 && $1>=t' "$WORK/server-timing.tsv" | wc -l; }
front_ctl() { curl -fsS "$FRONT/$1" >/dev/null; }

phase_activation() {
  local n=${1:-10} i t0 r1 r2 f1 f2
  act_setup
  : >"$WORK/act-a.tsv"; : >"$WORK/act-b.tsv"
  printf 'sample\tkind\tms\n' >"$WORK/act-a.tsv"
  # (a) the first hook after the agent exited (service stopped, sockets listening); the refresh token is good and the fake answers at once
  for i in $(seq "$n"); do
    svc_stop; r1=$(probe SessionStart "acc-a-$i"); sleep 0.5; r2=$(probe PreToolUse "acc-a-$i")
    printf '%s\tbinary-SessionStart-first\t%s\n%s\tbinary-PreToolUse-second\t%s\n' "$i" "${r1%%$'\t'*}" "$i" "${r2%%$'\t'*}" >>"$WORK/act-a.tsv"
    echo -e "$i\t$r1" >>"$WORK/act-a-answers.tsv"
  done
  for i in $(seq "$n"); do svc_stop; claude_once s actp "$i" "$CLAUDE_COLD_PROMPT"; done
  python3 -I - "$(state_of s)/rendered/claude-marketplace/harness-hooks/hooks/hooks.json" "$WORK/http-only-s.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
json.dump({"hooks": {"PreToolUse": d["hooks"]["PreToolUse"]}}, open(sys.argv[2], "w"))
PY
  chmod 600 "$WORK/http-only-s.json"
  for i in $(seq "$n"); do svc_stop; claude_once s acth "$i" "$CLAUDE_COLD_PROMPT" --settings "$WORK/http-only-s.json"; done
  # (b) warming: the token endpoint answers a refresh after 335 ms
  front_ctl "__delay?ms=335"
  printf 'sample\tms_first\trc_first\tserver_rows_after_first\tms_second\tserver_rows_after_second\tanswer_first\n' >"$WORK/act-b.tsv"
  for i in $(seq "$n"); do
    svc_stop; t0=$(now_ms)
    r1=$(probe SessionStart "acc-b-$i"); f1=$(rows_since "$t0")
    sleep 0.6
    r2=$(probe PreToolUse "acc-b-$i"); f2=$(rows_since "$t0")
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$i" "${r1%%$'\t'*}" "$(cut -f2 <<<"$r1")" "$f1" "${r2%%$'\t'*}" "$f2" >>"$WORK/act-b.tsv"
  done
  : >"$WORK/act-bh.tsv"; printf 'sample\thooks\tserver_rows\thook_ms\n' >"$WORK/act-bh.tsv"
  for i in $(seq "$n"); do
    svc_stop; t0=$(now_ms)
    claude_once s actw "$i" "Run the shell command true with the Bash tool twice, as two separate calls, then say done." --settings "$WORK/http-only-s.json"
    f1=$(rows_since "$t0")
    printf '%s\t%s\t%s\t%s\n' "$i" "$(python3 -I "$HERE/acceptance-parse-claude.py" s "$i" "$WORK/logs/claude-s-actw-$(printf %02d "$i").log" | wc -l)" "$f1" "$(python3 -I "$HERE/acceptance-parse-claude.py" s "$i" "$WORK/logs/claude-s-actw-$(printf %02d "$i").log" | cut -f7 | tr '\n' ' ')" >>"$WORK/act-bh.tsv"
  done
  front_ctl "__delay?ms=0"
  # (d) guards on the activated relay
  svc_stop
  local port key code
  port=$(sed -n 's/^HOOK_RELAY_PORT=//p' "$WORK/sb-s/home/.config/harness-hooks/client.env")
  key=$(tr -d '\n' <"$WORK/sb-s/home/.config/harness-hooks/relay.key")
  {
    printf 'case\tstatus\n'
    for c in valid nokey wrongkey wronghost origin getmethod; do
      case $c in
        valid) code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$port/hook/claude" -H "x-harness-hooks-key: $key" -H 'content-type: application/json' -d '{}') ;;
        nokey) code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$port/hook/claude" -H 'content-type: application/json' -d '{}') ;;
        wrongkey) code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$port/hook/claude" -H "x-harness-hooks-key: ${key%?}0" -H 'content-type: application/json' -d '{}') ;;
        wronghost) code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$port/hook/claude" -H "Host: evil.test:$port" -H "x-harness-hooks-key: $key" -H 'content-type: application/json' -d '{}') ;;
        origin) code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$port/hook/claude" -H 'Origin: http://evil.test' -H "x-harness-hooks-key: $key" -H 'content-type: application/json' -d '{}') ;;
        getmethod) code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/hook/claude" -H "x-harness-hooks-key: $key") ;;
      esac
      printf '%s\t%s\n' "$c" "$code"
    done
    printf 'socket-mode\t%s\n' "$(stat -c '%a' "$RT/harness-hooks/agent.sock" 2>&1)"
    printf 'socket-dir-mode\t%s\n' "$(stat -c '%a' "$RT/harness-hooks" 2>&1)"
  } >"$WORK/act-d.tsv"
  # (c) the refresh token is refused: login-needed state and exactly one notice
  front_ctl "__kill"
  svc_stop
  : >"$WORK/act-c.tsv"; printf 'step\tms\trc\tanswer\n' >"$WORK/act-c.tsv"
  local st=$WORK/sb-s/home/.local/state/harness-hooks/login-needed
  printf 'state file before: %s\n' "$([ -e "$st" ] && echo present || echo absent)" >>"$WORK/act-notes.txt"
  for step in 1 2 3; do r1=$(probe SessionStart "acc-c-1"); printf 'same-session-%s\t%s\n' "$step" "$r1" >>"$WORK/act-c.tsv"; sleep 0.6; done
  r1=$(probe SessionStart "acc-c-2"); printf 'new-session-first\t%s\n' "$r1" >>"$WORK/act-c.tsv"
  r1=$(probe SessionStart "acc-c-2"); printf 'new-session-second\t%s\n' "$r1" >>"$WORK/act-c.tsv"
  { printf 'state file after: %s mode %s\n' "$([ -e "$st" ] && echo present || echo absent)" "$(stat -c '%a' "$st" 2>&1)"; printf 'content: '; cat "$st" 2>&1; } | mask >>"$WORK/act-notes.txt"
  sbenv s; env "${SBE[@]}" "$(state_of s)/current/bin/harness-hooks" status 2>&1 | mask >"$WORK/act-status.txt" || true
  act_cleanup; trap - EXIT
}

phase_collect2() {
  local ev=$EV f base v phase n
  host_snapshot end
  mkdir -p "$SCRATCH/accept-raw-$(basename "$WORK")" && cp -r "$WORK/logs" "$WORK/server-timing.tsv" "$WORK/runs.tsv" "$SCRATCH/accept-raw-$(basename "$WORK")/"
  {
    printf 'variant\tphase\trun\tseq\tevent\tmatcher\ttransport\tms\tok\n'
    for f in "$WORK"/logs/claude-*.log; do
      base=$(basename "$f" .log); IFS=- read -r _ v phase n <<<"$base"
      python3 -I "$HERE/acceptance-parse-claude.py" "$v" "$n" "$f" | awk -F'\t' -v OFS='\t' -v p="$phase" '{print $1, p, $2, $3, $4, $5, $6, $7, $8}'
    done
  } >"$ev/acceptance2-claude-samples.tsv"
  { printf 'variant\tharness\tphase\trun\tstart_ms\tend_ms\tload1_at_end\n'; cat "$WORK/runs.tsv"; } >"$ev/acceptance2-runs.tsv"
  cp "$WORK/server-timing.tsv" "$ev/acceptance2-server-timing.tsv"
  for f in a b bh c d; do [ -f "$WORK/act-$f.tsv" ] && cp "$WORK/act-$f.tsv" "$ev/acceptance2-activation-$f.tsv"; done
  for f in units cleanup notes status; do [ -f "$WORK/act-$f.txt" ] && cp "$WORK/act-$f.txt" "$ev/acceptance2-activation-$f.txt"; done
  [ -f "$WORK/act-a-answers.tsv" ] && cp "$WORK/act-a-answers.tsv" "$ev/acceptance2-activation-a-answers.tsv"
  [ -f "$WORK/codex-sub.tsv" ] && cp "$WORK/codex-sub.tsv" "$ev/acceptance2-codex-sub-samples.tsv"
  [ -f "$WORK/codex-sub-notes.txt" ] && mask <"$WORK/codex-sub-notes.txt" >"$ev/acceptance2-codex-sub-notes.txt"
  cp "$WORK/host.txt" "$ev/acceptance2-host.txt"
  cp "$WORK/facts.txt" "$ev/acceptance2-facts.txt" 2>/dev/null || true
  mask <"$WORK/logs/install-a.log" >"$ev/acceptance2-install-a.log"
  [ -f "$WORK/logs/install-s.log" ] && mask <"$WORK/logs/install-s.log" >"$ev/acceptance2-install-s.log"
  python3 -I "$HERE/acceptance2-stats.py" "$ev" >"$ev/acceptance2-tables.md"
}

record_facts() { # the user manager after the reboot, the keyring, versions
  {
    echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"; echo "uptime: $(uptime)"
    echo "loginctl show-user: $(loginctl show-user "$(id -un)" -p Linger -p State 2>&1 | tr '\n' ' ')"
    echo "systemctl --user is-system-running: $(svc is-system-running 2>&1)"
    echo "secret service on the session bus: $(busctl --user list 2>/dev/null | grep -c -i -E 'org.freedesktop.secrets|kwallet') names; secret-tool: $(command -v secret-tool || echo absent)"
    echo "DBUS in the user manager: $(svc show-environment 2>&1 | grep '^DBUS_SESSION_BUS_ADDRESS=' | sed 's#=.*#=<set>#' | head -1)"
    echo "token store used by install.sh: $(grep -c 'no working keyring' "$WORK/logs/install-a.log") 'no working keyring' line(s) in the install log (file fallback)"
    echo "claude: $("$WORK/bin/claude" --version)"; echo "codex: $("$WORK/bin/codex" --version)"
    echo "refresh-token file: $(stat -c '%a' "$WORK/sb-a/home/.config/harness-hooks/refresh-token" 2>&1)"
  } >"$WORK/facts.txt"
}

CODEX_SUB_PROMPT='Spawn one subagent with your agent-spawning tool; its whole task is to reply with the word ok. Wait for it to finish, then say done.'

phase_codex_sub() { # Codex SubagentStart / SubagentStop: does the harness fire them, and what do they cost
  local n=${1:-10} i f
  trap codex_cleanup EXIT
  codex_prepare a
  SINK_PORT=$(python3 -I -c "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1])")
  nohup bun "$HERE/codex-sink.ts" "$SINK_PORT" "$WORK/codex-sink-sub.jsonl" >"$WORK/sink-sub.log" 2>&1 &
  echo $! >"$WORK/sink.pid"; sleep 1
  stop_agent a
  codex_once a subwarmup 0 "$CODEX_SUB_PROMPT"
  for i in $(seq "$n"); do codex_once a sub "$i" "$CODEX_SUB_PROMPT"; done
  kill "$(cat "$WORK/sink.pid")" 2>/dev/null || true
  printf 'run\tevent\tms\trc\n' >"$WORK/codex-sub.tsv"
  for f in "$WORK"/logs/codex-a-sub-*.wrap.tsv; do
    [ -f "$f" ] || continue
    awk -F'\t' -v OFS='\t' -v r="$(basename "$f" .wrap.tsv | sed 's/.*-//')" '{printf "%s\t%s\t%.3f\t%s\n", r, $2, $3/1000, $4}' "$f" >>"$WORK/codex-sub.tsv"
  done
  {
    echo "codex $("$WORK/bin/codex" --version); prompt: $CODEX_SUB_PROMPT"
    echo "feature flags: $("$WORK/bin/codex" features list 2>&1 | grep -E '^multi_agent ' | tr -s ' ')"
    echo "tool calls seen in the last run (item types):"; grep -o '"type":"[a-z_]*"' "$WORK/logs/codex-a-sub-$(printf %02d "$n").out" | sort | uniq -c
  } >"$WORK/codex-sub-notes.txt"
  codex_cleanup; trap - EXIT
}
