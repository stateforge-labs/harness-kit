#!/bin/sh
# harness-hooks installer. POSIX sh. Served by hooks-server at /install/install.sh and listed in the manifest.
#
#   sh install.sh --url https://<gateway>/hooks --issuer https://<authentik>/application/o/mcp-gateway/ [--login-file <f>] [--apply]
#
# What it does, in order: gets the access token (from --login-file, else from the login agent), detects the platform (uname) and the
# versions of the harnesses it finds (`claude`, `codex`, `opencode` and `agy` with --version), asks the server which transport
# each hook event should use (GET /install/manifest.txt?os=&arch=&claude=&codex=&opencode=&antigravity=, parsed in sh),
# refuses a lower serial, downloads only the files listed and checks their sha256 and size, then writes versions/<serial>/, swaps the
# `current` link, renders the hook files per transport and wires the harnesses it finds. The gateway authenticates every request
# (Authentik JWT); the sha256 values in the manifest only guard against a corrupt or truncated download. The bundle is not signed.
# With --login-file it then runs `harness-hooks login --import <file>`, which stores the refresh token and deletes the file.
#
# Needs sh, curl, gzip and one of sha256sum, shasum or openssl when the server has a binary for the platform: the JSON work then runs
# in `harness-hooks install-helper`. On a platform without a binary (or a server without /install/manifest.txt) it needs node 22+ or bun
# and runs install/helper.mjs from the bundle; the old shim then handles every hook.
#
# The login file (--login-file): a 0600 file with the one line {"access_token":"..","refresh_token":"..","expires_in":N}, as the
# bootstrap writes it. This script reads the access token from that exact form in sh (strict patterns, anything else is refused
# there), so a first install needs no JSON parser; any other JSON layout is read by the helper once one is installed.
#
# Never written: a token, a JWT, ~/.claude/settings.json (unless --claude-config-dir is given). The access token is in a
# header file in the private temporary directory while the files are fetched, and the directory is removed when the script ends.
set -eu
umask 022

PROG=install.sh
SUPPORTED_HARNESSES='claude codex opencode antigravity'
PLUGIN_KEY=harness-hooks@harness-hooks
DEFAULT_CLIENT_ID=mcp-gateway
# macOS keeps the on-demand start: there is no Mac to test a launchd agent on. The renderer exists (helper launchd-render) and is untested end to end.
LAUNCHD_ENABLED=0
UNIT_PREFIX=harness-hooks
LAUNCHD_LABEL=dev.harness-hooks.agent
DEFAULT_ENV_HEADERS='ENG_PROJECT=project,ENG_AGENT_ROLE=role'
LOCK_WAIT_STEPS=300
case ${HOOK_TEST_SEAMS:-}${HOOK_TEST_LOCK_WAIT_STEPS:-x} in 1[0-9]*) LOCK_WAIT_STEPS=${HOOK_TEST_LOCK_WAIT_STEPS} ;; esac # test seam: a short wait
STALE_LOCK_MINUTES=5
VERSION_TIMEOUT_S=5
HTTP_NOT_FOUND=404

URL=
ISSUER=
CLIENT_ID=
LOGIN_FILE=
IMPORT_FAILED=0
HARNESSES=
APPLY=0
CHECK=0
ROLLBACK=0
REFRESH=0
UNINSTALL=0
ALLOW_DOWNGRADE=0
FAIL_OPEN=0
FROM_FIRST_RELEASE=0
QUIET=0
CLAUDE_DIR=
TMP=
LOCKED=0
STAGE_DIR=
RT=
HBIN=
HJS=
REACHED=0
P_OS=
P_ARCH=
QUERY=
SEL=
CARRIED=
SYNC_WRITTEN=
M_SERIAL=
M_VERSION=
M_PLATFORM=none
M_ACTIVATION=none
MANAGER=none
SHIM_NEEDED=1

say() { [ "$QUIET" = 1 ] || printf '%s\n' "$*"; }
warn() { printf '%s: %s\n' "$PROG" "$*" >&2; }
die() { warn "$*"; exit 1; }

cleanup() {
  if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then rm -rf "${STAGE_DIR:?}"; fi
  if [ "$LOCKED" = 1 ]; then rm -rf "${STATE:?}"/lock; LOCKED=0; fi
  # A refresh that got an answer from the server counts for the day; one that did not leaves the stamp alone, and the
  # session trigger retries after HOOK_REFRESH_RETRY_S.
  # Only while the install is still there: a refresh that outlived an --uninstall must leave nothing behind (and never makes the directory).
  if [ "$REFRESH" = 1 ] && [ "$APPLY" = 1 ] && [ "$REACHED" = 1 ] && [ -f "$STATE/current/install.sh" ]; then : >"$STATE/refresh.stamp" 2>/dev/null || true; fi
  if [ -n "$TMP" ] && [ -d "$TMP" ]; then rm -rf "${TMP:?}"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

usage() {
  cat <<'EOF'
usage: install.sh --url <https base> --issuer <OIDC issuer url> [--client-id <id>] [--login-file <file>]
                  [--harness claude,codex,opencode,antigravity] [--claude-config-dir <dir>] [--apply] [--allow-downgrade] [--fail-open] [--quiet]
       install.sh --check [--harness ...] [--claude-config-dir <dir>]
       install.sh --rollback [--apply]
       install.sh --refresh [--apply] [--quiet]     (reads HOOK_URL from client.env; the token comes from the login agent)
       install.sh --uninstall [--claude-config-dir <dir>] [--apply]

--login-file is the 0600 file of a bootstrap login ({"access_token","refresh_token","expires_in"}). Without it the
script asks the login agent for the token (run 'harness-hooks login' first).

Without --apply the script checks the manifest and prints what it would do. It writes nothing.

Antigravity uses the local agy CLI and the harness-hooks entry in ~/.gemini/config/hooks.json.
Install agy on this machine first. Project hooks in .agents/hooks.json are left alone.

--uninstall logs out, stops and removes the socket units, removes the harness wiring this script wrote (other entries are left and
named), then the state directory and client.env. It runs as you and never needs root.
EOF
}

need_value() {
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then die "$1 needs a value"; fi
}

while [ "$#" -gt 0 ]; do
  case $1 in
    --url) need_value "$@"; URL=$2; shift 2 ;;
    --issuer) need_value "$@"; ISSUER=$2; shift 2 ;;
    --client-id) need_value "$@"; CLIENT_ID=$2; shift 2 ;;
    --login-file) need_value "$@"; LOGIN_FILE=$2; shift 2 ;;
    --harness) need_value "$@"; HARNESSES=$2; shift 2 ;;
    --claude-config-dir) need_value "$@"; CLAUDE_DIR=$2; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --check) CHECK=1; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --refresh) REFRESH=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --allow-downgrade) ALLOW_DOWNGRADE=1; shift ;;
    --fail-open) FAIL_OPEN=1; shift ;;
    --quiet) QUIET=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

[ $((CHECK + ROLLBACK + REFRESH + UNINSTALL)) -le 1 ] || die "--check, --rollback, --refresh and --uninstall exclude each other"

case ${HOME:-} in /*) ;; *) die "HOME must be an absolute path" ;; esac
STATE=${XDG_DATA_HOME:-$HOME/.local/share}/harness-hooks
ANTIGRAVITY_CONFIG=$HOME/.gemini/config/hooks.json
ANTIGRAVITY_KEPT=$STATE/rendered/antigravity-hooks.json
CONF=${XDG_CONFIG_HOME:-$HOME/.config}/harness-hooks
CLIENT_ENV=${HOOK_CLIENT_ENV:-$CONF/client.env}
# Test seam: other unit names, so a live test never touches the units of the machine it runs on.
if [ "${HOOK_TEST_SEAMS:-}" = 1 ] && [ -n "${HOOK_UNIT_PREFIX:-}" ]; then
  case $HOOK_UNIT_PREFIX in *[!a-z0-9-]* | -*) die "HOOK_UNIT_PREFIX has characters this script does not accept" ;; esac
  UNIT_PREFIX=$HOOK_UNIT_PREFIX
  LAUNCHD_LABEL=dev.$UNIT_PREFIX.agent
fi
case $STATE in *[!A-Za-z0-9._/+@-]*) die "the state directory path has characters this script does not accept: $STATE" ;; esac

# ---------------------------------------------------------------- small helpers

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    openssl dgst -sha256 "$1" | sed 's/^.*= //'
  fi
}

have_sha256() {
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || command -v openssl >/dev/null 2>&1
}

# Trims blanks (and a CR) from both ends, as the clients do (src/env.ts parseClientEnv).
trim_blanks() {
  tb_s=$1
  tb_s=${tb_s#"${tb_s%%[![:space:]]*}"}
  tb_s=${tb_s%"${tb_s##*[![:space:]]}"}
  printf '%s' "$tb_s"
}

# Two ways to read the key of a client.env line, for two jobs.
# DROP (the carry-over in write_client_env): env_key, the text before the first `=` reduced to [A-Za-z0-9_]. Over-matching is safe there:
# a line that might be ours is not carried over.
env_key() { printf '%s' "${1%%=*}" | LC_ALL=C tr -cd 'A-Za-z0-9_'; }

# READ (env_file_get and everything built on it) is exact, as parseClientEnv reads (String.trim() on the line, the key and the value): the
# blanks that trim() removes are ASCII blanks and these Unicode ones, here as UTF-8 byte strings: U+00A0, U+1680, U+2000..U+200A, U+2028,
# U+2029, U+202F, U+205F, U+3000 and U+FEFF. They are removed from both ends only; nothing else (punctuation included) is removed.
JS_BLANKS=$(printf '\302\240 \341\232\200 \342\200\200 \342\200\201 \342\200\202 \342\200\203 \342\200\204 \342\200\205 \342\200\206 \342\200\207 \342\200\210 \342\200\211 \342\200\212 \342\200\250 \342\200\251 \342\200\257 \342\201\237 \343\200\200 \357\273\277')

# trim() of the clients, on a string.
trim_js() {
  tj_s=$1
  tj_more=1
  while [ "$tj_more" = 1 ]; do
    tj_more=0
    tj_n=${tj_s#"${tj_s%%[![:space:]]*}"}
    tj_n=${tj_n%"${tj_n##*[![:space:]]}"}
    for tj_q in $JS_BLANKS; do
      case $tj_n in "$tj_q"*) tj_n=${tj_n#"$tj_q"} ;; esac
      case $tj_n in *"$tj_q") tj_n=${tj_n%"$tj_q"} ;; esac
    done
    if [ "$tj_n" != "$tj_s" ]; then tj_more=1; fi
    tj_s=$tj_n
  done
  printf '%s' "$tj_s"
}

# Reads KEY from a client.env style file: KEY=value lines, no quoting, no expansion, never sourced. Comments and lines without `=` are
# skipped; a line counts for KEY only when its trimmed key is exactly KEY; the last line wins.
env_file_get() {
  [ -f "$2" ] || return 0
  ef_value=
  while IFS= read -r ef_line || [ -n "$ef_line" ]; do
    ef_line=$(trim_js "$ef_line")
    case $ef_line in
      '#'* | '') ;;
      *=*)
        if [ "$(trim_js "${ef_line%%=*}")" = "$1" ]; then ef_value=$(trim_js "${ef_line#*=}"); fi
        ;;
    esac
  done <"$2"
  printf '%s' "$ef_value"
}

# Whether any line that only the wide rule takes for HOOK_SHIM_FAIL says `closed` (an exact line is read by env_file_get; this one looks like the key by env_key, the value reduced to [a-z]). Such a line may close a client, never open one.
env_file_closed_wide() {
  [ -f "$1" ] || return 1
  while IFS= read -r ecw_line || [ -n "$ecw_line" ]; do
    case $ecw_line in *=*) ;; *) continue ;; esac
    case $(trim_blanks "$ecw_line") in '#'*) continue ;; esac
    [ "$(env_key "$ecw_line")" = HOOK_SHIM_FAIL ] || continue
    [ "$(trim_js "${ecw_line%%=*}")" = HOOK_SHIM_FAIL ] && continue # an exact line is read by env_file_get, last line wins
    [ "$(printf '%s' "${ecw_line#*=}" | LC_ALL=C tr -cd 'abcdefghijklmnopqrstuvwxyz')" = closed ] && return 0
  done <"$1"
  return 1
}

# Whether client.env says closed: the exact reading, or the wide one (which can only add closed).
file_says_closed() {
  [ -f "$CLIENT_ENV" ] || return 1
  [ "$(env_file_get HOOK_SHIM_FAIL "$CLIENT_ENV")" = closed ] && return 0
  env_file_closed_wide "$CLIENT_ENV"
}

# A client.env that is a symlink, not ours, writable by others, or in a directory writable by others is ignored.
safe_env_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  [ -n "$(find "$1" -prune -user "$(id -u)" -print 2>/dev/null)" ] || return 1
  [ -z "$(find "$1" -prune \( -perm -020 -o -perm -002 \) -print 2>/dev/null)" ] || return 1
  se_dir=$(dirname "$1")
  [ -z "$(find "$se_dir" -prune \( -perm -020 -o -perm -002 \) -print 2>/dev/null)" ] || return 1
  return 0
}

# http://127.0.0.1 or http://localhost, then nothing, a path, or :<digits> and then nothing or a path (no userinfo, no query).
is_loopback_url() {
  case $1 in
    http://127.0.0.1*) il_rest=${1#http://127.0.0.1} ;;
    http://localhost*) il_rest=${1#http://localhost} ;;
    *) return 1 ;;
  esac
  case $il_rest in
    '' | /*) return 0 ;;
    :*)
      il_port=${il_rest#:}
      il_port=${il_port%%/*}
      case $il_port in '' | *[!0-9]*) return 1 ;; esac
      [ "${#il_port}" -le 5 ]
      return ;;
  esac
  return 1
}

find_runtime() {
  RT=
  # The recorded runtime is run only when client.env is one the clients would read too (not a symlink, ours, not
  # writable by others, in a directory not writable by others). Otherwise it is ignored, and PATH decides.
  fr_recorded=
  if [ "$REFRESH" = 1 ] && safe_env_file "$CLIENT_ENV"; then fr_recorded=$(env_file_get HOOK_RUNTIME "$CLIENT_ENV"); fi
  if [ -n "$fr_recorded" ] && [ -x "$fr_recorded" ] && runtime_ok "$fr_recorded"; then RT=$fr_recorded; return 0; fi
  for fr_name in node bun; do
    fr_path=$(command -v "$fr_name" 2>/dev/null) || continue
    case $fr_path in /*) ;; *) continue ;; esac
    if runtime_ok "$fr_path"; then RT=$fr_path; return 0; fi
  done
  return 1
}

runtime_ok() {
  case $(basename "$1") in
    bun) "$1" --version >/dev/null 2>&1 ;;
    *)
      ro_major=$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null) || return 1
      [ "${ro_major:-0}" -ge 22 ] 2>/dev/null
      ;;
  esac
}

# The JSON work runs in the install helper: the compiled `harness-hooks install-helper` (binary path), else install/helper.mjs in the
# runtime. HBIN or HJS names the one in use; none is set until a verified bundle (or an installed one) provides it.
is_binary() { # a compiled file, not the sh wrapper of the shim path
  [ -f "$1" ] && [ ! -L "$1" ] && [ -x "$1" ] && [ "$(head -c 2 "$1")" != '#!' ]
}

js() {
  # Running the helper for a preview must not create Bun's transpiler cache in the user's home.
  if [ -n "$HBIN" ]; then "$HBIN" install-helper "$@"; else BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "$RT" "$HJS" "$@"; fi
}

have_helper() { [ -n "$HBIN" ] || [ -n "$HJS" ]; }

# The helper of the installed bundle, by its real directory (so a swap of `current` does not change it mid-run).
use_installed_helper() {
  uh_serial=$(installed_serial) || { HBIN=; HJS=; return 1; }
  use_helper_of "$STATE/versions/$uh_serial"
}

# The helper of one version directory (the staged-in version before it is current, or the installed one).
use_helper_of() { # <version dir>
  HBIN=; HJS=
  uh_dir=$1
  if is_binary "$uh_dir/bin/harness-hooks"; then HBIN=$uh_dir/bin/harness-hooks; return 0; fi
  if [ -f "$uh_dir/install/helper.mjs" ] && { [ -n "$RT" ] || find_runtime; }; then HJS=$uh_dir/install/helper.mjs; return 0; fi
  return 1
}

fetch() { # <relative path> <out file>
  if is_loopback_url "$URL"; then
    curl -sS -f --max-redirs 0 --connect-timeout 10 --max-time 120 --proto =http --noproxy '*' -H "@$TMP/headers" -o "$2" "$URL/install/$1" 2>/dev/null
  else
    curl -sS -f --max-redirs 0 --connect-timeout 10 --max-time 120 --proto =https -H "@$TMP/headers" -o "$2" "$URL/install/$1" 2>/dev/null
  fi
}

# Like fetch, but never fails on an HTTP status: prints the status (000 when curl could not connect).
fetch_code() { # <relative path> <out file>
  fc_code=
  if is_loopback_url "$URL"; then
    fc_code=$(curl -sS --max-redirs 0 --connect-timeout 10 --max-time 120 --proto =http --noproxy '*' -H "@$TMP/headers" -o "$2" -w '%{http_code}' "$URL/install/$1" 2>/dev/null) || fc_code=000
  else
    fc_code=$(curl -sS --max-redirs 0 --connect-timeout 10 --max-time 120 --proto =https -H "@$TMP/headers" -o "$2" -w '%{http_code}' "$URL/install/$1" 2>/dev/null) || fc_code=000
  fi
  printf '%s' "$fc_code"
}

installed_serial() {
  is_link=$(readlink "$STATE/current" 2>/dev/null) || return 1
  is_serial=${is_link##*/}
  case $is_serial in '' | *[!0-9]*) return 1 ;; esac
  [ -d "$STATE/versions/$is_serial" ] || return 1
  printf '%s' "$is_serial"
}

