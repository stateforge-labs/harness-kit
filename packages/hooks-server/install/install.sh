#!/bin/sh
# harness-hooks installer. POSIX sh. Served by hooks-server at /install/install.sh and listed in the signed manifest.
#
#   sh install.sh --url https://<gateway>/hooks --issuer https://<authentik>/application/o/mcp-gateway/ [--login-file <f>] [--apply]
#
# What it does, in order: gets the access token (from --login-file, else from the login agent), fetches manifest.json and manifest.json.sig, verifies the signature
# against allowed_signers, refuses an expired manifest or a lower serial, downloads every listed file and checks its
# sha256, then writes versions/<serial>/, swaps the `current` link and wires the harnesses it finds.
# The signature is for integrity only. It grants nothing; the gateway authenticates every request (Authentik JWT).
# With --login-file it then runs `harness-hooks login --import <file>`, which stores the refresh token and deletes the file.
#
# Never written: a token, a JWT, ~/.claude/settings.json (unless --claude-config-dir is given). The access token is in a
# header file in the private temporary directory while the files are fetched, and the directory is removed when the script ends.
set -eu
umask 022

PROG=install.sh
NAMESPACE=harness-hooks-install
PRINCIPAL=harness-hooks-release
PLUGIN_KEY=harness-hooks@harness-hooks
DEFAULT_CLIENT_ID=mcp-gateway
DEFAULT_ENV_HEADERS='ENG_PROJECT=project,ENG_AGENT_ROLE=role'
LOCK_WAIT_STEPS=300
STALE_LOCK_MINUTES=5

URL=
ISSUER=
CLIENT_ID=
LOGIN_FILE=
IMPORT_FAILED=0
HARNESSES=
ALLOWED=
ALLOWED_GIVEN=0
APPLY=0
CHECK=0
ROLLBACK=0
REFRESH=0
ALLOW_DOWNGRADE=0
QUIET=0
CLAUDE_DIR=
TMP=
LOCKED=0
STAGE_DIR=
RT=
REACHED=0

say() { [ "$QUIET" = 1 ] || printf '%s\n' "$*"; }
warn() { printf '%s: %s\n' "$PROG" "$*" >&2; }
die() { warn "$*"; exit 1; }

cleanup() {
  if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR"; fi
  if [ "$LOCKED" = 1 ]; then rm -rf "$STATE/lock"; LOCKED=0; fi
  # A refresh that got an answer from the server counts for the day; one that did not leaves the stamp alone, and the
  # session trigger retries after HOOK_REFRESH_RETRY_S.
  if [ "$REFRESH" = 1 ] && [ "$APPLY" = 1 ] && [ "$REACHED" = 1 ] && [ -d "$STATE" ]; then : >"$STATE/refresh.stamp" 2>/dev/null || true; fi
  if [ -n "$TMP" ] && [ -d "$TMP" ]; then rm -rf "$TMP"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

usage() {
  cat <<'EOF'
usage: install.sh --url <https base> --issuer <OIDC issuer url> [--client-id <id>] [--login-file <file>]
                  [--harness claude,codex,opencode] [--allowed-signers <file>] [--claude-config-dir <dir>] [--apply] [--allow-downgrade] [--quiet]
       install.sh --check [--allowed-signers <file>] [--harness ...] [--claude-config-dir <dir>]
       install.sh --rollback [--apply]
       install.sh --refresh [--apply] [--quiet]     (reads HOOK_URL from client.env; the token comes from the login agent)

--login-file is the 0600 file of a bootstrap login ({"access_token","refresh_token","expires_in"}). Without it the
script asks the login agent for the token (run 'harness-hooks login' first).

Without --apply the script verifies the manifest and prints what it would do. It writes nothing.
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
    --allowed-signers) need_value "$@"; ALLOWED=$2; ALLOWED_GIVEN=1; shift 2 ;;
    --claude-config-dir) need_value "$@"; CLAUDE_DIR=$2; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --check) CHECK=1; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --refresh) REFRESH=1; shift ;;
    --allow-downgrade) ALLOW_DOWNGRADE=1; shift ;;
    --quiet) QUIET=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

[ $((CHECK + ROLLBACK + REFRESH)) -le 1 ] || die "--check, --rollback and --refresh exclude each other"

