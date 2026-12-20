#!/bin/bash
# G13 round 4: Claude PreToolUse/PostToolUse, our binary (command hook, exec form) against the loopback http relay, warm. Sources acceptance3.sh.
# Nothing here deletes anything. One process per phase; the units live between phases (prefix kept in $WORK/prefix).
#   ACCEPT_SCRATCH=<dir> bash acceptance4.sh setup            (builds the bundle, front, activated sandbox s, the two variant plugins)
#   ACCEPT_WORK=<dir> bash acceptance4.sh pilot | seq N | par N | teardown
# Rotation (fixed before any measured run): session k (1-based) of a phase runs variant ROT[(k-1) % 4], ROT = binary http http binary.
. "$(dirname "${BASH_SOURCE[0]}")/acceptance3.sh"
DEFAULT_ENV_HEADERS=ENG_PROJECT=project,ENG_AGENT_ROLE=role
export ACT_PREFIX=${ACT_PREFIX:-hh-accept4-$$}
ROT=(binary http http binary)
SEQ_PROMPT='Run the shell command true with the Bash tool four times. Make one Bash tool call per assistant turn: wait for each result before making the next call. Then say done.'
PAR_PROMPT=${PAR_PROMPT:-'Use the Bash tool to run three different commands: true, pwd and uname. You MUST send all three Bash tool calls together in a single response, as three parallel tool calls in the same turn, not one after another. After the results come back say done.'}

make_variants4() { # var4x/http = a snapshot of the installed render (HOOK_RELAY_HTTP=1); var4x/binary = the helper's own render with no relay key
  local s bin man ver port
  s=$(state_of s); bin=$s/current/bin/harness-hooks
  mkdir -p "$WORK/var4x/http" "$WORK/var4x/binary-market"
  cp -r "$s/rendered/claude-marketplace/harness-hooks/." "$WORK/var4x/http/"
  man=$s/current/manifest.txt
  port=$(sed -n 's/^HOOK_RELAY_PORT=//p' "$WORK/sb-s/home/.config/harness-hooks/client.env")
  ver=$(sed -n 's/^version[ \t]*//p' "$man" | head -1); ver=${ver:-0.4.0}
  # claude-render <template> <out> <state> <bundle version> <choices file> <relay port|-> <relay key file|-> <claim headers spec>; key file "-" = no proof of the loopback port
  "$bin" install-helper claude-render "$s/current/claude-marketplace" "$WORK/var4x/binary-market/m" "$s" "$ver" "$man" "$port" - "$DEFAULT_ENV_HEADERS" >"$WORK/var4x/binary-version.txt"
  mkdir -p "$WORK/var4x/binary"; cp -r "$WORK/var4x/binary-market/m/harness-hooks/." "$WORK/var4x/binary/"
  # the installed plugin runs PostToolUse for the Agent tool only; both variants get the matcher Agent|Bash so that the Bash tool calls fire PostToolUse
  for v in http binary; do
    python3 -I - "$WORK/var4x/$v/hooks/hooks.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for g in d["hooks"]["PostToolUse"]:
    g["matcher"] = "Agent|Bash"
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
  done
}
claude_variant_once() { # <variant> <kind> <n> <prompt>  (phase name = kind-variant)
  local variant=$1 kind=$2 n=$3 prompt=$4
  claude_once s "$kind-$variant" "$n" "$prompt" --plugin-dir "$WORK/var4x/$variant"
}
phase_pilot4() { claude_variant_once http pilot 1 "$SEQ_PROMPT"; claude_variant_once binary pilot 1 "$SEQ_PROMPT"; claude_variant_once http pilotp 1 "$PAR_PROMPT"; }

health4() { # front and server answer; the agent socket unit is active
  curl -fsS -m 3 "$FRONT/__refreshes" >/dev/null && curl -fsS -m 3 -o /dev/null "$HU/healthz" && [ "$(svc is-active "$PREFIX-agent.socket")" = active ] && echo ok || echo fail
}
phase_run4() { # <seq|par> <sessions per variant>: one warm-up per variant (apart), then 2*N sessions in the rotation
  local kind=$1 n=$2 k v prompt
  if [ "$kind" = seq ]; then prompt=$SEQ_PROMPT; else prompt=$PAR_PROMPT; fi
  claude_variant_once http "${kind}w" 0 "$prompt"; claude_variant_once binary "${kind}w" 0 "$prompt"
  for k in $(seq $((2 * n))); do
    v=${ROT[$(((k - 1) % 4))]}
    printf '%s\t%s\t%s\t%s\t%s\n' "$kind" "$k" "$v" "$(health4)" "$(cut -d' ' -f1 /proc/loadavg)" >>"$WORK/health4.tsv"
    claude_variant_once "$v" "$kind" "$k" "$prompt"
    printf '%s\t%s\t%s\n' "$kind" "$k" "$(systemctl --user is-active "$PREFIX-agent.service")" >>"$WORK/agent-active4.tsv" || true
  done
}

case ${1:-} in
  setup)
    setup; load; act_setup; trap - EXIT; echo "$PREFIX" >"$WORK/prefix"; make_variants4
    echo "WORK=$WORK"; echo "PREFIX=$PREFIX" ;;
  variants) load; make_variants4 ;;
  pilot|pilotp|seq|par|teardown)
    load; PREFIX=$(cat "$WORK/prefix"); export PREFIX; : >>"$WORK/health4.tsv"
    case $1 in
      pilot) phase_pilot4 ;;
      pilotp) claude_variant_once "${2:-http}" pilotp "${3:-1}" "$PAR_PROMPT" ;;
      seq) phase_run4 seq "${2:-28}" ;;
      par) phase_run4 par "${2:-36}" ;;
      teardown) act_cleanup; kill "$(cat "$WORK/front.pid")" 2>/dev/null || true ;;
    esac ;;
esac