# Compares an installed version directory with a list of installed files (sha size path per line) and, when given, with
# the manifest bytes.
tree_matches() { # <dir> <tree list> [<manifest>]
  while read -r tm_sha _ tm_path; do
    tm_at=$tm_path
    # The bundle's claude-marketplace/ is the template; once it is rendered, the two files that render changes hold the rendered hooks (claude_template),
    # and the pristine copy in claude-template/ is what the manifest describes.
    case $tm_path in
      claude-marketplace/harness-hooks/hooks/hooks.json | claude-marketplace/harness-hooks/.claude-plugin/plugin.json)
        if [ -d "$1/claude-template" ]; then tm_at=claude-template/${tm_path#claude-marketplace/}; fi ;;
    esac
    [ -f "$1/$tm_at" ] && [ ! -L "$1/$tm_at" ] || return 1
    [ "$(sha256_of "$1/$tm_at")" = "$tm_sha" ] || return 1
  done <"$2"
  if [ -n "${3:-}" ]; then
    cmp -s "$3" "$1/manifest.txt" || return 1
  fi
  return 0
}

is_hex64() {
  case $1 in *[!0-9a-f]*) return 1 ;; esac
  [ "${#1}" = 64 ]
}

is_count() { # a whole number of at most 12 digits
  case $1 in '' | *[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 12 ]
}

safe_rel_path() {
  case $1 in
    '' | /* | */ | *//* | . | .. | ./* | */./* | */. | ../* | */../* | */..) return 1 ;;
    *[!A-Za-z0-9._@+/-]*) return 1 ;;
  esac
  return 0
}

# The path a downloaded file has in the installed tree: the platform binary bin/<platform>/harness-hooks.gz becomes bin/harness-hooks.
installed_path() {
  case $1 in
    bin/*/*.gz) ip_base=${1##*/}; printf 'bin/%s' "${ip_base%.gz}" ;;
    *.gz) printf '%s' "${1%.gz}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# Parses a text manifest (contract C4) with strict patterns; anything it does not know is refused. Sets M_SERIAL, M_VERSION,
# M_PLATFORM and writes $TMP/files.txt (downloaded files: sha size path), $TMP/unpacked.txt, $TMP/tree.txt (installed files) and
# $TMP/choices.txt (the choice lines).
load_manifest() { # <manifest.txt>
  lm_src=$1
  M_SERIAL=; M_VERSION=; M_PLATFORM=; M_ACTIVATION=none
  lm_schema=0
  : >"$TMP/files.txt"; : >"$TMP/unpacked.txt"; : >"$TMP/tree.txt"; : >"$TMP/choices.txt"
  while IFS= read -r lm_line || [ -n "$lm_line" ]; do
    set -f
    # shellcheck disable=SC2086
    set -- $lm_line
    set +f
    if [ "$lm_line" != "$*" ]; then warn "the manifest has a line with odd spacing"; return 1; fi
    case ${1:-} in
      schema)
        if [ "$#" != 2 ] || [ "$2" != 2 ]; then warn "the manifest schema is not 2"; return 1; fi
        lm_schema=1 ;;
      version)
        [ "$#" = 2 ] || return 1
        case $2 in '' | *[!0-9A-Za-z.+-]*) warn "the manifest version is not accepted"; return 1 ;; esac
        M_VERSION=$2 ;;
      serial)
        if [ "$#" != 2 ] || ! is_count "$2"; then warn "the manifest serial is not a number"; return 1; fi
        M_SERIAL=$2 ;;
      platform)
        [ "$#" = 2 ] || return 1
        case $2 in
          none) ;;
          *[!a-z0-9-]*) warn "the manifest platform is not accepted"; return 1 ;;
          *-*-*) warn "the manifest platform is not accepted"; return 1 ;;
          ?*-?*) ;;
          *) warn "the manifest platform is not accepted"; return 1 ;;
        esac
        M_PLATFORM=$2 ;;
      matrix) if [ "$#" != 2 ] || ! is_hex64 "$2"; then warn "the manifest matrix is not a sha256"; return 1; fi ;;
      activation)
        if [ "$#" != 2 ]; then warn "the manifest activation is not accepted"; return 1; fi
        case $2 in systemd | none) M_ACTIVATION=$2 ;; *) warn "the manifest activation is not accepted"; return 1 ;; esac ;;
      choice)
        [ "$#" = 5 ] || { warn "the manifest has a malformed choice line"; return 1; }
        case $2 in claude | codex | opencode | antigravity) ;; *) warn "the manifest names an unknown harness: $2"; return 1 ;; esac
        case $3 in '' | .* | *. | *..* | *[!A-Za-z.]*) warn "the manifest has an event name this script does not accept"; return 1 ;; esac
        case $4 in aot | plugin | shim) ;; *) warn "the manifest names an unknown transport: $4"; return 1 ;; esac
        case $5 in '' | *[!A-Za-z0-9._-]*) warn "the manifest has a row id this script does not accept"; return 1 ;; esac
        printf '%s\n' "$lm_line" >>"$TMP/choices.txt" ;;
      file | unpacked)
        if [ "$#" != 4 ] || ! is_hex64 "$2" || ! is_count "$3" || ! safe_rel_path "$4"; then warn "the manifest has a malformed $1 line"; return 1; fi
        case $4 in manifest.txt | manifest.json) warn "the manifest lists itself"; return 1 ;; esac
        if [ "$1" = file ]; then
          if grep -q " $4\$" "$TMP/files.txt"; then warn "the manifest lists a path twice: $4"; return 1; fi
          printf '%s %s %s\n' "$2" "$3" "$4" >>"$TMP/files.txt"
        else
          case $4 in *.gz) ;; *) warn "the manifest unpacks a file that is not .gz: $4"; return 1 ;; esac
          printf '%s %s %s\n' "$2" "$3" "$4" >>"$TMP/unpacked.txt"
        fi ;;
      *) warn "the manifest has a line this script does not know"; return 1 ;;
    esac
  done <"$lm_src"
  if [ "$lm_schema" != 1 ] || [ -z "$M_SERIAL" ] || [ -z "$M_VERSION" ] || [ -z "$M_PLATFORM" ]; then warn "the manifest lacks schema, version, serial or platform"; return 1; fi
  [ -s "$TMP/files.txt" ] || { warn "the manifest lists no files"; return 1; }
  while read -r lm_sha lm_size lm_path; do
    case $lm_path in
      *.gz)
        lm_u=$(grep " $lm_path\$" "$TMP/unpacked.txt") || { warn "the manifest has no unpacked row for $lm_path"; return 1; }
        [ "$(printf '%s\n' "$lm_u" | wc -l | tr -d ' ')" = 1 ] || { warn "the manifest has two unpacked rows for $lm_path"; return 1; }
        # shellcheck disable=SC2086
        set -- $lm_u
        lm_sha=$1; lm_size=$2 ;;
    esac
    lm_inst=$(installed_path "$lm_path")
    if grep -q " $lm_inst\$" "$TMP/tree.txt"; then warn "the manifest installs a path twice: $lm_inst"; return 1; fi
    printf '%s %s %s\n' "$lm_sha" "$lm_size" "$lm_inst" >>"$TMP/tree.txt"
  done <"$TMP/files.txt"
  return 0
}

# A manifest.json (G11/G12 bundles, and servers without /install/manifest.txt) becomes the same text form: platform none, no choices.
json_to_text() { # <manifest.json> <out manifest.txt>
  js manifest "$1" >"$TMP/manifest.lines" || return 1
  {
    printf 'schema 2\n'
    while read -r jt_kind jt_a jt_b jt_c; do
      case $jt_kind in
        version | serial) printf '%s %s\n' "$jt_kind" "$jt_a" ;;
        file) printf 'file %s %s %s\n' "$jt_a" "$jt_b" "$jt_c" ;;
      esac
    done <"$TMP/manifest.lines"
    printf 'platform none\n'
  } >"$2"
}

has_manifest_file() { grep -q " $1\$" "$TMP/files.txt"; }
has_choice() { grep -q "^choice $1 [A-Za-z]* $2 " "$TMP/choices.txt"; }

# ---------------------------------------------------------------- platform and harness versions

detect_platform() {
  P_OS=$(uname -s 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '_') || P_OS=
  case $P_OS in linux | darwin) ;; '') P_OS=unknown ;; esac
  P_ARCH=$(uname -m 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '_') || P_ARCH=
  case $P_ARCH in
    x86_64 | amd64) P_ARCH=x64 ;;
    aarch64 | arm64) P_ARCH=arm64 ;;
    '') P_ARCH=unknown ;;
  esac
}

# <seconds> <command...>: stdin closed, stdout kept; killed after the time (with `timeout` when the system has it).
run_limited() {
  rl_s=$1; shift
  if command -v timeout >/dev/null 2>&1; then timeout "$rl_s" "$@" </dev/null; return; fi
  rl_rc=0
  "$@" </dev/null &
  rl_pid=$!
  (sleep "$rl_s"; kill "$rl_pid" 2>/dev/null) >/dev/null 2>&1 &
  rl_watch=$!
  wait "$rl_pid" || rl_rc=$?
  kill "$rl_watch" 2>/dev/null || true
  return "$rl_rc"
}

# ^[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.]+)?$ and at most 40 characters.
version_ok() {
  [ "${#1}" -le 40 ] || return 1
  vo_core=${1%%[-+]*}
  vo_rest=${1#"$vo_core"}
  case $vo_core in '' | .* | *. | *..* | *[!0-9.]*) return 1 ;; esac
  [ "$(printf '%s' "$vo_core" | tr -cd '.' | wc -c | tr -d ' ')" -le 3 ] || return 1
  case $vo_rest in
    '') ;;
    [-+]?*) case ${vo_rest#?} in *[!0-9A-Za-z.]*) return 1 ;; esac ;;
    *) return 1 ;;
  esac
  return 0
}

# The executable on PATH and the harness name used by the manifest and /hook route can differ.
harness_command() { case $1 in antigravity) printf 'agy' ;; *) printf '%s' "$1" ;; esac; }

# Prints the version a harness reports, or nothing: the first word of the first lines of `<harness> --version` that is a version.
harness_version() {
  command -v "$1" >/dev/null 2>&1 || return 0
  hv_file=$TMP/version.$1
  run_limited "$VERSION_TIMEOUT_S" "$1" --version >"$hv_file" 2>/dev/null || return 0
  set -f
  # shellcheck disable=SC2046
  for hv_word in $(head -c 512 "$hv_file" | head -n 5); do
    if version_ok "$hv_word"; then printf '%s' "$hv_word"; set +f; return 0; fi
  done
  set +f
  return 0
}