case ${HOME:-} in /*) ;; *) die "HOME must be an absolute path" ;; esac
STATE=${XDG_DATA_HOME:-$HOME/.local/share}/harness-hooks
CONF=${XDG_CONFIG_HOME:-$HOME/.config}/harness-hooks
CLIENT_ENV=${HOOK_CLIENT_ENV:-$CONF/client.env}
# The trust anchor the install was made with is recorded under $STATE, so --refresh, --check and --rollback use it too.
if [ "$ALLOWED_GIVEN" = 0 ] && [ $((CHECK + ROLLBACK + REFRESH)) -gt 0 ] && [ -f "$STATE/allowed-signers" ]; then
  read -r ALLOWED <"$STATE/allowed-signers" || true
fi
[ -n "$ALLOWED" ] || ALLOWED=$CONF/allowed_signers
case $ALLOWED in /*) ;; *) ALLOWED=$(pwd)/$ALLOWED ;; esac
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

# Reads KEY from a client.env style file: KEY=value lines, no quoting, no expansion, never sourced. Last one wins.
env_file_get() {
  [ -f "$2" ] || return 0
  ef_value=
  while IFS= read -r ef_line || [ -n "$ef_line" ]; do
    case $ef_line in
      "$1="*) ef_value=${ef_line#*=} ;;
    esac
  done <"$2"
  printf '%s' "$ef_value"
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

safe_signers_file() {
  [ -f "$1" ] || return 1
  [ -n "$(find -L "$1" -prune -user "$(id -u)" -print 2>/dev/null)" ] || return 1
  [ -z "$(find -L "$1" -prune -perm -002 -print 2>/dev/null)" ] || return 1
  return 0
}

is_loopback_url() {
  case $1 in
    http://127.0.0.1 | http://127.0.0.1[:/]* | http://localhost | http://localhost[:/]*) return 0 ;;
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

# The JSON work runs in the runtime, from a script written to the private temp directory.
write_js() {
  cat >"$TMP/j.mjs" <<'EOF'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";

const [cmd, ...a] = process.argv.slice(2);
const out = (s) => process.stdout.write(s + "\n");
const fail = (m) => { process.stderr.write(m + "\n"); process.exit(1); };
const NAME = "harness-hooks";
const KEY = "harness-hooks@harness-hooks";
const SEGMENT = /^[A-Za-z0-9._@+-]+$/;
const TOKEN_CHARS = /^[A-Za-z0-9._~+\/=-]+$/;
function writeHeader(outFile, token) {
  const fd = openSync(outFile, "w", 0o600);
  try { writeFileSync(fd, "authorization: Bearer " + token + "\n"); } finally { closeSync(fd); }
  chmodSync(outFile, 0o600);
}

if (cmd === "manifest") {
  let m;
  try { m = JSON.parse(readFileSync(a[0], "utf8")); } catch { fail("manifest.json is not JSON"); }
  if (!m || typeof m !== "object" || m.schema !== 1) fail("manifest schema is not 1");
  if (m.name !== NAME) fail("manifest name is not " + NAME);
  if (!Number.isSafeInteger(m.serial) || m.serial < 0) fail("manifest serial is not a non-negative integer");
  if (typeof m.version !== "string" || !/^[0-9A-Za-z.+-]+$/.test(m.version)) fail("manifest version is invalid");
  const na = typeof m.not_after === "string" ? Date.parse(m.not_after) : NaN;
  if (!Number.isFinite(na)) fail("manifest not_after is not a date");
  if (!Array.isArray(m.files) || m.files.length === 0) fail("manifest lists no files");
  const seen = new Set();
  const lines = [];
  for (const f of m.files) {
    const p = f && f.path;
    if (typeof p !== "string" || p === "" || p.startsWith("/")) fail("manifest has an invalid path");
    for (const seg of p.split("/")) if (seg === "." || seg === ".." || !SEGMENT.test(seg)) fail("manifest path is not accepted: " + p);
    if (p === "manifest.json" || p === "manifest.json.sig") fail("manifest lists itself");
    if (seen.has(p)) fail("manifest lists a path twice: " + p);
    seen.add(p);
    if (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) fail("manifest sha256 is invalid for " + p);
    if (!Number.isSafeInteger(f.size) || f.size < 0) fail("manifest size is invalid for " + p);
    lines.push(`file ${f.sha256} ${f.size} ${p}`);
  }
  out(`serial ${m.serial}`);
  out(`version ${m.version}`);
  out(`not_after ${m.not_after}`);
  out(`expired ${na <= Date.now() ? 1 : 0}`);
  for (const l of lines) out(l);
} else if (cmd === "login-headers") {
  // login-headers <login file> <out file>: the curl header file (0600) for the access token in a bootstrap's login file. Never prints a value.
  const [file, outFile] = a;
  let st;
  try { st = lstatSync(file); } catch { fail("the login file does not exist"); }
  if (!st.isFile() || (typeof process.getuid === "function" && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) fail("the login file must be a regular file of yours with mode 600");
  let t;
  try { t = JSON.parse(readFileSync(file, "utf8")); } catch { fail("the login file is not JSON"); }
  if (!t || typeof t.access_token !== "string" || !TOKEN_CHARS.test(t.access_token)) fail("the login file has no access_token");
  writeHeader(outFile, t.access_token);
} else if (cmd === "agent-headers") {
  // agent-headers <socket dir> <out file> <wrapper> <runtime>: asks the login agent for the access token (starting it when it is not
  // running) and writes the curl header file (0600). Never prints a value. Exit 3: not logged in.
  const [dir, outFile, wrapper, runtime] = a;
  const sock = join(dir, "agent.sock");
  const deadline = Date.now() + 15000;
  const dirOk = () => {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") return false; }
    const st = lstatSync(dir);
    return st.isDirectory() && (typeof process.getuid !== "function" || st.uid === process.getuid()) && (st.mode & 0o077) === 0;
  };
  if (!dirOk()) fail("the agent socket directory is not yours or is open to others: " + dir);
  const ask = (request) => new Promise((resolve) => {
    const left = deadline - Date.now();
    if (left <= 0) return resolve({ status: "late" });
    let connected = false, done = false, buf = "";
    const c = createConnection(sock);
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
  let r = await ask({ op: "token" });
  if (r.status === "down" && wrapper && existsSync(wrapper)) {
    const lock = join(dir, "start.lock");
    let mine = false;
    try { mkdirSync(lock, { mode: 0o700 }); mine = true; } catch {
      try { if (Date.now() - statSync(lock).mtimeMs > 10000) { rmSync(lock, { recursive: true, force: true }); mkdirSync(lock, { mode: 0o700 }); mine = true; } } catch {}
    }
    try {
      if (mine) {
        const child = spawn("sh", [wrapper, "agent"], { detached: true, stdio: "ignore", env: { ...process.env, HOOK_RUNTIME: runtime } });
        child.on("error", () => {});
        child.unref();
      }
      for (;;) {
        r = await ask({ op: "token" });
        if (r.status !== "down" || Date.now() >= deadline) break;
        await new Promise((res) => setTimeout(res, 50));
      }
    } finally { if (mine) rmSync(lock, { recursive: true, force: true }); }
  }
  const v = r.status === "reply" ? r.value : undefined;
  if (!v || v.ok !== true || typeof v.authorization !== "string" || !v.authorization.startsWith("Bearer ") || !TOKEN_CHARS.test(v.authorization.slice(7))) {
    process.stderr.write("not logged in" + (v && typeof v.reason === "string" ? " (" + v.reason + ")" : r.status === "reply" ? "" : " (the login agent did not answer)") + "\n");
    process.exit(3);
  }
  writeHeader(outFile, v.authorization.slice(7));
} else if (cmd === "claude-block") {
  out(JSON.stringify(desired(a[0]), null, 2));
} else if (cmd === "claude-merge") {
  // claude-merge <settings.json> <marketplace path>: wrote | unchanged | differs
  const [file, mp] = a;
  const want = desired(mp);
  let cur = {};
  let mode = 0o600;
  if (existsSync(file)) {
    mode = lstatSync(file).mode & 0o777;
    try { cur = JSON.parse(readFileSync(file, "utf8")); } catch { out("differs"); process.exit(0); }
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) { out("differs"); process.exit(0); }
  }
  const mk = cur.extraKnownMarketplaces;
  const ep = cur.enabledPlugins;
  for (const x of [mk, ep]) if (x !== undefined && (x === null || typeof x !== "object" || Array.isArray(x))) { out("differs"); process.exit(0); }
  const hasM = mk !== undefined && Object.hasOwn(mk, NAME);
  const hasP = ep !== undefined && Object.hasOwn(ep, KEY);
  if (hasM || hasP) {
    const same = hasM && hasP && JSON.stringify(mk[NAME]) === JSON.stringify(want.extraKnownMarketplaces[NAME]) && ep[KEY] === true;
    out(same ? "unchanged" : "differs");
    process.exit(0);
  }
  const next = { ...cur, extraKnownMarketplaces: { ...(mk ?? {}), ...want.extraKnownMarketplaces }, enabledPlugins: { ...(ep ?? {}), ...want.enabledPlugins } };
  const tmp = join(dirname(file), `.settings.json.tmp.${process.pid}`);
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
  out("wrote");
} else if (cmd === "plugin-versions") {
  // plugin-versions <installed_plugins.json>: prints the versions recorded for the plugin, one per line
  let d;
  try { d = JSON.parse(readFileSync(a[0], "utf8")); } catch { process.exit(2); }
  const e = d && d.plugins && d.plugins[KEY];
  for (const x of Array.isArray(e) ? e : e ? [e] : []) if (x && typeof x.version === "string") out(x.version);
} else {
  fail("unknown js command");
}

function desired(mp) {
  return {
    extraKnownMarketplaces: { [NAME]: { source: { source: "directory", path: mp } } },
    enabledPlugins: { [KEY]: true },
  };
}
EOF
}

js() { "$RT" "$TMP/j.mjs" "$@"; }

fetch() { # <relative path> <out file>
  if is_loopback_url "$URL"; then
    curl -sS -f --max-redirs 0 --connect-timeout 10 --max-time 120 --proto =http --noproxy '*' -H "@$TMP/headers" -o "$2" "$URL/install/$1" 2>/dev/null
  else
    curl -sS -f --max-redirs 0 --connect-timeout 10 --max-time 120 --proto =https -H "@$TMP/headers" -o "$2" "$URL/install/$1" 2>/dev/null
  fi
}

verify_sig() { # <manifest> <signature>
  ssh-keygen -Y verify -f "$ALLOWED" -I "$PRINCIPAL" -n "$NAMESPACE" -s "$2" <"$1" >/dev/null 2>&1
}

installed_serial() {
  is_link=$(readlink "$STATE/current" 2>/dev/null) || return 1
  is_serial=${is_link##*/}
  case $is_serial in '' | *[!0-9]*) return 1 ;; esac
  [ -d "$STATE/versions/$is_serial" ] || return 1
  printf '%s' "$is_serial"
}

# Compares an installed version directory with a files list (sha size path per line) and, when given, with the
# manifest and signature bytes.
tree_matches() { # <dir> <files list> [<manifest> <signature>]
  while read -r tm_sha _ tm_path; do
    [ -f "$1/$tm_path" ] && [ ! -L "$1/$tm_path" ] || return 1
    [ "$(sha256_of "$1/$tm_path")" = "$tm_sha" ] || return 1
  done <"$2"
  if [ -n "${3:-}" ]; then
    cmp -s "$3" "$1/manifest.json" && cmp -s "$4" "$1/manifest.json.sig" || return 1
  fi
  return 0
}

load_manifest() { # <manifest> -> M_SERIAL M_VERSION M_NOT_AFTER M_EXPIRED, $TMP/files.txt
  js manifest "$1" >"$TMP/manifest.txt" || return 1
  M_SERIAL=; M_VERSION=; M_NOT_AFTER=; M_EXPIRED=1
  : >"$TMP/files.txt"
  while read -r lm_kind lm_a lm_b lm_c; do
    case $lm_kind in
      serial) M_SERIAL=$lm_a ;;
      version) M_VERSION=$lm_a ;;
      not_after) M_NOT_AFTER=$lm_a ;;
      expired) M_EXPIRED=$lm_a ;;
      file) printf '%s %s %s\n' "$lm_a" "$lm_b" "$lm_c" >>"$TMP/files.txt" ;;
    esac
  done <"$TMP/manifest.txt"
  [ -n "$M_SERIAL" ] && [ -n "$M_VERSION" ]
}