# A relative XDG_STATE_HOME is ignored (the agent ignores it too): nothing is removed relative to the working directory.
state_home() { case "${XDG_STATE_HOME:-}" in /*) printf '%s' "$XDG_STATE_HOME" ;; *) printf '%s/.local/state' "$HOME" ;; esac; }

# Whether this client fails closed (the hooks then deny when no answer comes). Closed is the union: the process environment OR client.env says
# exactly `closed`. Any other value, junk or empty included, means "not closed" for that source. A transient environment value never
# downgrades a closed install: only `--fail-open` does, and it rewrites the client.env line. The clients read it by the same rule
# (src/env.ts), so a hook process and the installer agree.
fail_closed() {
  [ "$FAIL_OPEN" = 1 ] && return 1
  [ "${HOOK_SHIM_FAIL:-}" = closed ] && return 0
  file_says_closed
}

# Said once per run: what decides, and the way out, when the sources disagree or the file cannot be trusted.
fail_closed_note() {
  if [ "$FAIL_OPEN" = 1 ]; then say "fail-open: --fail-open was given; HOOK_SHIM_FAIL=open is written to client.env"; return 0; fi
  fcn_file=
  if file_says_closed; then fcn_file=closed; fi
  if [ "$fcn_file" = closed ] && [ "${HOOK_SHIM_FAIL-closed}" != closed ]; then
    warn "client.env says HOOK_SHIM_FAIL=closed; the environment value '$HOOK_SHIM_FAIL' does not open it. This client stays closed. To open it, run this with --fail-open."
  fi
  if [ "$fcn_file" = closed ] && [ -f "$CLIENT_ENV" ] && ! safe_env_file "$CLIENT_ENV"; then
    warn "client.env says HOOK_SHIM_FAIL=closed but is not safe (a link, or open to others): this install is closed, and the clients ignore an unsafe client.env until its permissions are fixed."
  fi
}

# MANAGER=systemd only when this is Linux and a user manager answers (detected, never typed): the server then asks for socket activation.
detect_manager() {
  MANAGER=none
  [ "$P_OS" = linux ] || return 0
  detect_activation
  if [ "$ACT" = systemd ]; then MANAGER=systemd; fi
  return 0
}

# QUERY=os=..&arch=..&claude=..&manager=..: the selected harnesses with their versions, 0 for one whose version cannot be read (the server then chooses the shim).
build_query() {
  fail_closed_note
  QUERY="os=$P_OS&arch=$P_ARCH"
  for bq_h in $SUPPORTED_HARNESSES; do
    wants "$bq_h" || continue
    bq_v=$(harness_version "$(harness_command "$bq_h")")
    # A literal + in build metadata would decode to a space in a query string.
    case $bq_v in *+*) bq_v=${bq_v%+*}%2B${bq_v#*+} ;; esac
    QUERY="$QUERY&$bq_h=${bq_v:-0}"
  done
  detect_manager
  QUERY="$QUERY&manager=$MANAGER"
  # Sessions that started before the first G13 refresh still run the first release's hook commands (Claude's cached plugin copy, Codex's
  # hooks.json read at start). They run shim/run-shim.sh, so while it is installed it stays: the server lists it on request. It goes with --uninstall.
  if [ -f "$STATE/current/shim/run-shim.sh" ]; then QUERY="$QUERY&shim=keep"; fi
}

private_tmp() {
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/harness-hooks-install.XXXXXX") || die "cannot make a temporary directory"
  chmod 700 "$TMP"
}

lock_acquire() { # <wait steps of 0.2 s>
  # A refresh and an uninstall only work on an install that is there: they never make the directory (return 2: it is not there).
  if [ "$REFRESH" = 1 ] || [ "$UNINSTALL" = 1 ]; then
    [ -d "$STATE" ] || return 2
  else
    [ -d "$STATE" ] || mkdir -p "$STATE" || die "cannot create $STATE"
  fi
  [ -w "$STATE" ] || die "$STATE is not writable"
  la_i=0
  while ! mkdir "$STATE/lock" 2>/dev/null; do
    la_pid=$(cat "$STATE/lock/pid" 2>/dev/null) || la_pid=
    la_stale=0
    if [ -n "$la_pid" ] && ! kill -0 "$la_pid" 2>/dev/null; then la_stale=1; fi
    if [ -z "$la_pid" ] && [ -n "$(find "$STATE/lock" -prune -mmin "+$STALE_LOCK_MINUTES" -print 2>/dev/null)" ]; then la_stale=1; fi
    if [ "$la_stale" = 1 ]; then
      # Take over with one atomic rename: of two waiters that see the same dead lock only one rename succeeds. The lock
      # that was moved must still be the dead one; if a new holder took the name in between, put it back.
      la_moved=$STATE/lock.stale.$$
      if mv "$STATE/lock" "$la_moved" 2>/dev/null; then
        la_moved_pid=$(cat "$la_moved/pid" 2>/dev/null) || la_moved_pid=
        la_dead=0
        if [ -n "$la_pid" ]; then
          if [ "$la_moved_pid" = "$la_pid" ]; then la_dead=1; fi
        elif [ -z "$la_moved_pid" ] && [ -n "$(find "$la_moved" -prune -mmin "+$STALE_LOCK_MINUTES" -print 2>/dev/null)" ]; then
          la_dead=1
        fi
        if [ "$la_dead" = 0 ] && [ ! -e "$STATE/lock" ]; then mv "$la_moved" "$STATE/lock" 2>/dev/null || rm -rf "${la_moved:?}"; else rm -rf "${la_moved:?}"; fi
      fi
      continue
    fi
    la_i=$((la_i + 1))
    [ "$la_i" -le "$1" ] || return 1
    sleep 0.2
  done
  LOCKED=1
  printf '%s\n' "$$" >"$STATE/lock/pid"
}

lock_release() {
  if [ "$LOCKED" = 1 ]; then rm -rf "${STATE:?}"/lock; LOCKED=0; fi
}

put_file() { # <source> <destination> <mode>   (an exclusive temp file in the same directory, then rename: a link planted at a temp name is never followed)
  pf_tmp=$(mktemp "$(dirname "$2")/.$(basename "$2").XXXXXX") || return 1
  if cp "$1" "$pf_tmp" && chmod "$3" "$pf_tmp" && mv -f "$pf_tmp" "$2"; then return 0; fi
  rm -f "${pf_tmp:?}"
  return 1
}

# Test seam (HOOK_TEST_SEAMS=1 only): the installer stops itself with SIGKILL at the boundary number HOOK_TEST_KILL_AT; HOOK_TEST_KILL_TRACE names a file
# that gets one `<n> <label>` line per boundary reached. Without the seams this does nothing.
KP_N=0
kill_point() { # <label>
  [ "${HOOK_TEST_SEAMS:-}" = 1 ] || return 0
  KP_N=$((KP_N + 1))
  if [ -n "${HOOK_TEST_KILL_TRACE:-}" ]; then printf '%s %s\n' "$KP_N" "$1" >>"$HOOK_TEST_KILL_TRACE"; fi
  if [ "${HOOK_TEST_KILL_AT:-}" = "$KP_N" ]; then kill -9 "$$"; fi
}

# Test seam (HOOK_TEST_SEAMS=1 only): a refresh stops at the named point (HOOK_TEST_REFRESH_PAUSE=<point>:<file>) by writing <file>.reached and
# waits (at most 60 s) until <file>.go exists. Points: before-lock (after the checks of the run, before it takes the lock), holding-lock (holding it, the checks done).
refresh_pause() { # <point>
  [ "${HOOK_TEST_SEAMS:-}" = 1 ] && [ "$REFRESH" = 1 ] || return 0
  case ${HOOK_TEST_REFRESH_PAUSE:-} in "$1":*) ;; *) return 0 ;; esac
  rp_file=${HOOK_TEST_REFRESH_PAUSE#*:}
  : >"$rp_file.reached"
  rp_i=0
  while [ ! -e "$rp_file.go" ] && [ "$rp_i" -lt 300 ]; do sleep 0.2; rp_i=$((rp_i + 1)); done
}

# Test seam (HOOK_TEST_SEAMS=1 only): an --uninstall stops right after it renamed the state directory away (HOOK_TEST_UNINSTALL_PAUSE=<file>: it writes
# <file>.reached and waits, at most 60 s, until <file>.go exists).
uninstall_pause() {
  [ "${HOOK_TEST_SEAMS:-}" = 1 ] && [ -n "${HOOK_TEST_UNINSTALL_PAUSE:-}" ] || return 0
  : >"$HOOK_TEST_UNINSTALL_PAUSE.reached"
  up_i=0
  while [ ! -e "$HOOK_TEST_UNINSTALL_PAUSE.go" ] && [ "$up_i" -lt 300 ]; do sleep 0.2; up_i=$((up_i + 1)); done
}

link_swap() { # <name> <relative target>
  ls_new=$STATE/.$1.new.$$
  rm -f "${ls_new:?}"
  ln -s "$2" "$ls_new"
  if ! mv -T "$ls_new" "$STATE/$1" 2>/dev/null; then
    ln -sfn "$2" "$STATE/$1"
    rm -f "${ls_new:?}"
  fi
}

# The directory of the agent socket (the contract's rule: XDG_RUNTIME_DIR, else TMPDIR/harness-hooks-<uid>).
agent_dir() {
  # A relative XDG_RUNTIME_DIR is ignored, as the agent and the clients do: all three must name the same directory.
  case "${XDG_RUNTIME_DIR:-}" in
    /*) printf '%s/harness-hooks' "$XDG_RUNTIME_DIR" ;;
    *) printf '%s/harness-hooks-%s' "${TMPDIR:-/tmp}" "$(id -u)" ;;
  esac
}

# Stops a running login agent after a swap and waits for it to go, so the next hook (or the login that follows) starts the agent of the new bundle.
stop_agent() {
  if have_unit_files && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    # The sockets stay: a connect would only start the service again, so nothing is probed. Stopped by its own `stop` op (it finishes a
    # refresh in flight first), then the unit is stopped so its state is settled.
    if systemctl --user is-active --quiet "$UNIT_PREFIX-agent.service" >/dev/null 2>&1; then
      js agent-stop "$(agent_dir)" || true
      systemctl --user stop "$UNIT_PREFIX-agent.service" >/dev/null 2>&1 || true
    fi
    return 0
  fi
  js agent-stop "$(agent_dir)" || true
}

# A regular file of this user that group and others cannot touch.
private_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  [ -n "$(find "$1" -prune -user "$(id -u)" -print 2>/dev/null)" ] || return 1
  [ -z "$(find "$1" -prune \( -perm -040 -o -perm -020 -o -perm -010 -o -perm -004 -o -perm -002 -o -perm -001 \) -print 2>/dev/null)" ] || return 1
  return 0
}

# Writes $TMP/headers from a login file in the exact one-line form the bootstrap writes, with sh only (no JSON parser). Anything else
# is refused here (returns 1). The token goes through printf, a builtin, so it is never in an argument list.
login_headers_sh() { # <login file>
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  private_file "$1" || return 1
  lh_line=; lh_more=
  { IFS= read -r lh_line || [ -n "$lh_line" ]; IFS= read -r lh_more || true; } <"$1"
  [ -z "$lh_more" ] || return 1
  case $lh_line in
    '{"access_token":"'*'","refresh_token":"'*'","expires_in":'*'}') ;;
    *) return 1 ;;
  esac
  lh_rest=${lh_line#'{"access_token":"'}
  lh_token=${lh_rest%%'"'*}
  lh_rest=${lh_rest#"$lh_token"'","refresh_token":"'}
  lh_refresh=${lh_rest%%'"'*}
  lh_rest=${lh_rest#"$lh_refresh"'","expires_in":'}
  lh_expires=${lh_rest%'}'}
  case $lh_token in '' | *[!A-Za-z0-9._~+/=-]*) return 1 ;; esac
  case $lh_refresh in '' | *[!A-Za-z0-9._~+/=-]*) return 1 ;; esac
  case $lh_expires in '' | *[!0-9.]*) return 1 ;; esac
  (umask 077; printf 'authorization: Bearer %s\n' "$lh_token" >"$TMP/headers")
}

# An install of the first release has no helper but a login agent that holds the login. Ask it for the token the way the released script
# did: when nothing answers, start the released agent (`sh bin/harness-hooks agent`, under its start lock), wait up to 15 s, read the
# token once, and stop that agent again. The socket directory and socket must be this user's, the directory closed to others. Writes
# $TMP/headers; fails (nothing written) when there is no such install, no runtime, no login or no answer. Never prints a token.
legacy_agent_headers() {
  # The guard is only that a node agent entry exists: a G13 bundle ships one too, but this runs only when no install helper is present.
  [ -f "$STATE/current/agent/harness-hooks.mjs" ] || return 1
  [ -n "$RT" ] || find_runtime || return 1
  cat >"$TMP/legacy-headers.cjs" <<'LEGACY_JS'
const fs = require("node:fs"), net = require("node:net"), path = require("node:path"), cp = require("node:child_process");
const [dir, out, wrapper, runtime] = process.argv.slice(2);
const sock = path.join(dir, "agent.sock");
const deadline = Date.now() + 15000;
const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const TOKEN = /^[A-Za-z0-9._~+\/=-]+$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ours = (st) => uid === undefined || st.uid === uid;
function dirOk(create) {
  let st;
  try { st = fs.lstatSync(dir); } catch (e) {
    if (!create || e.code !== "ENOENT") return false;
    try { fs.mkdirSync(dir, { mode: 0o700 }); st = fs.lstatSync(dir); } catch { return false; }
  }
  return st.isDirectory() && ours(st) && (st.mode & 0o077) === 0;
}
function sockOk() {
  try { const st = fs.lstatSync(sock); return st.isSocket() && ours(st); } catch (e) { return e.code === "ENOENT"; }
}
const ask = (request) => new Promise((resolve) => {
  const left = deadline - Date.now();
  if (left <= 0) return resolve({ status: "late" });
  let connected = false, done = false, buf = "";
  const c = net.createConnection(sock);
  const end = (r) => { if (done) return; done = true; clearTimeout(timer); c.destroy(); resolve(r); };
  const timer = setTimeout(() => end({ status: "late" }), left);
  c.setEncoding("utf8");
  c.on("connect", () => { connected = true; c.write(JSON.stringify(request) + "\n"); });
  c.on("data", (d) => {
    buf += d;
    const nl = buf.indexOf("\n");
    if (nl < 0 && buf.length < 16384) return;
    try { end({ status: "reply", value: JSON.parse(buf.slice(0, nl < 0 ? undefined : nl)) }); } catch { end({ status: "broken" }); }
  });
  c.on("error", () => end({ status: connected ? "broken" : "down" }));
  c.on("close", () => end({ status: connected ? "broken" : "down" }));
});
let child;
let started = false;
let lock;
const unlock = () => { if (lock) { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} lock = undefined; } };
// The released script's rule: a start lock older than 10 s belongs to a process that died; one rename takes it over.
function takeLock() {
  const dirLock = path.join(dir, "start.lock");
  for (let i = 0; i < 2; i++) {
    try { fs.mkdirSync(dirLock, { mode: 0o700 }); lock = dirLock; return true; } catch {}
    try {
      const st = fs.lstatSync(dirLock);
      if (!st.isDirectory() || Date.now() - st.mtimeMs <= 10000) return false;
      const moved = dirLock + ".stale." + process.pid;
      fs.renameSync(dirLock, moved);
      fs.rmSync(moved, { recursive: true, force: true });
    } catch { return false; }
  }
  return false;
}
async function finish(code) {
  unlock();
  if (started) {
    await ask({ op: "stop" }).catch(() => undefined);
    for (let i = 0; i < 50; i++) { if ((await ask({ op: "status" })).status === "down") break; await sleep(100); }
    if (child && child.exitCode === null && child.signalCode === null) { try { child.kill("SIGTERM"); } catch {} }
  }
  process.exit(code);
}
(async () => {
  if (!dirOk(false) && !(fs.existsSync(wrapper) && dirOk(true))) process.exit(1);
  if (!sockOk()) process.exit(1);
  let r;
  // Nothing answering (or an agent that went away mid-reply, as another installer's stop does) means: start it, while time is left.
  for (;;) {
    r = await ask({ op: "token" });
    if (r.status === "reply" || Date.now() >= deadline) break;
    if (!started && fs.existsSync(wrapper) && takeLock()) {
      child = cp.spawn("sh", [wrapper, "agent"], { detached: true, stdio: "ignore", env: { ...process.env, HOOK_RUNTIME: runtime } });
      child.on("error", () => {});
      child.unref();
      started = true;
    }
    await sleep(50);
  }
  unlock();
  const v = r.status === "reply" ? r.value : undefined;
  if (!v || v.ok !== true) return finish(v ? 3 : 1);
  const good = typeof v.authorization === "string" && v.authorization.startsWith("Bearer ") && TOKEN.test(v.authorization.slice(7)) && typeof v.exp === "number" && v.exp > Date.now() / 1000;
  if (!good) return finish(1);
  fs.writeFileSync(out, "authorization: " + v.authorization + "\n", { mode: 0o600 });
  return finish(0);
})().catch(() => finish(1));
LEGACY_JS
  "$RT" "$TMP/legacy-headers.cjs" "$(agent_dir)" "$TMP/headers" "$STATE/current/bin/harness-hooks" "$RT" 2>/dev/null && [ -s "$TMP/headers" ]
}

# Writes $TMP/headers (a curl header file, mode 600) from the login file, else from the login agent. Never prints a token.
get_token() {
  if [ -n "$LOGIN_FILE" ]; then
    if login_headers_sh "$LOGIN_FILE"; then return 0; fi
    if have_helper || use_installed_helper; then
      js login-headers "$LOGIN_FILE" "$TMP/headers" || die "cannot use the login file $LOGIN_FILE. Nothing was written."
      return 0
    fi
    die "the login file $LOGIN_FILE must be a regular file of yours with mode 600, in the one-line form this script reads without node or bun. Nothing was written."
  fi
  have_helper || use_installed_helper || {
    if legacy_agent_headers; then return 0; fi
    if [ "$REFRESH" = 1 ]; then say "refresh: the installed bundle has no install helper; skipped"; exit 0; fi
    if [ -f "$STATE/current/agent/harness-hooks.mjs" ]; then die "the login agent of the installed first release gave no token within 15 s. Run 'harness-hooks login' (or pass --login-file) and run this again. Nothing was written."; fi
    die "not logged in (no login agent is installed yet). Run 'harness-hooks login' once it is, or the bootstrap, or pass --login-file. Nothing was written."
  }
  gt_rc=0
  if [ -n "$HBIN" ]; then gt_runtime=; else gt_runtime=$RT; fi
  js agent-headers "$(agent_dir)" "$TMP/headers" "$STATE/current/bin/harness-hooks" "$gt_runtime" || gt_rc=$?
  [ "$gt_rc" = 0 ] && return 0
  if [ "$REFRESH" = 1 ]; then say "refresh: not logged in; skipped"; exit 0; fi
  if [ "$gt_rc" = 3 ]; then die "not logged in. Run 'harness-hooks login' (or pass --login-file). Nothing was written."; fi
  die "cannot get the access token from the login agent. Nothing was written."
}

# ~/.local/bin/harness-hooks -> $STATE/current/bin/harness-hooks. A different file or link there is never overwritten.
link_cli() {
  lc_target=$STATE/current/bin/harness-hooks
  [ -f "$lc_target" ] || { warn "the bundle has no bin/harness-hooks, so there is no 'harness-hooks' command"; return 0; }
  lc_dir=$HOME/.local/bin
  lc_link=$lc_dir/harness-hooks
  if [ -L "$lc_link" ] && [ "$(readlink "$lc_link")" = "$lc_target" ]; then
    say "cli: unchanged $lc_link"
  elif [ -e "$lc_link" ] || [ -L "$lc_link" ]; then
    say "cli: $lc_link exists and is left alone. Run $lc_target instead."
    return 0
  else
    if mkdir -p "$lc_dir" && ln -s "$lc_target" "$lc_link"; then say "cli: linked $lc_link"; else warn "cannot link $lc_link"; return 0; fi
  fi
  case ":${PATH:-}:" in *":$lc_dir:"*) ;; *) say "cli: add $lc_dir to your PATH to run 'harness-hooks login'." ;; esac
}

# Stores the bootstrap's login: `harness-hooks login --import <file>` keeps the refresh token and deletes the file.
import_login() {
  [ -n "$LOGIN_FILE" ] || return 0
  il_cmd=$STATE/current/bin/harness-hooks
  il_out=$TMP/import.out
  il_rc=0
  if [ -n "$HBIN" ]; then
    HOOK_CLIENT_ENV=$CLIENT_ENV "$il_cmd" login --import "$LOGIN_FILE" >"$il_out" 2>&1 || il_rc=$?
  elif [ ! -f "$il_cmd" ] || [ ! -f "$STATE/current/agent/harness-hooks.mjs" ]; then
    warn "login: the bundle has no login agent, so the login was not stored. Run 'harness-hooks login' once it is installed."
    IMPORT_FAILED=1
    return 0
  else
    HOOK_RUNTIME=$RT HOOK_CLIENT_ENV=$CLIENT_ENV sh "$il_cmd" login --import "$LOGIN_FILE" >"$il_out" 2>&1 || il_rc=$?
  fi
  if [ "$il_rc" = 0 ]; then
    while IFS= read -r il_line || [ -n "$il_line" ]; do say "login: $il_line"; done <"$il_out"
  else
    warn "login: could not store the login: $(cat "$il_out"). Run 'harness-hooks login'."
    IMPORT_FAILED=1
  fi
}

# ---------------------------------------------------------------- harness selection

select_harnesses() {
  sh_list=$HARNESSES
  if [ -z "$sh_list" ] && { [ "$REFRESH" = 1 ] || [ "$CHECK" = 1 ] || [ "$ROLLBACK" = 1 ]; } && [ -f "$STATE/harnesses" ]; then
    sh_list=$(cat "$STATE/harnesses")
  fi
  if [ -z "$sh_list" ]; then
    for sh_h in $SUPPORTED_HARNESSES; do
      if command -v "$(harness_command "$sh_h")" >/dev/null 2>&1; then sh_list=${sh_list:+$sh_list,}$sh_h; fi
    done
  fi
  SEL=
  OLDIFS=$IFS
  IFS=,
  for sh_h in $sh_list; do
    case $sh_h in
      claude | codex | opencode | antigravity) SEL=$SEL,$sh_h ;;
      *) IFS=$OLDIFS; die "unknown harness: $sh_h (use claude, codex, opencode, antigravity)" ;;
    esac
  done
  IFS=$OLDIFS
  SEL=${SEL#,}
  # A refresh updates every wired harness, not only the last selected one (a run with --harness codex leaves the others wired and carried).
  if [ "$REFRESH" = 1 ] && [ -z "$HARNESSES" ]; then
    for sh_h in $SUPPORTED_HARNESSES; do
      if ! wants "$sh_h" && harness_wired "$sh_h"; then SEL=${SEL:+$SEL,}$sh_h; fi
    done
  fi
}

wants() { case ",$SEL," in *",$1,"*) return 0 ;; esac; return 1; }

# ---------------------------------------------------------------- rendering and wiring

codex_target() { printf '%s' "${CODEX_HOME:-$HOME/.codex}/hooks.json"; }
opencode_target() { printf '%s' "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/harness-hooks.js"; }
rendered_dir() { printf '%s' "$STATE/rendered"; }
claude_marketplace() { printf '%s' "$STATE/rendered/claude-marketplace"; }

# The manifest of the current bundle as text (an older bundle's manifest.json was converted to $TMP/installed-manifest.txt).
current_manifest() {
  if [ -f "$STATE/current/manifest.txt" ]; then printf '%s' "$STATE/current/manifest.txt"; else printf '%s' "$TMP/installed-manifest.txt"; fi
}

plugin_version_of() { # <marketplace dir> -> the version of its plugin.json (a file this script's helper wrote), or nothing
  [ -f "$1/harness-hooks/.claude-plugin/plugin.json" ] || return 0
  sed -n 's/^  "version": "\([^"]*\)",\{0,1\}$/\1/p' "$1/harness-hooks/.claude-plugin/plugin.json" | head -n 1
}

# The bundle's own marketplace (the template) is kept pristine as claude-template/ the first time this version is rendered, because the next step puts the
# rendered hooks at the old path. A bundle from the first release has only claude-marketplace/, which is its template until then.
claude_template() {
  if [ ! -d "$STATE/current/claude-template" ] && [ -d "$STATE/current/claude-marketplace" ]; then
    ct_new=$(readlink "$STATE/current")/claude-template.new.$$
    rm -rf "${STATE:?}/${ct_new:?}"
    if cp -R "$STATE/current/claude-marketplace" "$STATE/$ct_new"; then
      mv "$STATE/$ct_new" "$STATE/current/claude-template" || { rm -rf "${STATE:?}/${ct_new:?}"; return 1; }
    else
      rm -rf "${STATE:?}/${ct_new:?}"
      return 1
    fi
  fi
  if [ -d "$STATE/current/claude-template" ]; then printf '%s' "$STATE/current/claude-template"; else printf '%s' "$STATE/current/claude-marketplace"; fi
}

# ---- wired harnesses
# A harness is WIRED when something really installed points at this state directory (the install record is not consulted; a link is followed, because a
# dotfile manager makes these files links):
#   opencode: the loader file at the OpenCode plugin path, a regular file that names our loader;
#   codex:    the Codex hooks.json, a file that names a command under $STATE/current/;
#   antigravity: a named entry installed in the user's hooks.json that still points at $STATE/current/;
#   claude:   a settings.json (the --claude-config-dir given, the recorded one, or CLAUDE_CONFIG_DIR / ~/.claude) that names a path under $STATE/.
harness_wired() { # <harness>
  case $1 in
    opencode) hw_f=$(opencode_target); [ -f "$hw_f" ] && grep -q 'harness-hooks-loader' "$hw_f" 2>/dev/null ;;
    codex) hw_f=$(codex_target); [ -f "$hw_f" ] && grep -qF "$STATE/current/" "$hw_f" 2>/dev/null ;;
    antigravity) [ -f "$ANTIGRAVITY_KEPT" ] && [ -f "$ANTIGRAVITY_CONFIG" ] && grep -qF "$STATE/current/" "$ANTIGRAVITY_CONFIG" 2>/dev/null ;;
    claude)
      hw_rec=
      [ -f "$STATE/claude-config-dir" ] && hw_rec=$(cat "$STATE/claude-config-dir")
      for hw_d in "$CLAUDE_DIR" "$hw_rec" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; do
        [ -n "$hw_d" ] || continue
        # a link (a dotfile manager) is followed: the target's content decides; the marketplace path of ours must be in it
        if [ -f "$hw_d/settings.json" ] && { grep -qF "$STATE/rendered/claude-marketplace" "$hw_d/settings.json" 2>/dev/null || grep -qF "$STATE/current/claude-marketplace" "$hw_d/settings.json" 2>/dev/null; }; then return 0; fi
      done
      return 1 ;;
    *) return 1 ;;
  esac
}
harness_label() { case $1 in claude) printf 'Claude' ;; codex) printf 'Codex' ;; opencode) printf 'OpenCode' ;; esac; }
harness_marker() { case $1 in claude) printf 'claude-marketplace/harness-hooks/hooks/hooks.json' ;; codex) printf 'codex/hooks.json.tmpl' ;; opencode) printf 'opencode/harness-hooks.js' ;; esac; }
harness_dirs() { case $1 in claude) printf 'claude-marketplace claude-template' ;; codex) printf 'codex' ;; opencode) printf 'opencode' ;; esac; }

# Before the swap the new version directory holds the files of every wired harness: the selected ones are the new bundle's, each other one is carried from
# the version that runs now. A line says so. <new dir> <old dir> <old serial> -> 0, 1 (nothing written: a wired harness has files in neither directory,
# and this run does not select it; <all> as a 4th argument: whatever the run selects), 2 (a copy failed)
carry_wired() {
  cw_list=
  # Antigravity uses only the shared binary or shim. It has no template directory to carry.
  for cw_h in claude codex opencode; do
    # a rollback stages nothing, so no harness is "brought" by it: every harness needs its files in the target directory
    if [ "${4:-}" != all ] && wants "$cw_h"; then continue; fi
    cw_m=$(harness_marker "$cw_h")
    [ -f "$1/$cw_m" ] && continue
    cw_wired=0
    if harness_wired "$cw_h"; then cw_wired=1; fi
    if [ -f "$2/$cw_m" ]; then
      # Everything the running version has is carried, wired or not: a harness can be wired where detection does not look (managed settings, a path spelled
      # through a link). Detection decides only the stop below and the word in the line.
      cw_list="$cw_list $cw_h:$cw_wired"
    elif [ "$cw_wired" = 1 ]; then
      warn "$(harness_label "$cw_h") is installed and wired, but neither the new version nor the one that runs now has its files, and this run does not select it. Run once with --harness including $cw_h (for example --harness claude,codex,opencode)."
      return 1
    fi
  done
  for cw_e in $cw_list; do
    cw_h=${cw_e%:*}
    for cw_d in $(harness_dirs "$cw_h"); do
      [ -d "$2/$cw_d" ] || continue
      [ ! -e "$1/$cw_d" ] || continue
      cw_tmp=$1/$cw_d.carry.$$
      rm -rf "${cw_tmp:?}"
      if ! { cp -R "$2/$cw_d" "$cw_tmp" && mv "$cw_tmp" "$1/$cw_d"; }; then rm -rf "${cw_tmp:?}"; return 2; fi
      CARRIED="$CARRIED $1/$cw_d"
    done
    if [ "${cw_e#*:}" = 1 ]; then cw_word=wired; else cw_word="not detected as wired"; fi
    say "$(harness_label "$cw_h") ($cw_word) stays at serial $3; run with --harness $cw_h to update it"
  done
  return 0
}

# Finishes what an agent can load from a version directory BEFORE that directory becomes `current`: the pristine template is kept as claude-template/
# and the old registered path (claude-marketplace/ of that directory, reached as $STATE/current/claude-marketplace) serves the rendered hooks. After the
# swap the installer writes nothing more there, so a run that dies at any point leaves the old complete state or the new complete state (the rendered
# marketplace is rendered once more after the swap: it is only changed file by file, by renames, and each state of it holds prebuilt commands).
prepare_old_path() { # <version dir> <manifest.txt> -> 0 ready (or nothing to do); 1 not ready, nothing was written; 2 not ready, some of it was written
  # No claude-marketplace/ here means Claude is not wired (carry_wired puts the old directory in when it is): nothing to serve.
  [ -d "$1/claude-marketplace/harness-hooks" ] || return 0
  po_hbin=$HBIN; po_hjs=$HJS
  po_rc=0
  # Everything that can fail is tried first, into $TMP; the directory is written only after that.
  if ! use_helper_of "$1"; then
    po_rc=1
  else
    po_src=$1/claude-template
    [ -d "$po_src" ] || po_src=$1/claude-marketplace
    po_out=$TMP/prepared-marketplace
    po_none=0
    rm -rf "${po_out:?}"
    if grep -q '^choice claude ' "$2" 2>/dev/null; then
      if [ "${HOOK_TEST_SEAMS:-}" = 1 ] && [ "${HOOK_TEST_FAIL_PREPARE:-}" = 1 ]; then po_rc=1
      elif ! js claude-render "$po_src" "$po_out" "$STATE" "$M_VERSION" "$2" >/dev/null; then po_rc=1; fi
    else
      # A run that does not select Claude has no Claude choices in its manifest: what this machine serves is the render that an earlier run made (it names
      # `current/bin`, so it follows the new binary).
      po_out=$(rendered_dir)/claude-marketplace
      [ -d "$po_out/harness-hooks" ] || po_none=1
    fi
    if [ "$po_rc" = 0 ] && [ ! -d "$1/claude-template" ]; then
      po_new=$1/claude-template.new.$$
      rm -rf "${po_new:?}"
      if ! { cp -R "$1/claude-marketplace" "$po_new" && mv "$po_new" "$1/claude-template"; }; then
        rm -rf "${po_new:?}"
        po_rc=1
      fi
    fi
    kill_point template-kept
    if [ "$po_rc" = 0 ] && [ "$po_none" = 0 ] && ! js claude-serve-old "$po_out" "$1/claude-marketplace" >/dev/null; then po_rc=2; fi
  fi
  HBIN=$po_hbin; HJS=$po_hjs
  return "$po_rc"
}

# prepare_old_path or carry_wired failed: stop before the swap, and say exactly what this run had written and what it removed again.
# <rc> <version dir> <1 new dir made by this run | 0 existing dir updated in place | 2 rollback target> [carry]
# Only what this run created is removed (the new dir, or the dirs carry_wired copied in); a dir that existed before stays, with the files this run wrote into
# it listed.
prepare_failed() {
  pf_rc=$1
  pf_removed=
  pf_kept=
  if [ "$3" = 1 ]; then
    rm -rf "${2:?}"
    pf_removed=" the new version directory $2"
  else
    for pf_c in $CARRIED; do
      rm -rf "${pf_c:?}"
      pf_removed="$pf_removed $pf_c"
    done
    if [ "$3" = 0 ]; then pf_kept=$SYNC_WRITTEN; fi
  fi
  pf_partial=0
  if [ "$pf_rc" = 2 ] && [ "${4:-}" != carry ] && [ "$3" != 1 ]; then pf_partial=1; fi
  if [ "${4:-}" = carry ] && [ "$pf_rc" = 1 ]; then pf_why="a wired harness has no files to carry"; elif [ "${4:-}" = carry ]; then pf_why="cannot carry the files of a wired harness"
  elif [ "$pf_rc" = 1 ]; then pf_why="cannot get the Claude hooks of the version ready (no usable install helper, or the render failed)"
  else pf_why="cannot put the rendered Claude hooks at the old registered path of $2"; fi
  if [ -z "$pf_kept" ] && [ "$pf_partial" = 0 ]; then
    die "$pf_why. Nothing was changed${pf_removed:+ (what this run had written was removed again:$pf_removed)}; the installed version stays as it was."
  fi
  pf_msg="$pf_why."
  [ -z "$pf_removed" ] || pf_msg="$pf_msg Removed again (this run had created it):$pf_removed."
  [ -z "$pf_kept" ] || pf_msg="$pf_msg The directory $2 existed before; this run had written these files into it, and they stay:$pf_kept."
  [ "$pf_partial" = 0 ] || pf_msg="$pf_msg The hooks at the old registered path of $2 may be only partly updated (each file whole)."
  die "$pf_msg The installed version is still the one that runs."
}


render_claude() { # -> CLAUDE_CHANGED
  mkdir -p "$(rendered_dir)" && chmod 700 "$(rendered_dir)"
  rc_old=$(plugin_version_of "$(claude_marketplace)")
  rc_tmpl=$(claude_template) || die "cannot keep the Claude marketplace template"
  rc_new=$(js claude-render "$rc_tmpl" "$(claude_marketplace)" "$STATE" "$M_VERSION" "$(current_manifest)") || die "cannot render the Claude marketplace"
  # Claude Code loads the plugin from the location it recorded at its last start for one more start after settings.json changes (measured): the
  # path an earlier install registered, $STATE/current/claude-marketplace, serves the same rendered hooks. It is never removed or emptied.
  if [ -d "$STATE/current/claude-marketplace/harness-hooks" ]; then rc_serve=$(js claude-serve-old "$(claude_marketplace)" "$STATE/current/claude-marketplace") || warn "claude: cannot put the rendered hooks at $STATE/current/claude-marketplace"
    case $rc_serve in refused*) warn "claude: the old registered path is not serving the rendered hooks (${rc_serve}); a Claude session that still loads it keeps the bundle template" ;; esac
  fi
  CLAUDE_CHANGED=0
  [ "$rc_old" = "$rc_new" ] || CLAUDE_CHANGED=1
}

render_codex() { # -> $TMP/codex-hooks.json
  [ -f "$STATE/current/codex/hooks.json.tmpl" ] || return 1
  js codex-render "$STATE/current/codex/hooks.json.tmpl" "$TMP/codex-hooks.json" "$STATE" "$(current_manifest)"
}

# What the first release wrote to the Codex hooks file: its template with the state path filled in, no record kept. Written to
# $TMP/legacy-codex.json from the bundle that was installed before (or the current one); fails when there is none.
legacy_codex_render() {
  for lc_b in "$STATE/previous" "$STATE/current"; do
    if [ -f "$lc_b/codex/hooks.json.tmpl" ]; then sed "s|@STATE@|$STATE|g" "$lc_b/codex/hooks.json.tmpl" >"$TMP/legacy-codex.json" && return 0; fi
  done
  return 1
}

wire_codex() {
  render_codex || { warn "codex: cannot render hooks.json from the bundle's template"; return 0; }
  wc_target=$(codex_target)
  wc_kept=$(rendered_dir)/codex-hooks.json
  if [ -e "$wc_target" ] || [ -L "$wc_target" ]; then
    if [ ! -L "$wc_target" ] && cmp -s "$TMP/codex-hooks.json" "$wc_target"; then
      say "codex: unchanged $wc_target"
    elif [ ! -L "$wc_target" ] && { { [ -f "$wc_kept" ] && cmp -s "$wc_kept" "$wc_target"; } || { legacy_codex_render && cmp -s "$TMP/legacy-codex.json" "$wc_target"; }; }; then
      # The file is the one an earlier run (or the first release) wrote and nobody edited: it follows the new choice of transports.
      put_file "$TMP/codex-hooks.json" "$wc_target" 644
      say "codex: updated $wc_target"
    else
      say "codex: $wc_target exists with other content and is left alone. Merge this block into it by hand:"
      say "$(cat "$TMP/codex-hooks.json")"
      return 0
    fi
  else
    mkdir -p "$(dirname "$wc_target")"
    put_file "$TMP/codex-hooks.json" "$wc_target" 644
    say "codex: wrote $wc_target"
    say "codex: open Codex, run /hooks and approve the harness-hooks hooks once."
  fi
  mkdir -p "$(rendered_dir)" && chmod 700 "$(rendered_dir)"
  cmp -s "$TMP/codex-hooks.json" "$wc_kept" || put_file "$TMP/codex-hooks.json" "$wc_kept" 600
}

# Only the named entry belongs to this install. Keep the last successful render so that a transport
# change can replace it without claiming a user's edits or overwriting the rest of hooks.json.
antigravity_record_safe() {
  ar_dir=$(rendered_dir)
  [ ! -L "$ar_dir" ] && { [ ! -e "$ar_dir" ] || [ -d "$ar_dir" ]; } &&
    [ ! -L "$ANTIGRAVITY_KEPT" ] && { [ ! -e "$ANTIGRAVITY_KEPT" ] || [ -f "$ANTIGRAVITY_KEPT" ]; }
}

antigravity_install() {
  antigravity_record_safe || return 1
  ai_previous=-
  if [ -f "$ANTIGRAVITY_KEPT" ]; then ai_previous=$ANTIGRAVITY_KEPT; fi
  js antigravity-install "$ANTIGRAVITY_CONFIG" "$TMP/antigravity-hooks.json" "$STATE" "$ai_previous" "$@"
}

# Preview with the verified target version's helper before any swap. An older helper or manifest
# cannot silently leave Antigravity pointing at a transport that the target version does not have.
preview_antigravity() { # <version dir> <manifest>
  use_helper_of "$1" || return 1
  js antigravity-render "$TMP/antigravity-hooks.json" "$STATE" "$2" || return 1
  antigravity_install check
}

prepare_antigravity() {
  pa_result=$(preview_antigravity "$1" "$2") || die "antigravity: cannot prepare hooks with this bundle. Check the manifest, install helper and $ANTIGRAVITY_CONFIG. Nothing was changed."
  case $pa_result in
    wrote) if [ "$APPLY" != 1 ]; then say "antigravity: would write the harness-hooks entry in $ANTIGRAVITY_CONFIG"; fi ;;
    unchanged) if [ "$APPLY" != 1 ]; then say "antigravity: unchanged $ANTIGRAVITY_CONFIG"; fi ;;
    *) die "antigravity: $ANTIGRAVITY_CONFIG is unsafe, invalid or has a conflicting harness-hooks entry. Review it and try again. Nothing was changed." ;;
  esac
}

antigravity_backup() {
  case $1 in backup\ *) say "antigravity: kept a backup of $ANTIGRAVITY_CONFIG at $(printf '%s\n' "$1" | sed -n '1s/^backup //p')" ;; esac
}

wire_antigravity() {
  wa_out=$(antigravity_install) || die "antigravity: cannot update $ANTIGRAVITY_CONFIG"
  antigravity_backup "$wa_out"
  wa_status=$(printf '%s\n' "$wa_out" | tail -n 1)
  case $wa_status in
    wrote) say "antigravity: wrote the harness-hooks entry in $ANTIGRAVITY_CONFIG" ;;
    unchanged) say "antigravity: unchanged $ANTIGRAVITY_CONFIG" ;;
    *) die "antigravity: $ANTIGRAVITY_CONFIG changed since the check. Its contents were left alone." ;;
  esac
  # A matching entry that was already there on a first install stays user-owned.
  if [ "$wa_status" = wrote ]; then
    mkdir -p "$(rendered_dir)" && chmod 700 "$(rendered_dir)"
    put_file "$TMP/antigravity-hooks.json" "$ANTIGRAVITY_KEPT" 600
  fi
}

wire_opencode() {
  wo_src=$STATE/current/opencode/loader.js
  [ -f "$wo_src" ] || { warn "opencode: the bundle has no opencode/loader.js"; return 0; }
  wo_target=$(opencode_target)
  if [ -L "$wo_target" ]; then
    say "opencode: $wo_target is a symlink and is left alone."
    return 0
  fi
  if [ -f "$wo_target" ] && cmp -s "$wo_src" "$wo_target"; then
    say "opencode: unchanged $wo_target"
    return 0
  fi
  mkdir -p "$(dirname "$wo_target")"
  put_file "$wo_src" "$wo_target" 644
  say "opencode: wrote $wo_target (restart OpenCode so it loads the plugin)"
}

print_claude_block() {
  say "claude: add this to your Claude settings (dotfiles, ~/.claude/settings.json, or /etc/claude-code/managed-settings.d/harness-hooks.json):"
  say "$(js claude-block "$(claude_marketplace)")"
}

wire_claude() {
  if [ -z "$CLAUDE_DIR" ]; then
    print_claude_block
    return 0
  fi
  wcl_file=$CLAUDE_DIR/settings.json
  if [ -L "$wcl_file" ] || { [ -e "$wcl_file" ] && [ ! -f "$wcl_file" ]; }; then
    say "claude: $wcl_file is not a regular file and is left alone."
    print_claude_block
    return 0
  fi
  mkdir -p "$CLAUDE_DIR"
  wcl_out=$(js claude-merge "$wcl_file" "$(claude_marketplace)" "$STATE/current/claude-marketplace") || { warn "claude: cannot edit $wcl_file"; print_claude_block; return 0; }
  wcl_result=$(printf '%s\n' "$wcl_out" | tail -n 1)
  WCL_BACKED=fresh
  case $wcl_out in *backup\ *) WCL_BACKED=backed; say "claude: kept a backup of $wcl_file before changing it: $(printf '%s\n' "$wcl_out" | sed -n 's/^backup //p' | head -n 1)" ;; esac
  case $wcl_result in
    wrote) say "claude: wrote $wcl_file" ;;
    unchanged) say "claude: unchanged $wcl_file" ;;
    *) say "claude: $wcl_file already has other harness-hooks keys and is left alone."; print_claude_block ;;
  esac
  kill_point settings-merged
  drop_old_http "$CLAUDE_DIR" apply "$WCL_BACKED"
  kill_point old-http-dropped
}

# Entries of the checkout installer's old claude target (ADR 0008: exactly {type: http, url: <url>/hook or <url>/hook/<harness>, timeout: 10 or 60}) are
# removed from <dir>/settings.json, and only when that file enables the plugin whose hooks replace them. Each removed entry is said with what happens to its
# event; a backup of the file is made first (the helper prints its path). Any other hook stays. <dir> <apply|check>. --uninstall does not call this:
# the plugin is being removed there, so nothing would replace them.
drop_old_http() { # <dir> <apply|check> [backed]
  dh_file=$1/settings.json
  [ -f "$dh_file" ] && [ ! -L "$dh_file" ] || return 0
  dh_out=$(js claude-drop-http "$dh_file" "$2" "$(claude_marketplace)/harness-hooks/hooks/hooks.json" "${3:-fresh}" "$URL") || { warn "claude: cannot check $dh_file for old http hooks"; return 0; }
  dh_res=$(printf '%s\n' "$dh_out" | tail -n 1)
  while IFS= read -r dh_line; do
    case $dh_line in
      backup\ *) say "claude: kept a backup of $dh_file before changing it: ${dh_line#backup }" ;;
      left\ *) say "claude: left the old http hook (${dh_line#left }) in $dh_file" ;;
      removed\ *) if [ "$2" = apply ]; then say "claude: removed the old http hook (${dh_line#removed }) from $dh_file"; else say "claude: would remove the old http hook (${dh_line#removed }) from $dh_file"; fi ;;
    esac
  done <<EOF_DH
$dh_out
EOF_DH
  [ "$dh_res" != differs ] || say "claude: $dh_file is not valid JSON; its hooks were not checked for old http entries."
  # A rewrite of the file removes group and other write; a file that was not rewritten is only reported.
  if [ -n "$(find "$dh_file" -prune \( -perm -020 -o -perm -002 \) -print 2>/dev/null)" ]; then
    warn "claude: $dh_file can be written by group or others; an agent reads it as hook configuration. Run: chmod go-w $dh_file"
  fi
}

# The dry run of an install or a refresh: what --apply would remove of the old http entries, and what it leaves (nothing is written). Only where an
# install is already there (its rendered hooks say which events the prebuilt command covers).
dry_old_http() {
  dd_dir=$CLAUDE_DIR
  [ -n "$dd_dir" ] || { [ -f "$STATE/claude-config-dir" ] && dd_dir=$(cat "$STATE/claude-config-dir"); } || true
  [ -n "$dd_dir" ] || return 0
  use_installed_helper 2>/dev/null || return 0
  [ -f "$(claude_marketplace)/harness-hooks/hooks/hooks.json" ] || return 0
  drop_old_http "$dd_dir" check
}

# Fills URL, ISSUER and CLIENT_ID from client.env when this run was not given them (refresh and rollback).
load_client_env() {
  safe_env_file "$CLIENT_ENV" || return 0
  [ -n "$URL" ] || URL=$(env_file_get HOOK_URL "$CLIENT_ENV")
  [ -n "$ISSUER" ] || ISSUER=$(env_file_get HOOK_AUTH_ISSUER "$CLIENT_ENV")
  [ -n "$CLIENT_ID" ] || CLIENT_ID=$(env_file_get HOOK_AUTH_CLIENT_ID "$CLIENT_ENV")
  [ -n "$CLIENT_ID" ] || CLIENT_ID=$DEFAULT_CLIENT_ID
}

# The runtime the first release recorded stays while a shim hook can still run: a session holds the hooks it loaded (Claude's plugin copy,
# Codex's hooks.json) until it restarts, and those run `run-shim.sh`, which needs it. Empty when there is none to keep.
kept_runtime() {
  kr_v=
  if [ -f "$CLIENT_ENV" ] && safe_env_file "$CLIENT_ENV"; then kr_v=$(env_file_get HOOK_RUNTIME "$CLIENT_ENV"); fi
  case $kr_v in /*) ;; *) return 0 ;; esac
  [ -x "$kr_v" ] || return 0
  if [ -f "$STATE/current/shim/run-shim.sh" ] || [ -f "$STATE/previous/shim/run-shim.sh" ]; then printf '%s' "$kr_v"; fi
}

# HOOK_RUNTIME when the shim runs (a platform without a binary, or an event the matrix leaves on the shim) or an earlier shim hook can still run (kept_runtime); HOOK_BIN only with a binary.
write_client_env() {
  we_new=$TMP/client.env
  we_dropped=
  we_unsafe=0
  we_closed=0
  if [ "$FAIL_OPEN" = 1 ] || fail_closed; then we_closed=1; fi
  {
    printf '%s\n' '# written by harness-hooks install.sh. No token or secret belongs here.'
    # The old file is carried over only when it is safe, and FIRST: the last line wins in every reader, so our lines come after all of
    # them and a form of a managed key that is not thought of here cannot beat the value written below. A line is dropped when its
    # key (env_key) is one this script owns, whatever blanks surround it; the other lines are kept as written.
    if [ -f "$CLIENT_ENV" ] && safe_env_file "$CLIENT_ENV"; then
      while IFS= read -r we_line || [ -n "$we_line" ]; do
        we_t=$(trim_blanks "$we_line")
        we_key=
        case $we_t in '#'* | '') ;; *=*) we_key=$(env_key "$we_t") ;; esac
        case $we_t in '# written by harness-hooks'*) continue ;; esac
        case $we_key in
          HOOK_URL | HOOK_AUTH_ISSUER | HOOK_AUTH_CLIENT_ID | HOOK_HEADERS_HELPER | HOOK_SHIM_ENV_HEADERS | HOOK_RUNTIME | HOOK_BIN)
            [ "${we_line%%=*}" = "$we_key" ] || we_dropped="$we_dropped $we_key" ;;
          HOOK_SHIM_FAIL)
            if [ "$we_closed" = 1 ]; then
              case $we_line in HOOK_SHIM_FAIL=closed | HOOK_SHIM_FAIL=open) ;; *) we_dropped="$we_dropped $we_key" ;; esac
            else
              printf '%s\n' "$we_line"
            fi ;;
          *) printf '%s\n' "$we_line" ;;
        esac
      done <"$CLIENT_ENV"
    elif [ -f "$CLIENT_ENV" ]; then
      we_unsafe=1
    fi
    printf 'HOOK_URL=%s\n' "$URL"
    printf 'HOOK_AUTH_ISSUER=%s\n' "$ISSUER"
    printf 'HOOK_AUTH_CLIENT_ID=%s\n' "$CLIENT_ID"
    printf 'HOOK_SHIM_ENV_HEADERS=%s\n' "$DEFAULT_ENV_HEADERS"
    we_rt=
    if [ "$SHIM_NEEDED" = 1 ]; then we_rt=$RT; else we_rt=$(kept_runtime); fi
    if [ -n "$we_rt" ]; then printf 'HOOK_RUNTIME=%s\n' "$we_rt"; fi
    if [ "$M_PLATFORM" != none ]; then printf 'HOOK_BIN=%s\n' "$STATE/current/bin/harness-hooks"; fi
    if [ "$FAIL_OPEN" = 1 ]; then printf 'HOOK_SHIM_FAIL=open\n'; elif [ "$we_closed" = 1 ]; then printf 'HOOK_SHIM_FAIL=closed\n'; fi
  } >"$we_new"
  if [ "$we_unsafe" = 1 ]; then warn "client.env was not safe (a link, or open to others), so nothing from it was kept."; fi
  if [ -n "$we_dropped" ]; then warn "client.env: dropped lines that this script owns, written in another form:$we_dropped (their values are not shown)."; fi
  if [ -f "$CLIENT_ENV" ] && [ ! -L "$CLIENT_ENV" ] && cmp -s "$we_new" "$CLIENT_ENV"; then
    say "client.env: unchanged $CLIENT_ENV"
    # a file of ours that others can write is made private even when its content is right (a directory is not touched)
    if ! safe_env_file "$CLIENT_ENV" && [ -n "$(find "$CLIENT_ENV" -prune -user "$(id -u)" -print 2>/dev/null)" ]; then chmod 600 "$CLIENT_ENV" 2>/dev/null || true; fi
    safe_env_file "$CLIENT_ENV" || warn "client.env is in a directory or file that others can write, so the clients will ignore it: fix the permissions of $(dirname "$CLIENT_ENV")"
    return 0
  fi
  # a link at the target is replaced by the rename itself: the file is never absent
  [ -d "$(dirname "$CLIENT_ENV")" ] || { mkdir -p "$(dirname "$CLIENT_ENV")" && chmod 700 "$(dirname "$CLIENT_ENV")"; }
  put_file "$we_new" "$CLIENT_ENV" 600
  say "client.env: wrote $CLIENT_ENV"
  safe_env_file "$CLIENT_ENV" || warn "client.env is in a directory or file that others can write, so the clients will ignore it: fix the permissions of $(dirname "$CLIENT_ENV")"
}

record_file() { # <name> <content>   (writes $STATE/<name> only when it differs)
  if [ -f "$STATE/$1" ] && [ "$(cat "$STATE/$1")" = "$2" ]; then return 0; fi
  printf '%s\n' "$2" >"$TMP/record"
  put_file "$TMP/record" "$STATE/$1" 644
}

claude_update() {
  command -v claude >/dev/null 2>&1 || return 0
  wants claude || return 0
  cu_dir=$CLAUDE_DIR
  [ -n "$cu_dir" ] || { [ -f "$STATE/claude-config-dir" ] && cu_dir=$(cat "$STATE/claude-config-dir"); }
  if [ -n "$cu_dir" ]; then
    CLAUDE_CONFIG_DIR=$cu_dir claude plugin update "$PLUGIN_KEY" </dev/null >/dev/null 2>&1 || true
  else
    claude plugin update "$PLUGIN_KEY" </dev/null >/dev/null 2>&1 || true
  fi
}

# Everything that follows from the installed bundle: the rendered hook files and client.env.
render_all() {
  if wants claude; then render_claude; fi
  kill_point claude-rendered
  write_client_env
  kill_point client-env-written
}

# Whether this bundle's hooks need the runtime: a platform without a binary, or an event that stays on the shim.
shim_needed() { # <manifest.txt>
  [ "$M_PLATFORM" = none ] && return 0
  grep -q '^choice [a-z]* [A-Za-z]* shim ' "$1"
}

# ---------------------------------------------------------------- socket activation (contract C10)

systemd_dir() {
  if [ "${HOOK_TEST_SEAMS:-}" = 1 ] && [ -n "${HOOK_SYSTEMD_USER_DIR:-}" ]; then printf '%s' "$HOOK_SYSTEMD_USER_DIR"; else printf '%s' "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"; fi
}
launchd_dir() { printf '%s' "$HOME/Library/LaunchAgents"; }
launchd_plist() { printf '%s/%s.plist' "$(launchd_dir)" "$LAUNCHD_LABEL"; }
unit_files() { printf '%s-agent.socket %s-agent.service %s-warm.service' "$UNIT_PREFIX" "$UNIT_PREFIX" "$UNIT_PREFIX"; }
unit_sockets() { printf '%s-agent.socket' "$UNIT_PREFIX"; }
have_unit_files() {
  for hu_n in $(unit_files); do unit_present "$hu_n" && return 0; done
  [ -e "$(launchd_plist)" ]
}

# ACT: systemd | launchd | ondemand. A user manager that answers is the test, not the presence of the command.
detect_activation() {
  ACT=ondemand
  case $(uname -s 2>/dev/null) in
    Linux) if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then ACT=systemd; fi ;;
    Darwin) if command -v launchctl >/dev/null 2>&1 && launchctl print "gui/$(id -u)" >/dev/null 2>&1; then ACT=launchd; fi ;;
  esac
}

# One line when the agent cannot outlive the user's last session.
linger_note() { # <say|note>
  case $(loginctl show-user "$(id -un)" -p Linger 2>/dev/null) in
    Linger=no) "$1" "systemd: linger is off, so the agent runs only while you have a session (to keep it: loginctl enable-linger $(id -un))" ;;
  esac
}

# Renders the units for the installed binary into $TMP/units (systemd) or $TMP/agent.plist (launchd).
render_units() { # <systemd|launchd>
  ru_bin=$STATE/current/bin/harness-hooks
  if [ "$1" = systemd ]; then
    rm -rf "${TMP:?}/units"
    js units-render "$STATE" "$ru_bin" "$TMP/units" "$UNIT_PREFIX"
  else
    js launchd-render "$ru_bin" "$(agent_dir)/agent.sock" "$TMP/agent.plist" "$LAUNCHD_LABEL"
  fi
}

# Whether the units on disk differ from the render ($TMP/units or $TMP/agent.plist). UNITS_EXIST says whether any is there.
units_differ() { # <systemd|launchd>
  ud_diff=0
  UNITS_EXIST=0
  if [ "$1" = systemd ]; then
    for ud_n in $(unit_files); do
      if [ -f "$TMP/units/$ud_n" ]; then
        if [ -f "$(systemd_dir)/$ud_n" ]; then UNITS_EXIST=1; cmp -s "$TMP/units/$ud_n" "$(systemd_dir)/$ud_n" || ud_diff=1; else ud_diff=1; fi
      elif [ -e "$(systemd_dir)/$ud_n" ]; then
        UNITS_EXIST=1; ud_diff=1
      fi
    done
  elif [ -f "$(launchd_plist)" ]; then
    UNITS_EXIST=1
    cmp -s "$TMP/agent.plist" "$(launchd_plist)" || ud_diff=1
  else
    ud_diff=1
  fi
  [ "$ud_diff" = 1 ]
}

# Whether a unit name is known to the user manager here: its file, or a link to it from a *.wants directory (a link can outlive its file).
unit_present() { # <name>
  [ -e "$(systemd_dir)/$1" ] && return 0
  for up_l in "$(systemd_dir)"/*.wants/"$1"; do [ -L "$up_l" ] && return 0; done
  return 1
}

# Stops and removes the units this script wrote. Quiet when there are none.
remove_units() {
  have_unit_files || return 0
  detect_activation
  if [ "$ACT" = systemd ]; then
    # One call per unit file that exists: one unknown name must not stop the others from being disabled.
    for ru_d in $(unit_sockets) "$UNIT_PREFIX-warm.service"; do
      if unit_present "$ru_d"; then systemctl --user disable --now "$ru_d" >/dev/null 2>&1 || true; fi
    done
    systemctl --user stop "$UNIT_PREFIX-agent.service" >/dev/null 2>&1 || true
  elif [ "$ACT" = launchd ]; then
    launchctl bootout "gui/$(id -u)/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
  fi
  for ru_n in $(unit_files); do rm -f "$(systemd_dir)"/"${ru_n:?}"; done
  rm -f "$(launchd_dir)"/"${LAUNCHD_LABEL:?}".plist
  if [ "$ACT" = systemd ]; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    # A unit that ended failed stays listed after its file is gone until its state is reset.
    # shellcheck disable=SC2046
    systemctl --user reset-failed $(unit_files) >/dev/null 2>&1 || true
  fi
  say "units: removed"
}

# Applies a changed render: stop the on-demand agent, (stop the old sockets), write, reload, enable. A failure leaves no units behind.
apply_units() { # <systemd|launchd>
  stop_agent
  au_ok=1
  if [ "$1" = systemd ]; then
    if [ "$UNITS_EXIST" = 1 ]; then
      # shellcheck disable=SC2046
      systemctl --user stop $(unit_sockets) "$UNIT_PREFIX-agent.service" >/dev/null 2>&1 || true
    fi
    mkdir -p "$(systemd_dir)"
    for au_n in $(unit_files); do
      [ "$au_ok" = 1 ] || break
      put_file "$TMP/units/$au_n" "$(systemd_dir)/$au_n" 600 || au_ok=0
    done
    if [ "$au_ok" = 1 ]; then systemctl --user daemon-reload >/dev/null 2>&1 || au_ok=0; fi
    if [ "$au_ok" = 1 ]; then
      systemctl --user enable --now "$UNIT_PREFIX-agent.socket" >/dev/null 2>&1 || au_ok=0
    fi
    # The start-up unit (R2) only matters at the next user-manager start: a failure to enable it leaves the sockets as they are.
    if [ "$au_ok" = 1 ] && [ -f "$TMP/units/$UNIT_PREFIX-warm.service" ]; then
      systemctl --user enable "$UNIT_PREFIX-warm.service" >/dev/null 2>&1 || warn "could not enable $UNIT_PREFIX-warm.service; the agent is not woken at start-up"
    fi
  else
    mkdir -p "$(launchd_dir)" "$(agent_dir)" && chmod 700 "$(agent_dir)"
    if [ "$UNITS_EXIST" = 1 ]; then launchctl bootout "gui/$(id -u)/$LAUNCHD_LABEL" >/dev/null 2>&1 || true; fi
    put_file "$TMP/agent.plist" "$(launchd_plist)" 600 || au_ok=0
    if [ "$au_ok" = 1 ]; then launchctl bootstrap "gui/$(id -u)" "$(launchd_plist)" >/dev/null 2>&1 || au_ok=0; fi
  fi
  if [ "$au_ok" = 1 ]; then
    say "units: $1 sockets enabled (the OS starts the agent on the first hook)"
    if [ "$1" = systemd ]; then linger_note say; fi
    return 0
  fi
  warn "could not enable the $1 units; the agent starts on demand"
  remove_units
}

# After the files of a run are written: the units follow the installed binary. Nothing changed, nothing called.
manage_units() {
  mu_bin=$STATE/current/bin/harness-hooks
  if ! is_binary "$mu_bin"; then remove_units; return 0; fi
  # The server chooses the activation (manifest line `activation`); a missing line means none.
  if [ "$M_ACTIVATION" != systemd ]; then remove_units; return 0; fi
  have_helper || return 0
  mu_kind=
  case $(uname -s 2>/dev/null) in Linux) mu_kind=systemd ;; Darwin) [ "$LAUNCHD_ENABLED" = 1 ] && mu_kind=launchd ;; esac
  [ -n "$mu_kind" ] || return 0
  render_units "$mu_kind" || { warn "cannot render the $mu_kind units"; return 0; }
  units_differ "$mu_kind" || return 0
  detect_activation
  if [ "$ACT" != "$mu_kind" ]; then
    # No user manager (or one that does not answer): today's on-demand start stays, and nothing is written.
    say "activation: on demand (no reachable $mu_kind user manager)"
    return 0
  fi
  apply_units "$mu_kind"
}

# ---------------------------------------------------------------- negotiation and staging

# Asks the server for the manifest of this client and loads it (a server that only has manifest.json is handled too). Needs $TMP/headers.
negotiate() {
  build_query
  ng_code=$(fetch_code "manifest.txt?$QUERY" "$TMP/manifest.txt")
  case $ng_code in
    200)
      REACHED=1
            load_manifest "$TMP/manifest.txt" || die "the manifest is not valid. Nothing was written." ;;
    "$HTTP_NOT_FOUND" | 405)
      # A server without /install/manifest.txt: manifest.json, the shim for every hook, and the runtime for the JSON work.
      REACHED=1
      find_runtime || die "missing: node(22+)-or-bun (this server has no binary for the platform). Nothing was written."
      fetch manifest.json "$TMP/manifest.json" || die "cannot fetch $URL/install/manifest.json. Nothing was written."
      fetch install/helper.mjs "$TMP/helper.mjs" || die "the server has no install/helper.mjs. Nothing was written."
      HBIN=; HJS=$TMP/helper.mjs
      json_to_text "$TMP/manifest.json" "$TMP/manifest.txt" || die "the manifest is not valid. Nothing was written."
      load_manifest "$TMP/manifest.txt" || die "the manifest is not valid. Nothing was written."
      has_manifest_file install/helper.mjs || die "the manifest does not list install/helper.mjs" ;;
    *) die "cannot fetch $URL/install/manifest.txt (HTTP $ng_code). Nothing was written." ;;
  esac
  if [ "$M_PLATFORM" != none ] && [ "$M_PLATFORM" != "$P_OS-$P_ARCH" ]; then
    die "the manifest is for $M_PLATFORM but this machine is $P_OS-$P_ARCH. Nothing was written."
  fi
  need=install.sh
  if [ "$M_PLATFORM" != none ]; then need="$need bin/$M_PLATFORM/harness-hooks.gz"; else need="$need install/helper.mjs"; fi
  if shim_needed "$TMP/manifest.txt"; then need="$need shim/run-shim.sh shim/hook-shim.mjs"; fi
  if wants claude; then need="$need claude-marketplace/.claude-plugin/marketplace.json claude-marketplace/harness-hooks/.claude-plugin/plugin.json claude-marketplace/harness-hooks/hooks/hooks.json"; fi
  if wants codex; then need="$need codex/hooks.json.tmpl"; fi
  if wants opencode; then need="$need opencode/loader.js opencode/harness-hooks.js"; fi
  if wants antigravity; then
    if ! has_choice antigravity shim && ! has_choice antigravity aot; then
      die "antigravity: this server did not negotiate Antigravity hooks. Nothing was written."
    fi
    if [ "$M_PLATFORM" = none ]; then
      if has_choice antigravity aot; then die "antigravity: the manifest selects a binary without a platform. Nothing was written."; fi
      need="$need bin/harness-hooks agent/harness-hooks.mjs"
    fi
  elif [ "$M_PLATFORM" = none ] && harness_wired antigravity && grep -qF "$STATE/current/bin/harness-hooks hook antigravity " "$ANTIGRAVITY_CONFIG"; then
    die "antigravity: the new bundle lacks the binary its hooks use. Include antigravity in --harness to move them to the shim. Nothing was written."
  fi
  for nd in $need; do
    has_manifest_file "$nd" || die "the manifest does not list $nd"
  done
  if shim_needed "$TMP/manifest.txt"; then
    SHIM_NEEDED=1
    find_runtime || die "missing: node(22+)-or-bun (the shim runs on one). Nothing was written."
  else
    SHIM_NEEDED=0
  fi
}

# Downloads every listed file into $TMP/stage, checks sha256 and size, unpacks the .gz files and checks the unpacked bytes. Returns 2 when the
# unpacked binary does not run on this machine.
stage_files() {
  mkdir "$TMP/stage"
  while read -r d_sha d_size d_path; do
    mkdir -p "$TMP/stage/$(dirname "$d_path")"
    fetch "$d_path" "$TMP/stage/$d_path" || { REACHED=0; die "cannot fetch $d_path. Nothing was written."; }
    [ "$(sha256_of "$TMP/stage/$d_path")" = "$d_sha" ] || die "$d_path does not match the manifest sha256. Nothing was written."
    [ "$(wc -c <"$TMP/stage/$d_path" | tr -d ' ')" = "$d_size" ] || die "$d_path does not match the manifest size. Nothing was written."
    case $d_path in
      *.gz)
        command -v gzip >/dev/null 2>&1 || die "missing: gzip. Nothing was written."
        st_unpacked=$(grep " $d_path\$" "$TMP/unpacked.txt")
        # shellcheck disable=SC2086
        set -- $st_unpacked
        st_dest=$TMP/stage/$(installed_path "$d_path")
        gzip -dc "$TMP/stage/$d_path" | head -c "$(($2 + 1))" >"$st_dest" || true
        [ "$(wc -c <"$st_dest" | tr -d ' ')" = "$2" ] || die "$d_path does not match the manifest unpacked size. Nothing was written."
        [ "$(sha256_of "$st_dest")" = "$1" ] || die "$d_path does not match the manifest unpacked sha256. Nothing was written."
        rm -f "${TMP:?}/stage/$d_path"
        rmdir "$(dirname "$TMP/stage/$d_path")" 2>/dev/null || true
        chmod 755 "$st_dest" ;;
    esac
  done <"$TMP/files.txt"
  cp "$TMP/manifest.txt" "$TMP/stage/manifest.txt"
  chmod -R u=rwX,go=rX "$TMP/stage"
  if [ -f "$TMP/stage/bin/harness-hooks" ] && [ "$M_PLATFORM" = none ]; then chmod 755 "$TMP/stage/bin/harness-hooks"; fi
  if [ "$M_PLATFORM" != none ]; then
    "$TMP/stage/bin/harness-hooks" version >/dev/null 2>&1 || return 2
  fi
  return 0
}

# ---------------------------------------------------------------- install, refresh

SYNC_BIN=0
STAGED=1

# Makes <to> hold what <from> holds: each file by a temp file and a rename (a running binary is replaced, never half-written), then the
# files that are gone from <from> removed. Sets SYNC_BIN=1 when bin/harness-hooks changed.
sync_tree() { # <from> <to>
  (cd "$1" && find . -type f | sed 's|^\./||' | sort) >"$TMP/sync.new"
  (cd "$2" && find . -type f | sed 's|^\./||' | sort) >"$TMP/sync.old"
  sy_tpl=0
  if [ -d "$2/claude-template" ]; then sy_tpl=1; fi
  while IFS= read -r sy_p; do
    if [ -x "$1/$sy_p" ]; then sy_mode=755; else sy_mode=644; fi
    # Once the template is kept in claude-template/ (claude_template), claude-marketplace/ is the old registered path: it holds the rendered hooks.json and
    # plugin.json. The new template goes into claude-template/, and those two files are left for the render that follows (never written back to the template).
    if [ "$sy_tpl" = 1 ]; then
      case $sy_p in
        claude-marketplace/*)
          sy_m=$2/claude-template/${sy_p#claude-marketplace/}
          mkdir -p "$(dirname "$sy_m")"
          if ! { [ -f "$sy_m" ] && cmp -s "$1/$sy_p" "$sy_m"; }; then put_file "$1/$sy_p" "$sy_m" "$sy_mode" || return 1; SYNC_WRITTEN="$SYNC_WRITTEN claude-template/${sy_p#claude-marketplace/}"; fi
          case $sy_p in claude-marketplace/harness-hooks/hooks/hooks.json | claude-marketplace/harness-hooks/.claude-plugin/plugin.json) continue ;; esac ;;
      esac
    fi
    mkdir -p "$2/$(dirname "$sy_p")"
    if [ -f "$2/$sy_p" ] && [ ! -L "$2/$sy_p" ] && cmp -s "$1/$sy_p" "$2/$sy_p"; then continue; fi
    put_file "$1/$sy_p" "$2/$sy_p" "$sy_mode" || return 1
    SYNC_WRITTEN="$SYNC_WRITTEN $sy_p"
    if [ "$sy_p" = bin/harness-hooks ]; then SYNC_BIN=1; fi
  done <"$TMP/sync.new"
  while IFS= read -r sy_p; do
    case $sy_p in claude-template/*) continue ;; esac
    # the files of a wired harness that this run does not select stay (carry_wired)
    case $sy_p in codex/*) ! harness_wired codex || continue ;; opencode/*) ! harness_wired opencode || continue ;; esac
    if ! grep -qxF -- "$sy_p" "$TMP/sync.new"; then
      # The old registered path (claude-marketplace/) is never emptied by a sync: a file the new manifest no longer lists (Claude not selected) goes from the
      # template copy only.
      case $sy_p in
        claude-marketplace/*) rm -f "${2:?}/claude-template/${sy_p#claude-marketplace/}" ;;
        *) rm -f "${2:?}/$sy_p" ;;
      esac
    fi
  done <"$TMP/sync.old"
  find "$2" -depth -type d -empty -exec rmdir {} + 2>/dev/null || true
}

# Verify the negotiated bundle and obtain the helper used to preview any Antigravity changes.
stage_bundle() {
  # Everything is verified in a private temporary directory first; state is written only after it all checks out.
  st_rc=0
  CUR=$(installed_serial) || CUR=
  if [ -n "$CUR" ] && [ "$CUR" = "$M_SERIAL" ] && tree_matches "$STATE/versions/$CUR" "$TMP/tree.txt" "$TMP/manifest.txt"; then
    # The installed bundle is this manifest, file for file: nothing is downloaded (the daily refresh costs one manifest request).
    mkdir "$TMP/stage"
    STAGED=0
  else
    STAGED=1
    stage_files || st_rc=$?
  fi
  if [ "$st_rc" = 2 ]; then
    warn "the binary for $M_PLATFORM does not run on this machine; using the shim"
    rm -rf "${TMP:?}/stage"
    P_OS=unknown; P_ARCH=unknown
    negotiate
    STAGED=1
    stage_files || die "cannot stage the bundle. Nothing was written."
  fi
  if wants antigravity; then
    if [ "$STAGED" = 1 ]; then ag_dir=$TMP/stage; else ag_dir=$STATE/versions/$CUR; fi
    prepare_antigravity "$ag_dir" "$TMP/manifest.txt"
  fi
}

# Swap, render, wire and set up the units for the manifest that was negotiated.
install_pass() {
  CUR=$(installed_serial) || CUR=
  SWAPPED=0
  # Everything that writes is done under the lock, an unchanged version too: an --uninstall takes the same lock, so a refresh that
  # began before it never writes after it.
  refresh_pause before-lock
  il_rc=0
  lock_acquire "$( [ "$REFRESH" = 1 ] && echo 0 || echo "$LOCK_WAIT_STEPS" )" || il_rc=$?
  if [ "$il_rc" != 0 ]; then
    if [ "$REFRESH" = 1 ] && [ "$il_rc" = 2 ]; then say "refresh: nothing is installed; skipped"; exit 0; fi
    if [ "$REFRESH" = 1 ]; then say "refresh: another install or refresh holds the lock; skipped"; exit 0; fi
    die "another install holds $STATE/lock. Nothing was written."
  fi
  CUR=$(installed_serial) || CUR=
  # The install may be gone by now (an --uninstall ran between the first check and the lock): a refresh writes nothing then.
  if [ "$REFRESH" = 1 ] && [ -z "$CUR" ]; then say "refresh: nothing is installed; skipped"; exit 0; fi
  refresh_pause holding-lock
  if [ "$CUR" = "$M_SERIAL" ] && tree_matches "$STATE/versions/$M_SERIAL" "$TMP/tree.txt" "$TMP/manifest.txt"; then
    say "version $M_SERIAL: unchanged"
  else
    if [ -n "$CUR" ] && [ "$M_SERIAL" -lt "$CUR" ] && [ "$ALLOW_DOWNGRADE" != 1 ]; then
      die "the installed serial moved to $CUR while this run was verifying. Nothing was written."
    fi

    mkdir -p "$STATE/versions"
    rm -rf "${STATE:?}"/versions/.stage-*
    target=$STATE/versions/$M_SERIAL
    SWAPPED=0
    NEW_TARGET=0
    if [ -d "$target" ] && tree_matches "$target" "$TMP/tree.txt" "$TMP/manifest.txt"; then
      say "version $M_SERIAL: unchanged"
    else
      [ "$STAGED" = 1 ] || die "the installed bundle changed while this run was checking it. Nothing was written."
      if [ -d "$target" ]; then
        # The same serial with another manifest (a harness was upgraded): replaced file by file, each by a rename, so `current/bin`
        # never goes missing while a hook runs. A new binary makes the running agent stale, so it is stopped like after a swap.
        SYNC_BIN=0
        sync_tree "$TMP/stage" "$target" || die "cannot update $target"
        if [ "$SYNC_BIN" = 1 ]; then SWAPPED=1; fi
      else
        # Give the staged directory its final basename and move it to the parent.
        # A competing publish then collides at the exact path, even on systems without mv -T.
        STAGE_DIR=$(mktemp -d "$STATE/versions/.stage-XXXXXXXX")
        cp -R "$TMP/stage" "$STAGE_DIR/$M_SERIAL"
        if mv "$STAGE_DIR/$M_SERIAL" "$STATE/versions/" 2>/dev/null; then
          NEW_TARGET=1
        elif [ -d "$target" ] && [ ! -L "$target" ] && [ ! -L "$target/manifest.txt" ] &&
          tree_matches "$target" "$TMP/tree.txt" "$TMP/manifest.txt"; then
          rm -rf "${STAGE_DIR:?}/$M_SERIAL"
        else
          die "cannot publish a verified version at $target"
        fi
        rmdir "$STAGE_DIR"
        STAGE_DIR=
      fi
      say "version $M_SERIAL: ready at $target"
    fi
    kill_point version-written
    if [ -n "$CUR" ] && [ "$CUR" != "$M_SERIAL" ]; then
      carry_wired "$target" "$STATE/versions/$CUR" "$CUR" || prepare_failed $? "$target" "$NEW_TARGET" carry
    fi
    prepare_old_path "$target" "$target/manifest.txt" || prepare_failed $? "$target" "$NEW_TARGET"
    kill_point old-path-prepared
    if [ "$CUR" != "$M_SERIAL" ]; then
      if [ -n "$CUR" ]; then link_swap previous "versions/$CUR"; fi
      link_swap current "versions/$M_SERIAL"
      SWAPPED=1
      say "current: now serial $M_SERIAL${CUR:+ (previous: $CUR)}"
    fi
    kill_point swapped
    # Open sessions hold the first release's hook commands, whose shim starts the agent with `sh`, which cannot run the binary. Without a
    # user manager nothing else starts it, so those sessions need a restart. A notice only.
    if [ "$FROM_FIRST_RELEASE" = 1 ] && [ "$SWAPPED" = 1 ] && [ "$MANAGER" != systemd ]; then
      warn "restart open Claude and Codex sessions: sessions opened before this upgrade cannot restart the login agent on a host without a systemd user manager"
    fi
    # keep the current and the previous version only
    keep_a=$(readlink "$STATE/current" 2>/dev/null || true)
    keep_b=$(readlink "$STATE/previous" 2>/dev/null || true)
    for v in "$STATE"/versions/*; do
      [ -d "$v" ] || continue
      case "versions/$(basename "$v")" in "$keep_a" | "$keep_b") ;; *) rm -rf "${v:?}" ;; esac
    done

  fi
  # From here the installed bundle is the one that runs (its helper, its template, its manifest).
  use_installed_helper || die "the installed bundle has no install helper"
  CLAUDE_CHANGED=0
  # The units first, then the hook files.
  if [ "$SWAPPED" = 1 ]; then stop_agent; fi
  kill_point agent-stopped
  manage_units
  kill_point units-managed
  render_all
  record_file harnesses "$SEL"
  record_file negotiated "${QUERY%&shim=keep}"
  if [ -n "$CLAUDE_DIR" ] && [ "$REFRESH" != 1 ]; then record_file claude-config-dir "$CLAUDE_DIR"; fi
  rm -f "${STATE:?}"/no-runtime
  kill_point recorded

  if wants codex; then wire_codex; fi
  kill_point codex-wired
  if wants opencode; then wire_opencode; fi
  kill_point opencode-wired
  if wants antigravity; then wire_antigravity; fi
  if wants claude && [ "$REFRESH" != 1 ]; then wire_claude; fi
  if wants claude && [ "$REFRESH" = 1 ]; then refresh_claude_wiring; fi
  lock_release
}

# A refresh does not wire Claude, except for an install of the first release: its settings point at $STATE/current/claude-marketplace (shim
# hooks). They move to the rendered marketplace with Codex, so the two harnesses are never on different versions.
refresh_claude_wiring() {
  rc_dir=$CLAUDE_DIR
  [ -n "$rc_dir" ] || { [ -f "$STATE/claude-config-dir" ] && rc_dir=$(cat "$STATE/claude-config-dir"); } || true
  if [ -n "$rc_dir" ] && [ -f "$rc_dir/settings.json" ] && [ ! -L "$rc_dir/settings.json" ] && grep -qF "$STATE/current/claude-marketplace" "$rc_dir/settings.json" 2>/dev/null; then
    CLAUDE_DIR=$rc_dir
    wire_claude
    CLAUDE_CHANGED=1
    rm -f "${STATE:?}/claude-notice"
    return 0
  fi
  if [ -n "$rc_dir" ]; then drop_old_http "$rc_dir" apply; fi
  # Claude may be wired by hand (a printed block, managed settings, dotfiles): it keeps the first release's marketplace, which still works
  # (shim hooks), while Codex moves. Say so, with the command that moves it.
  if [ "$FROM_FIRST_RELEASE" = 1 ] && [ "$M_PLATFORM" != none ] && ! { [ -n "$rc_dir" ] && grep -qF "$(claude_marketplace)" "$rc_dir/settings.json" 2>/dev/null; }; then
    rc_msg="Claude Code still uses the first release's marketplace path ($STATE/current/claude-marketplace) from a setting this script did not write. It keeps working. To move it to the new hooks, run: $STATE/current/install.sh --apply --claude-config-dir <your Claude config directory> (or print the block with install.sh and put it into your settings)."
    warn "$rc_msg"
    printf '%s\n' "$rc_msg" >"$TMP/claude-notice"
    put_file "$TMP/claude-notice" "$STATE/claude-notice" 644
  fi
}

do_install() {
  # The first release never wrote `negotiated`: an install that has `current` and not that file is the first release's.
  FROM_FIRST_RELEASE=0
  if [ -e "$STATE/current" ] && [ ! -f "$STATE/negotiated" ]; then FROM_FIRST_RELEASE=1; fi
  if [ "$REFRESH" = 1 ]; then
    if ! installed_serial >/dev/null; then say "refresh: nothing is installed; skipped"; exit 0; fi
    safe_env_file "$CLIENT_ENV" || [ -n "${HOOK_URL:-}" ] || { say "refresh: no safe client.env; skipped"; exit 0; }
    if safe_env_file "$CLIENT_ENV"; then
      [ -n "${HOOK_URL:-}" ] || URL=$(env_file_get HOOK_URL "$CLIENT_ENV")
    fi
    [ -n "$URL" ] || URL=${HOOK_URL:-}
    [ -n "$URL" ] || { say "refresh: HOOK_URL is not set; skipped"; exit 0; }
    ISSUER=$(env_file_get HOOK_AUTH_ISSUER "$CLIENT_ENV")
    CLIENT_ID=$(env_file_get HOOK_AUTH_CLIENT_ID "$CLIENT_ENV")
    [ -n "$CLIENT_ID" ] || CLIENT_ID=$DEFAULT_CLIENT_ID
  else
    [ -n "$URL" ] || die "--url is required"
    [ -n "$ISSUER" ] || die "--issuer is required (the OIDC issuer URL, for example https://<authentik>/application/o/mcp-gateway/)"
    [ -n "$CLIENT_ID" ] || CLIENT_ID=$DEFAULT_CLIENT_ID
    case $ISSUER$CLIENT_ID in *[!A-Za-z0-9._~:/%+-]*) die "--issuer and --client-id have characters this script does not accept" ;; esac
    case $ISSUER in
      https://*) ;;
      *) is_loopback_url "$ISSUER" || die "--issuer must be https (http is only for 127.0.0.1 and localhost)" ;;
    esac
    case $ISSUER in */) ;; *) ISSUER=$ISSUER/ ;; esac
  fi
  URL=${URL%/}
  case $URL in
    *[!A-Za-z0-9._~:/%+-]*) die "the URL has characters this script does not accept" ;;
    https://*) ;;
    *) is_loopback_url "$URL" || die "the URL must be https (http is only for 127.0.0.1 and localhost)" ;;
  esac

  missing=
  command -v curl >/dev/null 2>&1 || missing="$missing curl"
  have_sha256 || missing="$missing sha256sum"
  [ -z "$missing" ] || die "missing:$missing. Nothing was written."

  private_tmp
  select_harnesses
  [ -n "$SEL" ] || die "no harness found on PATH and none given with --harness"
  if wants antigravity && ! command -v agy >/dev/null 2>&1; then
    die "antigravity: install agy on this machine and put it on PATH first. Nothing was written."
  fi
  detect_platform

  get_token
  negotiate
  CUR=$(installed_serial) || CUR=
  if [ -n "$CUR" ] && [ "$M_SERIAL" -lt "$CUR" ] && [ "$ALLOW_DOWNGRADE" != 1 ]; then
    die "the manifest serial $M_SERIAL is lower than the installed serial $CUR (use --allow-downgrade). Nothing was written."
  fi

  if [ "$APPLY" = 1 ] || wants antigravity; then stage_bundle; fi
  if [ "$APPLY" != 1 ]; then
    say "checked: harness-hooks $M_VERSION serial $M_SERIAL ($M_PLATFORM)"
    say "would install $(wc -l <"$TMP/files.txt" | tr -d ' ') files into $STATE/versions/$M_SERIAL and point $STATE/current at it"
    say "would write $CLIENT_ENV (HOOK_URL, HOOK_AUTH_ISSUER${RT:+, HOOK_RUNTIME=$RT}), link ~/.local/bin/harness-hooks and wire: $SEL"
    if wants claude; then dry_old_http; fi
    say "re-run with --apply to do it"
    return 0
  fi

  install_pass
  if [ "$REFRESH" != 1 ]; then
    link_cli
    import_login
  fi

  if [ "$REFRESH" = 1 ]; then
    if [ "$SWAPPED" = 1 ] || [ "$CLAUDE_CHANGED" = 1 ]; then claude_update; fi
  elif { [ "$SWAPPED" = 1 ] || [ "$CLAUDE_CHANGED" = 1 ]; } && [ -n "$CUR" ] && wants claude; then
    say "claude: run 'claude plugin update $PLUGIN_KEY' (or start Claude Code) to pick up serial $M_SERIAL."
  fi
  say "done: harness-hooks $M_VERSION serial $M_SERIAL. Check with: sh $STATE/current/install.sh --check"
  [ "$IMPORT_FAILED" = 0 ] || exit 1
}