has_manifest_file() { grep -q " $1\$" "$TMP/files.txt"; }

private_tmp() {
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/harness-hooks-install.XXXXXX") || die "cannot make a temporary directory"
  chmod 700 "$TMP"
}

lock_acquire() { # <wait steps of 0.2 s>
  [ -d "$STATE" ] || mkdir -p "$STATE" || die "cannot create $STATE"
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
        if [ "$la_dead" = 0 ] && [ ! -e "$STATE/lock" ]; then mv "$la_moved" "$STATE/lock" 2>/dev/null || rm -rf "$la_moved"; else rm -rf "$la_moved"; fi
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
  if [ "$LOCKED" = 1 ]; then rm -rf "$STATE/lock"; LOCKED=0; fi
}

put_file() { # <source> <destination> <mode>   (temp file in the same directory, then rename)
  pf_tmp=$2.tmp.$$
  if cp "$1" "$pf_tmp" && chmod "$3" "$pf_tmp" && mv -f "$pf_tmp" "$2"; then return 0; fi
  rm -f "$pf_tmp"
  return 1
}

link_swap() { # <name> <relative target>
  ls_new=$STATE/.$1.new.$$
  rm -f "$ls_new"
  ln -s "$2" "$ls_new"
  if ! mv -T "$ls_new" "$STATE/$1" 2>/dev/null; then
    ln -sfn "$2" "$STATE/$1"
    rm -f "$ls_new"
  fi
}

# The directory of the agent socket (the contract's rule: XDG_RUNTIME_DIR, else TMPDIR/harness-hooks-<uid>).
agent_dir() {
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then printf '%s/harness-hooks' "$XDG_RUNTIME_DIR"; else printf '%s/harness-hooks-%s' "${TMPDIR:-/tmp}" "$(id -u)"; fi
}

# Writes $TMP/headers (a curl header file, mode 600) from the login file, else from the login agent. Never prints a token.
get_token() {
  if [ -n "$LOGIN_FILE" ]; then
    js login-headers "$LOGIN_FILE" "$TMP/headers" || die "cannot use the login file $LOGIN_FILE. Nothing was written."
    return 0
  fi
  gt_rc=0
  js agent-headers "$(agent_dir)" "$TMP/headers" "$STATE/current/bin/harness-hooks" "$RT" || gt_rc=$?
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
  if [ ! -f "$il_cmd" ] || [ ! -f "$STATE/current/agent/harness-hooks.mjs" ]; then
    warn "login: the bundle has no login agent, so the login was not stored. Run 'harness-hooks login' once it is installed."
    IMPORT_FAILED=1
    return 0
  fi
  il_out=$TMP/import.out
  if HOOK_RUNTIME=$RT HOOK_CLIENT_ENV=$CLIENT_ENV sh "$il_cmd" login --import "$LOGIN_FILE" >"$il_out" 2>&1; then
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
    for sh_h in claude codex opencode; do
      if command -v "$sh_h" >/dev/null 2>&1; then sh_list=${sh_list:+$sh_list,}$sh_h; fi
    done
  fi
  SEL=
  OLDIFS=$IFS
  IFS=,
  for sh_h in $sh_list; do
    case $sh_h in
      claude | codex | opencode) SEL=$SEL,$sh_h ;;
      *) IFS=$OLDIFS; die "unknown harness: $sh_h (use claude, codex, opencode)" ;;
    esac
  done
  IFS=$OLDIFS
  SEL=${SEL#,}
}