# ---------------------------------------------------------------- rollback

# Loads the manifest of an installed version directory (manifest.txt, or the manifest.json of an older bundle).
load_installed_manifest() { # <dir>
  if [ -f "$1/manifest.txt" ]; then
    load_manifest "$1/manifest.txt"
  elif [ -f "$1/manifest.json" ]; then
    json_to_text "$1/manifest.json" "$TMP/installed-manifest.txt" && load_manifest "$TMP/installed-manifest.txt"
  else
    return 1
  fi
}

# A live session may still run its cached shim command after the swap, even when the
# target uses only the binary. Carry just the two verified files, as shim=keep does on refresh.
prepare_rollback_shim() { # <target dir> <running dir>
  if has_manifest_file shim/run-shim.sh && has_manifest_file shim/hook-shim.mjs; then return 0; fi
  if [ ! -e "$2/shim" ] && ! grep -q ' shim/run-shim\.sh$' "$2/manifest.txt" 2>/dev/null; then return 0; fi
  [ ! -L "$2/shim" ] && [ ! -L "$1/shim" ] && [ -n "$(kept_runtime)" ] || return 1
  # Preserve the target manifest and its parsed choices for the rest of the rollback.
  mkdir "$TMP/running" || return 1
  (TMP=$TMP/running load_installed_manifest "$2") || return 1
  grep -E ' shim/(run-shim\.sh|hook-shim\.mjs)$' "$TMP/running/tree.txt" >"$TMP/shim-tree.txt" || return 1
  [ "$(wc -l <"$TMP/shim-tree.txt" | tr -d ' ')" = 2 ] && tree_matches "$2" "$TMP/shim-tree.txt" || return 1
  if [ -e "$1/shim" ]; then tree_matches "$1" "$TMP/shim-tree.txt"; return; fi
  [ "$APPLY" = 1 ] || return 0
  STAGE_DIR=$(mktemp -d "$1/.rollback-shim.XXXXXX") || return 1
  mkdir "$STAGE_DIR/shim" &&
    cp "$2/shim/run-shim.sh" "$2/shim/hook-shim.mjs" "$STAGE_DIR/shim/" &&
    tree_matches "$STAGE_DIR" "$TMP/shim-tree.txt" &&
    mv "$STAGE_DIR/shim" "$1/shim" || return 1
  CARRIED="$CARRIED $1/shim"
  rmdir "$STAGE_DIR" || return 1
  STAGE_DIR=
}

do_rollback() {
  missing=
  have_sha256 || missing="$missing sha256sum"
  [ -z "$missing" ] || die "missing:$missing. Nothing was changed."
  private_tmp
  prev=$(readlink "$STATE/previous" 2>/dev/null) || die "there is no previous version to roll back to"
  [ -d "$STATE/$prev" ] || die "the previous version $prev is missing"
  use_installed_helper || die "the installed bundle has no usable install helper (a binary, or node 22+ or bun). Nothing was changed."
  load_installed_manifest "$STATE/$prev" || die "the previous manifest is not valid"
  tree_matches "$STATE/$prev" "$TMP/tree.txt" || die "the previous version does not match its manifest. Nothing was changed."
  CUR=$(installed_serial) || die "nothing is installed"
  # A bundle whose hooks run on the shim needs node or bun; a binary-only host that has neither cannot go back to one.
  rb_man=$STATE/$prev/manifest.txt
  [ -f "$rb_man" ] || rb_man=$TMP/installed-manifest.txt
  if shim_needed "$rb_man" && [ -z "$RT" ] && ! find_runtime; then
    die "the previous version runs its hooks on the shim, which needs node 22+ or bun, and neither is on PATH. Nothing was changed."
  fi
  select_harnesses
  if wants antigravity || harness_wired antigravity; then
    if ! grep -q '^choice antigravity ' "$rb_man"; then die "antigravity: the previous version has no Antigravity choices. Nothing was changed."; fi
    prepare_antigravity "$STATE/$prev" "$rb_man"
  fi
  if [ "$APPLY" = 1 ]; then lock_acquire "$LOCK_WAIT_STEPS" || die "another install holds $STATE/lock"; fi
  prepare_rollback_shim "$STATE/$prev" "$STATE/versions/$CUR" || die "cannot verify and preserve the current shim and its runtime for open sessions. The installed version is unchanged."
  if [ "$APPLY" != 1 ]; then
    say "would roll back: current serial $CUR -> $prev (serial $M_SERIAL). Re-run with --apply."
    return 0
  fi
  # The directory that becomes current is finished first (its old registered path serves the rendered hooks), as in an install.
  carry_wired "$STATE/$prev" "$STATE/versions/$CUR" "$CUR" all || prepare_failed $? "$STATE/$prev" 2 carry
  prepare_old_path "$STATE/$prev" "$rb_man" || prepare_failed $? "$STATE/$prev" 2
  kill_point old-path-prepared
  link_swap previous "versions/$CUR"
  link_swap current "$prev"
  kill_point swapped
  if [ -f "$TMP/antigravity-hooks.json" ]; then wire_antigravity; fi
  lock_release
  say "rolled back: current is now serial $M_SERIAL; previous is serial $CUR."
  say "the next refresh installs the newer version again unless the server serves this one."
  select_harnesses
  # The hook files follow the bundle that is current now (the helper of the bundle that was current before still runs them).
  load_client_env
  if shim_needed "$(current_manifest)"; then SHIM_NEEDED=1; else SHIM_NEEDED=0; fi
  if [ "$SHIM_NEEDED" = 1 ] && [ -z "$RT" ]; then find_runtime || true; fi
  stop_agent
  kill_point agent-stopped
  manage_units
  kill_point units-managed
  render_all
  if wants codex; then wire_codex; fi
  if wants claude; then say "claude: run 'claude plugin update $PLUGIN_KEY' to pick up the rolled back plugin."; fi
}