wants() { case ",$SEL," in *",$1,"*) return 0 ;; esac; return 1; }

# ---------------------------------------------------------------- wiring

codex_target() { printf '%s' "${CODEX_HOME:-$HOME/.codex}/hooks.json"; }
opencode_target() { printf '%s' "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/harness-hooks.js"; }

render_codex() { # -> $TMP/codex-hooks.json
  [ -f "$STATE/current/codex/hooks.json.tmpl" ] || return 1
  sed "s|@STATE@|$STATE|g" "$STATE/current/codex/hooks.json.tmpl" >"$TMP/codex-hooks.json"
}

wire_codex() {
  render_codex || { warn "codex: the bundle has no codex/hooks.json.tmpl"; return 0; }
  wc_target=$(codex_target)
  if [ -e "$wc_target" ] || [ -L "$wc_target" ]; then
    if [ ! -L "$wc_target" ] && cmp -s "$TMP/codex-hooks.json" "$wc_target"; then
      say "codex: unchanged $wc_target"
    else
      say "codex: $wc_target exists with other content and is left alone. Merge this block into it by hand:"
      say "$(cat "$TMP/codex-hooks.json")"
    fi
    return 0
  fi
  mkdir -p "$(dirname "$wc_target")"
  put_file "$TMP/codex-hooks.json" "$wc_target" 644
  say "codex: wrote $wc_target"
  say "codex: open Codex, run /hooks and approve the harness-hooks hooks once."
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

claude_marketplace() { printf '%s' "$STATE/current/claude-marketplace"; }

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
  wcl_result=$(js claude-merge "$wcl_file" "$(claude_marketplace)") || { warn "claude: cannot edit $wcl_file"; print_claude_block; return 0; }
  case $wcl_result in
    wrote) say "claude: wrote $wcl_file" ;;
    unchanged) say "claude: unchanged $wcl_file" ;;
    *) say "claude: $wcl_file already has other harness-hooks keys and is left alone."; print_claude_block ;;
  esac
}

write_client_env() {
  we_new=$TMP/client.env
  {
    printf '%s\n' '# written by harness-hooks install.sh. No token or secret belongs here.'
    printf 'HOOK_URL=%s\n' "$URL"
    printf 'HOOK_AUTH_ISSUER=%s\n' "$ISSUER"
    printf 'HOOK_AUTH_CLIENT_ID=%s\n' "$CLIENT_ID"
    printf 'HOOK_SHIM_ENV_HEADERS=%s\n' "$DEFAULT_ENV_HEADERS"
    printf 'HOOK_RUNTIME=%s\n' "$RT"
    if [ -f "$CLIENT_ENV" ]; then
      while IFS= read -r we_line || [ -n "$we_line" ]; do
        case $we_line in
          HOOK_URL=* | HOOK_AUTH_ISSUER=* | HOOK_AUTH_CLIENT_ID=* | HOOK_HEADERS_HELPER=* | HOOK_SHIM_ENV_HEADERS=* | HOOK_RUNTIME=* | '# written by harness-hooks'*) ;;
          *) printf '%s\n' "$we_line" ;;
        esac
      done <"$CLIENT_ENV"
    fi
  } >"$we_new"
  if [ -f "$CLIENT_ENV" ] && [ ! -L "$CLIENT_ENV" ] && cmp -s "$we_new" "$CLIENT_ENV"; then
    say "client.env: unchanged $CLIENT_ENV"
    safe_env_file "$CLIENT_ENV" || warn "client.env is in a directory or file that others can write, so the clients will ignore it: fix the permissions of $(dirname "$CLIENT_ENV")"
    return 0
  fi
  if [ -L "$CLIENT_ENV" ]; then rm -f "$CLIENT_ENV"; fi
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

# ---------------------------------------------------------------- install, refresh