# ---------------------------------------------------------------- check

CHECK_FAILS=0
ok() { printf 'ok: %s\n' "$*"; }
bad() { printf 'FAIL: %s\n' "$*"; CHECK_FAILS=$((CHECK_FAILS + 1)); }
note() { printf 'note: %s\n' "$*"; }

# The units (binary path only): the files match a fresh render and the sockets are active.
check_units() {
  is_binary "$STATE/current/bin/harness-hooks" || return 0
  cu_kind=
  [ "$M_ACTIVATION" = systemd ] || { note "activation: on demand (the server asks for none)"; return 0; }
  case $(uname -s 2>/dev/null) in Linux) cu_kind=systemd ;; Darwin) [ "$LAUNCHD_ENABLED" = 1 ] && cu_kind=launchd ;; esac
  [ -z "$cu_kind" ] || detect_activation
  if [ -z "$cu_kind" ]; then
    note "activation: on demand; the first hook starts the agent"
    return 0
  fi
  if [ "$ACT" != "$cu_kind" ]; then
    note "activation: on demand (no reachable user manager); the first hook starts the agent"
    if have_unit_files; then bad "units are installed but no user manager answers: ${cu_kind:-none}"; fi
    return 0
  fi
  render_units "$cu_kind" || { bad "cannot render the $cu_kind units"; return 0; }
  if units_differ "$cu_kind"; then
    bad "$cu_kind units are missing or differ from this install (run: sh $STATE/current/install.sh --refresh --apply)"
    return 0
  fi
  ok "activation: $cu_kind units match this install"
  if [ "$cu_kind" = systemd ]; then
    for cu_s in $(unit_sockets); do
      [ -f "$TMP/units/$cu_s" ] || continue
      if [ "$(systemctl --user is-active "$cu_s" 2>/dev/null)" = active ]; then ok "socket $cu_s is active"; else bad "socket $cu_s is not active (run: systemctl --user enable --now $cu_s)"; fi
    done
    linger_note note
  elif launchctl print "gui/$(id -u)/$LAUNCHD_LABEL" >/dev/null 2>&1; then
    ok "launchd agent $LAUNCHD_LABEL is loaded"
  else
    bad "launchd agent $LAUNCHD_LABEL is not loaded (run: launchctl bootstrap gui/$(id -u) $(launchd_plist))"
  fi
}

do_check() {
  missing=
  have_sha256 || missing="$missing sha256sum"
  [ -z "$missing" ] || { printf 'FAIL: missing:%s\n' "$missing"; exit 1; }
  private_tmp
  select_harnesses
  CUR=$(installed_serial) || CUR=
  if [ -f "$STATE/claude-notice" ]; then printf 'NOTE: %s\n' "$(cat "$STATE/claude-notice")"; fi
  if [ -f "$STATE/no-runtime" ]; then bad "a hook found no usable runtime ($STATE/no-runtime); install node 22+ or bun, then re-run install.sh"; fi
  if [ -z "$CUR" ]; then
    bad "harness-hooks is not installed ($STATE/current)"
    exit 1
  fi
  if ! use_installed_helper; then
    bad "the installed bundle has no usable install helper (a binary, or node 22+ or bun with install/helper.mjs)"
    exit 1
  fi
  vdir=$STATE/versions/$CUR
  if load_installed_manifest "$vdir"; then
    if tree_matches "$vdir" "$TMP/tree.txt"; then ok "all $(wc -l <"$TMP/tree.txt" | tr -d ' ') files match the manifest"; else bad "an installed file differs from the manifest"; fi
  else
    bad "the installed manifest is not valid"
  fi
  client_url=
  rt_recorded=
  bin_recorded=
  client_issuer=
  if safe_env_file "$CLIENT_ENV"; then
    client_issuer=$(env_file_get HOOK_AUTH_ISSUER "$CLIENT_ENV")
    client_url=$(env_file_get HOOK_URL "$CLIENT_ENV")
    rt_recorded=$(env_file_get HOOK_RUNTIME "$CLIENT_ENV")
    bin_recorded=$(env_file_get HOOK_BIN "$CLIENT_ENV")
  fi
  if [ -n "$client_url" ]; then ok "client.env ($CLIENT_ENV)"; else bad "client.env missing, unsafe or without HOOK_URL: $CLIENT_ENV"; fi
  if [ -n "$client_issuer" ]; then ok "login issuer $client_issuer"; else bad "client.env has no HOOK_AUTH_ISSUER, so the hooks cannot log in: re-run install.sh with --issuer"; fi
  if [ "$M_PLATFORM" != none ]; then
    if [ -n "$bin_recorded" ] && [ -x "$bin_recorded" ]; then ok "binary $bin_recorded"; else bad "HOOK_BIN is not set or not executable in a client.env the clients read: ${bin_recorded:-<unset>}"; fi
  fi
  if shim_needed "$(current_manifest)"; then
    if [ -n "$rt_recorded" ] && [ -x "$rt_recorded" ]; then ok "runtime $rt_recorded"; else bad "HOOK_RUNTIME is not set, not executable or in a client.env the clients ignore: ${rt_recorded:-<unset>}"; fi
  fi
  check_units
  if wants codex; then
    if render_codex && [ -f "$(codex_target)" ] && cmp -s "$TMP/codex-hooks.json" "$(codex_target)"; then ok "codex hooks.json"; else bad "codex: $(codex_target) is missing or differs from the bundle's template"; fi
  fi
  if wants antigravity; then
    if ! command -v agy >/dev/null 2>&1; then bad "antigravity: agy is missing from PATH"; fi
    if ag_check=$(preview_antigravity "$vdir" "$(current_manifest)") && [ "$ag_check" = unchanged ]; then
      ok "antigravity hooks.json"
    else
      bad "antigravity: $ANTIGRAVITY_CONFIG is unsafe, missing or differs from the negotiated hooks"
    fi
  fi
  if wants opencode; then
    if [ -f "$(opencode_target)" ] && cmp -s "$STATE/current/opencode/loader.js" "$(opencode_target)"; then ok "opencode loader"; else bad "opencode: $(opencode_target) is missing or differs from the bundle's loader"; fi
  fi
  if wants claude; then
    [ -n "$CLAUDE_DIR" ] || { [ -f "$STATE/claude-config-dir" ] && CLAUDE_DIR=$(cat "$STATE/claude-config-dir"); } || true
    want_m=$(claude_marketplace)
    want_v=$(plugin_version_of "$want_m")
    if [ -f "$STATE/current/claude-marketplace/harness-hooks/hooks/hooks.json" ]; then
      if cmp -s "$STATE/current/claude-marketplace/harness-hooks/hooks/hooks.json" "$want_m/harness-hooks/hooks/hooks.json"; then ok "the first release's marketplace path serves the rendered hooks"; else bad "claude: $STATE/current/claude-marketplace has hooks that differ from the rendered ones (run: sh $STATE/current/install.sh --refresh --apply)"; fi
    fi
    if [ -n "$want_v" ]; then ok "rendered Claude marketplace $want_v"; else bad "claude: the rendered marketplace $want_m is missing (run: sh $STATE/current/install.sh --refresh --apply)"; fi
    if [ -n "$CLAUDE_DIR" ]; then
      if grep -q "\"$PLUGIN_KEY\"" "$CLAUDE_DIR/settings.json" 2>/dev/null && grep -q "$want_m" "$CLAUDE_DIR/settings.json" 2>/dev/null; then ok "claude settings"; else bad "claude: $CLAUDE_DIR/settings.json does not enable $PLUGIN_KEY from $want_m"; fi
    fi
    plugin_file=${CLAUDE_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}}/plugins/installed_plugins.json
    if [ -f "$plugin_file" ]; then
      have_v=$(js plugin-versions "$plugin_file" 2>/dev/null) || have_v=
      if [ -z "$have_v" ]; then
        note "claude: $PLUGIN_KEY is not installed in Claude yet (start Claude Code)"
      elif [ "$have_v" = "$want_v" ]; then
        ok "claude plugin version $want_v"
      else
        bad "claude plugin version is $(printf '%s' "$have_v" | tr '\n' ' ')but the rendered marketplace is $want_v (run: claude plugin update $PLUGIN_KEY)"
      fi
    else
      note "claude: no $plugin_file yet (start Claude Code once)"
    fi
  fi
  [ "$CHECK_FAILS" = 0 ] || exit 1
  ok "harness-hooks $M_VERSION serial $CUR is installed and matches the manifest"
}