do_install() {
  if [ "$REFRESH" = 1 ]; then
    if ! installed_serial >/dev/null; then say "refresh: nothing is installed; skipped"; exit 0; fi
    safe_env_file "$CLIENT_ENV" || [ -n "${HOOK_URL:-}" ] || { say "refresh: no safe client.env; skipped"; exit 0; }
    if safe_env_file "$CLIENT_ENV"; then
      [ -n "${HOOK_URL:-}" ] || URL=$(env_file_get HOOK_URL "$CLIENT_ENV")
    fi
    [ -n "$URL" ] || URL=${HOOK_URL:-}
    [ -n "$URL" ] || { say "refresh: HOOK_URL is not set; skipped"; exit 0; }
  else
    [ -n "$URL" ] || die "--url is required"
    [ -n "$ISSUER" ] || die "--issuer is required (the OIDC issuer URL, for example https://<authentik>/application/o/mcp-gateway/)"
    [ -n "$CLIENT_ID" ] || CLIENT_ID=$DEFAULT_CLIENT_ID
    case $ISSUER$CLIENT_ID in *[!A-Za-z0-9._~:/%+@-]*) die "--issuer and --client-id have characters this script does not accept" ;; esac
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
  command -v ssh-keygen >/dev/null 2>&1 || missing="$missing ssh-keygen"
  have_sha256 || missing="$missing sha256sum"
  find_runtime || missing="$missing node(22+)-or-bun"
  [ -z "$missing" ] || die "missing:$missing. Nothing was written."
  [ -f "$ALLOWED" ] || die "allowed_signers not found: $ALLOWED. Nothing was written."
  safe_signers_file "$ALLOWED" || die "allowed_signers must belong to you and not be world-writable: $ALLOWED"

  private_tmp
  write_js
  select_harnesses
  [ -n "$SEL" ] || die "no harness found on PATH and none given with --harness"

  get_token
  fetch manifest.json "$TMP/manifest.json" || die "cannot fetch $URL/install/manifest.json. Nothing was written."
  REACHED=1
  fetch manifest.json.sig "$TMP/manifest.json.sig" || die "cannot fetch $URL/install/manifest.json.sig (is the bundle signed?). Nothing was written."
  verify_sig "$TMP/manifest.json" "$TMP/manifest.json.sig" || die "the manifest signature is not valid for $ALLOWED (namespace $NAMESPACE). Nothing was written."
  load_manifest "$TMP/manifest.json" || die "the manifest is not valid. Nothing was written."
  [ "$M_EXPIRED" = 0 ] || die "the manifest expired at $M_NOT_AFTER. Nothing was written."
  for need in install.sh shim/run-shim.sh shim/hook-shim.mjs; do
    has_manifest_file "$need" || die "the manifest does not list $need"
  done
  if wants claude; then has_manifest_file claude-marketplace/.claude-plugin/marketplace.json || die "the manifest has no Claude marketplace"; fi
  if wants codex; then has_manifest_file codex/hooks.json.tmpl || die "the manifest has no codex/hooks.json.tmpl"; fi
  if wants opencode; then
    has_manifest_file opencode/loader.js || die "the manifest has no opencode/loader.js"
    has_manifest_file opencode/harness-hooks.js || die "the manifest has no opencode/harness-hooks.js"
  fi

  CUR=$(installed_serial) || CUR=
  if [ -n "$CUR" ] && [ "$M_SERIAL" -lt "$CUR" ] && [ "$ALLOW_DOWNGRADE" != 1 ]; then
    die "the manifest serial $M_SERIAL is lower than the installed serial $CUR (use --allow-downgrade). Nothing was written."
  fi

  if [ "$APPLY" != 1 ]; then
    say "verified: harness-hooks $M_VERSION serial $M_SERIAL (valid until $M_NOT_AFTER), signed for $PRINCIPAL"
    say "would install $(wc -l <"$TMP/files.txt" | tr -d ' ') files into $STATE/versions/$M_SERIAL and point $STATE/current at it"
    say "would write $CLIENT_ENV (HOOK_URL, HOOK_AUTH_ISSUER, HOOK_RUNTIME=$RT), link ~/.local/bin/harness-hooks and wire: $SEL"
    say "re-run with --apply to do it"
    return 0
  fi

  # Everything is verified in a private temporary directory first; state is written only after it all checks out.
  mkdir "$TMP/stage"
  : >"$TMP/stage.list"
  while read -r d_sha d_size d_path; do
    mkdir -p "$TMP/stage/$(dirname "$d_path")"
    fetch "$d_path" "$TMP/stage/$d_path" || { REACHED=0; die "cannot fetch $d_path. Nothing was written."; }
    [ "$(sha256_of "$TMP/stage/$d_path")" = "$d_sha" ] || die "$d_path does not match the manifest sha256. Nothing was written."
    [ "$(wc -c <"$TMP/stage/$d_path" | tr -d ' ')" = "$d_size" ] || die "$d_path does not match the manifest size. Nothing was written."
  done <"$TMP/files.txt"
  cp "$TMP/manifest.json" "$TMP/stage/manifest.json"
  cp "$TMP/manifest.json.sig" "$TMP/stage/manifest.json.sig"
  chmod -R u=rwX,go=rX "$TMP/stage"
  if [ -f "$TMP/stage/bin/harness-hooks" ]; then chmod 755 "$TMP/stage/bin/harness-hooks"; fi

  CUR=$(installed_serial) || CUR=
  SWAPPED=0
  if [ "$CUR" = "$M_SERIAL" ] && tree_matches "$STATE/versions/$M_SERIAL" "$TMP/files.txt" "$TMP/manifest.json" "$TMP/manifest.json.sig"; then
    # Nothing to write for the version itself: no lock, no directory touched.
    say "version $M_SERIAL: unchanged"
  else
    if ! lock_acquire "$( [ "$REFRESH" = 1 ] && echo 0 || echo "$LOCK_WAIT_STEPS" )"; then
      if [ "$REFRESH" = 1 ]; then say "refresh: another install or refresh holds the lock; skipped"; exit 0; fi
      die "another install holds $STATE/lock. Nothing was written."
    fi

    CUR=$(installed_serial) || CUR=
    if [ -n "$CUR" ] && [ "$M_SERIAL" -lt "$CUR" ] && [ "$ALLOW_DOWNGRADE" != 1 ]; then
      die "the installed serial moved to $CUR while this run was verifying. Nothing was written."
    fi

    mkdir -p "$STATE/versions"
    rm -rf "$STATE"/versions/.stage-*
    target=$STATE/versions/$M_SERIAL
    SWAPPED=0
    if [ -d "$target" ] && tree_matches "$target" "$TMP/files.txt" "$TMP/manifest.json" "$TMP/manifest.json.sig"; then
      say "version $M_SERIAL: unchanged"
    else
      STAGE_DIR=$STATE/versions/.stage-$$
      cp -R "$TMP/stage" "$STAGE_DIR"
      if [ -d "$target" ]; then mv "$target" "$STATE/versions/.old-$$"; fi
      mv "$STAGE_DIR" "$target"
      STAGE_DIR=
      rm -rf "$STATE/versions/.old-$$"
      say "version $M_SERIAL: wrote $target"
    fi
    if [ "$CUR" != "$M_SERIAL" ]; then
      if [ -n "$CUR" ]; then link_swap previous "versions/$CUR"; fi
      link_swap current "versions/$M_SERIAL"
      SWAPPED=1
      say "current: now serial $M_SERIAL${CUR:+ (previous: $CUR)}"
    fi
    # keep the current and the previous version only
    keep_a=$(readlink "$STATE/current" 2>/dev/null || true)
    keep_b=$(readlink "$STATE/previous" 2>/dev/null || true)
    for v in "$STATE"/versions/*; do
      [ -d "$v" ] || continue
      case "versions/$(basename "$v")" in "$keep_a" | "$keep_b") ;; *) rm -rf "$v" ;; esac
    done

  fi
  if [ "$REFRESH" != 1 ]; then write_client_env; fi
  record_file harnesses "$SEL"
  if [ "$REFRESH" != 1 ]; then record_file allowed-signers "$ALLOWED"; fi
  if [ -n "$CLAUDE_DIR" ] && [ "$REFRESH" != 1 ]; then record_file claude-config-dir "$CLAUDE_DIR"; fi
  rm -f "$STATE/no-runtime"

  if wants codex; then wire_codex; fi
  if wants opencode; then wire_opencode; fi
  if wants claude && [ "$REFRESH" != 1 ]; then wire_claude; fi
  lock_release
  if [ "$REFRESH" != 1 ]; then
    link_cli
    import_login
  fi

  if [ "$REFRESH" = 1 ]; then
    if [ "$SWAPPED" = 1 ]; then claude_update; fi
  elif [ "$SWAPPED" = 1 ] && [ -n "$CUR" ] && wants claude; then
    say "claude: run 'claude plugin update $PLUGIN_KEY' (or start Claude Code) to pick up serial $M_SERIAL."
  fi
  say "done: harness-hooks $M_VERSION serial $M_SERIAL. Check with: sh $STATE/current/install.sh --check"
  [ "$IMPORT_FAILED" = 0 ] || exit 1
}

# ---------------------------------------------------------------- rollback

do_rollback() {
  missing=
  command -v ssh-keygen >/dev/null 2>&1 || missing="$missing ssh-keygen"
  have_sha256 || missing="$missing sha256sum"
  find_runtime || missing="$missing node(22+)-or-bun"
  [ -z "$missing" ] || die "missing:$missing. Nothing was changed."
  [ -f "$ALLOWED" ] || die "allowed_signers not found: $ALLOWED"
  private_tmp
  write_js
  prev=$(readlink "$STATE/previous" 2>/dev/null) || die "there is no previous version to roll back to"
  [ -d "$STATE/$prev" ] || die "the previous version $prev is missing"
  verify_sig "$STATE/$prev/manifest.json" "$STATE/$prev/manifest.json.sig" || die "the previous version's signature is not valid. Nothing was changed."
  load_manifest "$STATE/$prev/manifest.json" || die "the previous manifest is not valid"
  tree_matches "$STATE/$prev" "$TMP/files.txt" || die "the previous version does not match its manifest. Nothing was changed."
  CUR=$(installed_serial) || die "nothing is installed"
  if [ "$APPLY" != 1 ]; then
    say "would roll back: current serial $CUR -> $prev (serial $M_SERIAL). Re-run with --apply."
    return 0
  fi
  lock_acquire "$LOCK_WAIT_STEPS" || die "another install holds $STATE/lock"
  link_swap previous "versions/$CUR"
  link_swap current "$prev"
  lock_release
  say "rolled back: current is now serial $M_SERIAL; previous is serial $CUR."
  say "the next refresh installs the newer signed version again unless the server serves this one."
  select_harnesses
  if wants claude; then say "claude: run 'claude plugin update $PLUGIN_KEY' to pick up the rolled back plugin."; fi
}

# ---------------------------------------------------------------- check

CHECK_FAILS=0
ok() { printf 'ok: %s\n' "$*"; }
bad() { printf 'FAIL: %s\n' "$*"; CHECK_FAILS=$((CHECK_FAILS + 1)); }
note() { printf 'note: %s\n' "$*"; }

do_check() {
  missing=
  command -v ssh-keygen >/dev/null 2>&1 || missing="$missing ssh-keygen"
  have_sha256 || missing="$missing sha256sum"
  find_runtime || missing="$missing node(22+)-or-bun"
  [ -z "$missing" ] || { printf 'FAIL: missing:%s\n' "$missing"; exit 1; }
  private_tmp
  write_js
  select_harnesses
  CUR=$(installed_serial) || CUR=
  if [ -f "$STATE/no-runtime" ]; then bad "a hook found no usable runtime ($STATE/no-runtime); install node 22+ or bun, then re-run install.sh"; fi
  if [ -z "$CUR" ]; then
    bad "harness-hooks is not installed ($STATE/current)"
    exit 1
  fi
  vdir=$STATE/versions/$CUR
  if [ ! -f "$ALLOWED" ]; then
    bad "allowed_signers not found: $ALLOWED"
  elif verify_sig "$vdir/manifest.json" "$vdir/manifest.json.sig"; then
    ok "manifest signature (serial $CUR)"
  else
    bad "the installed manifest signature is not valid for $ALLOWED"
  fi
  if load_manifest "$vdir/manifest.json"; then
    if tree_matches "$vdir" "$TMP/files.txt"; then ok "all $(wc -l <"$TMP/files.txt" | tr -d ' ') files match the manifest"; else bad "an installed file differs from the signed manifest"; fi
    [ "$M_EXPIRED" = 0 ] || note "the installed manifest expired at $M_NOT_AFTER; a refresh is overdue"
  else
    bad "the installed manifest is not valid"
  fi
  client_url=
  rt_recorded=
  client_issuer=
  if safe_env_file "$CLIENT_ENV"; then
    client_issuer=$(env_file_get HOOK_AUTH_ISSUER "$CLIENT_ENV")
    client_url=$(env_file_get HOOK_URL "$CLIENT_ENV")
    rt_recorded=$(env_file_get HOOK_RUNTIME "$CLIENT_ENV")
  fi
  if [ -n "$client_url" ]; then ok "client.env ($CLIENT_ENV)"; else bad "client.env missing, unsafe or without HOOK_URL: $CLIENT_ENV"; fi
  if [ -n "$client_issuer" ]; then ok "login issuer $client_issuer"; else bad "client.env has no HOOK_AUTH_ISSUER, so the hooks cannot log in: re-run install.sh with --issuer"; fi
  if [ -n "$rt_recorded" ] && [ -x "$rt_recorded" ]; then ok "runtime $rt_recorded"; else bad "HOOK_RUNTIME is not set, not executable or in a client.env the clients ignore: ${rt_recorded:-<unset>}"; fi
  if wants codex; then
    if render_codex && [ -f "$(codex_target)" ] && cmp -s "$TMP/codex-hooks.json" "$(codex_target)"; then ok "codex hooks.json"; else bad "codex: $(codex_target) is missing or differs from the bundle's template"; fi
  fi
  if wants opencode; then
    if [ -f "$(opencode_target)" ] && cmp -s "$STATE/current/opencode/loader.js" "$(opencode_target)"; then ok "opencode loader"; else bad "opencode: $(opencode_target) is missing or differs from the bundle's loader"; fi
  fi
  if wants claude; then
    [ -n "$CLAUDE_DIR" ] || { [ -f "$STATE/claude-config-dir" ] && CLAUDE_DIR=$(cat "$STATE/claude-config-dir"); } || true
    if [ -n "$CLAUDE_DIR" ]; then
      want_m=$(claude_marketplace)
      if grep -q "\"$PLUGIN_KEY\"" "$CLAUDE_DIR/settings.json" 2>/dev/null && grep -q "$want_m" "$CLAUDE_DIR/settings.json" 2>/dev/null; then ok "claude settings"; else bad "claude: $CLAUDE_DIR/settings.json does not enable $PLUGIN_KEY from $want_m"; fi
    fi
    plugin_file=${CLAUDE_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}}/plugins/installed_plugins.json
    if [ -f "$plugin_file" ]; then
      want_v="$M_VERSION+$M_SERIAL"
      have_v=$(js plugin-versions "$plugin_file" 2>/dev/null) || have_v=
      if [ -z "$have_v" ]; then
        note "claude: $PLUGIN_KEY is not installed in Claude yet (start Claude Code)"
      elif [ "$have_v" = "$want_v" ]; then
        ok "claude plugin version $want_v"
      else
        bad "claude plugin version is $(printf '%s' "$have_v" | tr '\n' ' ')but the installed bundle is $want_v (run: claude plugin update $PLUGIN_KEY)"
      fi
    else
      note "claude: no $plugin_file yet (start Claude Code once)"
    fi
  fi
  [ "$CHECK_FAILS" = 0 ] || exit 1
  ok "harness-hooks $M_VERSION serial $CUR is installed and matches the signed manifest"
}

if [ "$CHECK" = 1 ]; then
  do_check
elif [ "$ROLLBACK" = 1 ]; then
  do_rollback
else
  do_install
fi