# ---------------------------------------------------------------- uninstall

# <what> <path>... : removes files only with --apply; always says what it does.
drop() { # <label> <path>
  if [ "$APPLY" = 1 ]; then rm -f "${2:?}"; say "$1: removed $2"; else say "$1: would remove $2"; fi
}

do_uninstall() {
  private_tmp
  # The same lock as an install and a refresh: waits for one that is running, so none of them writes after the removal. A lock that is not
  # given stops the run before anything is removed. The lock lives inside $STATE and goes with it.
  if [ "$APPLY" = 1 ] && [ -d "$STATE" ]; then
    un_rc=0
    lock_acquire "$LOCK_WAIT_STEPS" || un_rc=$?
    if [ "$un_rc" = 1 ]; then die "another install or refresh holds $STATE/lock. Nothing was removed."; fi
  fi
  un_cmd=$STATE/current/bin/harness-hooks
  un_helper=0
  if [ -d "$STATE" ] && use_installed_helper 2>/dev/null; then un_helper=1; fi
  un_any=0

  # 1. the login and the running agent (`logout` forgets the login and stops the agent)
  if [ -x "$un_cmd" ]; then
    un_any=1
    if [ "$APPLY" = 1 ]; then
      if [ -n "$HBIN" ]; then
        HOOK_CLIENT_ENV=$CLIENT_ENV "$un_cmd" logout </dev/null >/dev/null 2>&1 || true
      else
        HOOK_RUNTIME=$(env_file_get HOOK_RUNTIME "$CLIENT_ENV" 2>/dev/null || true) HOOK_CLIENT_ENV=$CLIENT_ENV sh "$un_cmd" logout </dev/null >/dev/null 2>&1 || true
      fi
      say "login: logged out and agent stopped"
    else
      say "login: would run: harness-hooks logout"
    fi
  fi

  # 2. the units
  if have_unit_files; then
    un_any=1
    if [ "$APPLY" = 1 ]; then remove_units; else say "units: would stop and remove $(unit_files) (or $LAUNCHD_LABEL.plist)"; fi
  fi

  # 3. the wiring this script wrote; anything else is left
  if [ -f "$ANTIGRAVITY_KEPT" ]; then
    un_mode=
    [ "$APPLY" = 1 ] || un_mode=check
    un_out=failed
    if [ "$un_helper" = 1 ] && antigravity_record_safe; then
      un_out=$(js antigravity-unmerge "$ANTIGRAVITY_CONFIG" "$ANTIGRAVITY_KEPT" "$STATE" ${un_mode:+"$un_mode"}) || un_out=failed
    fi
    antigravity_backup "$un_out"
    case $(printf '%s\n' "$un_out" | tail -n 1) in
      removed) un_any=1; if [ "$APPLY" = 1 ]; then say "antigravity: removed the harness-hooks entry from $ANTIGRAVITY_CONFIG"; else say "antigravity: would remove the harness-hooks entry from $ANTIGRAVITY_CONFIG"; fi ;;
      unchanged) ;;
      *) say "antigravity: cannot verify the harness-hooks entry in $ANTIGRAVITY_CONFIG. It was left alone." ;;
    esac
  fi
  un_codex=$(codex_target)
  if [ -f "$un_codex" ] && [ ! -L "$un_codex" ]; then
    if { [ -f "$(rendered_dir)/codex-hooks.json" ] && cmp -s "$(rendered_dir)/codex-hooks.json" "$un_codex"; } || { legacy_codex_render && cmp -s "$TMP/legacy-codex.json" "$un_codex"; }; then
      un_any=1
      drop codex "$un_codex"
    else
      say "codex: $un_codex is not what install.sh wrote and is left alone. Remove the harness-hooks hooks from it by hand."
    fi
  fi
  un_oc=$(opencode_target)
  if [ -f "$un_oc" ] && [ ! -L "$un_oc" ]; then
    if [ -f "$STATE/current/opencode/loader.js" ] && cmp -s "$STATE/current/opencode/loader.js" "$un_oc"; then
      un_any=1
      drop opencode "$un_oc"
    else
      say "opencode: $un_oc is not what install.sh wrote and is left alone."
    fi
  fi
  un_cdir=$CLAUDE_DIR
  [ -n "$un_cdir" ] || { [ -f "$STATE/claude-config-dir" ] && un_cdir=$(cat "$STATE/claude-config-dir"); } || true
  if [ -n "$un_cdir" ] && [ -f "$un_cdir/settings.json" ] && [ ! -L "$un_cdir/settings.json" ] && [ "$un_helper" = 1 ]; then
    un_mode=
    [ "$APPLY" = 1 ] || un_mode=check
    un_out=$(js claude-unmerge "$un_cdir/settings.json" "$(claude_marketplace)" "$STATE/current/claude-marketplace" "$un_mode") || un_out=failed
    un_res=$(printf '%s\n' "$un_out" | tail -n 1)
    case $un_out in *backup\ *) say "claude: kept a backup of $un_cdir/settings.json before changing it: $(printf '%s\n' "$un_out" | sed -n 's/^backup //p' | head -n 1)" ;; esac
    case $un_res in
      removed) un_any=1; if [ "$APPLY" = 1 ]; then say "claude: removed the harness-hooks entries from $un_cdir/settings.json"; else say "claude: would remove the harness-hooks entries from $un_cdir/settings.json"; fi ;;
      unchanged) ;;
      *) say "claude: $un_cdir/settings.json has harness-hooks entries that are not exactly what install.sh wrote and are left alone." ;;
    esac
  elif [ -d "$STATE" ] && command -v claude >/dev/null 2>&1; then
    say "claude: if you added the harness-hooks marketplace to your Claude settings by hand, remove it there (and run: claude plugin uninstall $PLUGIN_KEY)."
  fi
  un_link=$HOME/.local/bin/harness-hooks
  if [ -L "$un_link" ] && [ "$(readlink "$un_link")" = "$un_cmd" ]; then
    un_any=1
    drop cli "$un_link"
  fi

  # 4. the state and client.env
  if [ -d "$STATE" ] || [ -L "$STATE" ]; then
    un_any=1
    if [ "$APPLY" = 1 ]; then
      # The state directory is renamed away first (still under the lock, which goes with it): from that instant no refresh finds an install or a
      # lock to take, so none can write inside the tree that is being removed.
      un_aside=$(mktemp -u "$(dirname "$STATE")/.harness-hooks.removing.XXXXXX")
      if mv "$STATE" "$un_aside" 2>/dev/null; then un_rm=$un_aside; else un_rm=$STATE; fi
      uninstall_pause
      rm -rf "${un_rm:?}"
      say "state: removed $STATE"
    else
      say "state: would remove $STATE"
    fi
  fi
  if [ -f "$CLIENT_ENV" ] || [ -L "$CLIENT_ENV" ]; then un_any=1; drop client.env "$CLIENT_ENV"; fi
  un_sd=$(state_home)/harness-hooks
  for un_f in last-hook login-needed; do
    if [ -f "$un_sd/$un_f" ] || [ -L "$un_sd/$un_f" ]; then
      un_any=1
      if [ "$APPLY" = 1 ]; then rm -f "${un_sd:?}/$un_f"; say "$un_f: removed"; else say "$un_f: would remove"; fi
    fi
  done
  if [ "$APPLY" = 1 ]; then rmdir "$un_sd" 2>/dev/null || true; fi
  if [ "$APPLY" = 1 ]; then rmdir "$CONF" 2>/dev/null || true; fi

  if [ "$un_any" = 0 ]; then
    say "nothing to uninstall"
  elif [ "$APPLY" = 1 ]; then
    say "uninstalled"
  else
    say "re-run with --apply to do it"
  fi
}

if [ "$UNINSTALL" = 1 ]; then
  do_uninstall
elif [ "$CHECK" = 1 ]; then
  do_check
elif [ "$ROLLBACK" = 1 ]; then
  do_rollback
else
  do_install
fi
