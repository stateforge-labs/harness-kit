#!/bin/sh
# harness-hooks bootstrap. Keep this snippet in your dotfiles. The gateway authenticates every download (Authentik JWT
# from your login). The bundle is not signed: this script fetches manifest.json and install.sh, checks install.sh
# against the manifest's sha256 (which catches a corrupt download, nothing more), and only then runs it.
#
#   sh install-bootstrap.sh https://<gateway>/hooks --issuer https://<authentik>/application/o/mcp-gateway/ [--client-id <id>] [install.sh options, e.g. --apply]
#
# Without --apply it only says what it would do: no login, no request. With --apply it logs you in with Authentik (the
# device flow: it prints a URL and a code, you approve in a browser), then fetches and verifies the install and runs
# install.sh, which stores the login for the harness-hooks agent.
# Needs curl and one of sha256sum, shasum or openssl; node or bun only as a fallback when a server answer is not in the flat
# form this script reads in sh (strict patterns: anything else is refused there). The login file handed to install.sh is one
# line, {"access_token":"..","refresh_token":"..","expires_in":N}, written here with printf, so install.sh reads it without a
# JSON parser too. HOOK_AUTH_SCOPE (default "openid profile email
# offline_access") may be set in the environment. --client-id (default mcp-gateway) sets the OAuth client id.
# The gateway URL and the issuer must be https; http is accepted only for 127.0.0.1 and localhost. The tokens are held in
# files in a private temporary directory (mode 700, files 600) and are never printed; install.sh hands them to the agent,
# and the directory is removed when the script ends.
set -eu
umask 077
GW=${1:?gateway hooks URL}; shift
GW=${GW%/}
ISSUER=; CLIENT_ID=mcp-gateway; SCOPE=${HOOK_AUTH_SCOPE:-openid profile email offline_access}
# --issuer and --client-id are ours; every other argument is install.sh's (rotated to the end of "$@").
n=$#
while [ "$n" -gt 0 ]; do
  arg=$1; shift; n=$((n - 1))
  case $arg in
    --issuer | --client-id)
      [ "$n" -gt 0 ] || { echo "install-bootstrap: $arg needs a value" >&2; exit 1; }
      if [ "$arg" = --issuer ]; then ISSUER=$1; else CLIENT_ID=$1; fi
      shift; n=$((n - 1)) ;;
    *) set -- "$@" "$arg" ;;
  esac
done
[ -n "$ISSUER" ] || { echo "install-bootstrap: --issuer <OIDC issuer URL> is required (for example https://<authentik>/application/o/mcp-gateway/)" >&2; exit 1; }
# http://127.0.0.1 or http://localhost, then nothing, a path, or :<digits> and then nothing or a path.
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
case $GW in
  *[!A-Za-z0-9._~:/%+-]*) echo "install-bootstrap: the gateway URL has a character outside [A-Za-z0-9._~:/%+-]" >&2; exit 1 ;;
esac
case $GW in
  https://*) PROTO=https ;;
  *) if is_loopback_url "$GW"; then PROTO=http; else echo "install-bootstrap: the gateway URL must be https (http only for 127.0.0.1 and localhost)" >&2; exit 1; fi ;;
esac
case $ISSUER in
  *[!A-Za-z0-9._~:/%+-]*) echo "install-bootstrap: the issuer URL has a character outside [A-Za-z0-9._~:/%+-]" >&2; exit 1 ;;
  https://*) IPROTO=https ;;
  *) if is_loopback_url "$ISSUER"; then IPROTO=http; else echo "install-bootstrap: the issuer URL must be https (http only for 127.0.0.1 and localhost)" >&2; exit 1; fi ;;
esac
case $ISSUER in */) ;; *) ISSUER=$ISSUER/ ;; esac
case $CLIENT_ID in *[!A-Za-z0-9._~:/%+@-]* | '') echo "install-bootstrap: HOOK_AUTH_CLIENT_ID has a character this script does not accept" >&2; exit 1 ;; esac
# Without --apply nothing is installed, and a login whose tokens would be thrown away is not worth asking for: say what --apply does.
apply=0
for arg in "$@"; do [ "$arg" != --apply ] || apply=1; done
if [ "$apply" = 0 ]; then
  echo "install-bootstrap: without --apply this script logs in to nothing and installs nothing."
  echo "with --apply it would: log in with Authentik at $ISSUER (device flow, client $CLIENT_ID: you open a URL and enter a code),"
  echo "fetch and verify manifest.json and install.sh from $GW/install, then run install.sh, which installs the bundle and stores the login."
  echo "re-run with --apply to do it"
  exit 0
fi
RT=$(command -v node || command -v bun) || RT=
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT; trap 'exit 130' INT; trap 'exit 143' TERM HUP

# The fallback JSON helper, written only when a server answer does not fit the strict sh readers below.
js() {
  [ -n "$RT" ] || { echo "install-bootstrap: this server answer is not in the plain form this script reads in sh; node or bun is needed to read it" >&2; exit 1; }
  if [ ! -f "$T/j.mjs" ]; then
cat >"$T/j.mjs" <<'EOF'
import { readFileSync, writeFileSync } from "node:fs";
const [cmd, ...a] = process.argv.slice(2);
const fail = (m) => { process.stderr.write(`install-bootstrap: ${m}\n`); process.exit(1); };
const TOKEN = /^[A-Za-z0-9._~+\/=-]+$/;
const readJson = (file, what) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return fail(`${what} is not JSON`); } };
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : undefined);
if (cmd === "endpoints") {
  // endpoints <discovery.json> <issuer> <proto> <device url out> <token url out>: the two endpoints of the discovery document.
  const d = obj(readJson(a[0], "the discovery document")) ?? fail("the discovery document is not an object");
  if (d.issuer !== a[1]) fail("the discovery document names another issuer");
  for (const [key, out] of [["device_authorization_endpoint", a[3]], ["token_endpoint", a[4]]]) {
    const u = d[key];
    if (typeof u !== "string" || !u.startsWith(`${a[2]}://`) || /[^A-Za-z0-9._~:\/%+?=&-]/.test(u)) fail(`the discovery document has no usable ${key}`);
    writeFileSync(out, u, { mode: 0o600 });
  }
} else if (cmd === "device") {
  // device <device response> <device code out>: prints the user code and the URL; the device code goes to a file, not to the screen.
  const d = obj(readJson(a[0], "the device authorization answer")) ?? fail("the device authorization answer is not an object");
  const text = (v) => (typeof v === "string" && /^[\x21-\x7e]+$/.test(v) ? v : undefined);
  if (typeof d.device_code !== "string" || d.device_code === "" || !text(d.user_code)) fail("the device authorization answer has no device_code or user_code");
  const uri = text(d.verification_uri_complete) ?? text(d.verification_uri) ?? fail("the device authorization answer has no verification_uri");
  writeFileSync(a[1], d.device_code, { mode: 0o600 });
  const n = (v, dflt) => (Number.isInteger(v) && v > 0 ? v : dflt);
  process.stdout.write(`user_code=${text(d.user_code)}\nverification_uri=${uri}\ninterval=${n(d.interval, 5)}\nexpires_in=${n(d.expires_in, 600)}\n`);
} else if (cmd === "poll") {
  // poll <token endpoint answer> <login file out>: prints pending | slow_down | done | denied | expired | error. Nothing from the body is printed.
  let t;
  try { t = JSON.parse(readFileSync(a[0], "utf8")); } catch { t = undefined; }
  t = obj(t);
  if (!t) { process.stdout.write("error\n"); }
  else if (typeof t.error === "string") {
    const e = t.error;
    process.stdout.write(e === "authorization_pending" ? "pending\n" : e === "slow_down" ? "slow_down\n" : e === "access_denied" ? "denied\n" : e === "expired_token" ? "expired\n" : "error\n");
  } else if (typeof t.access_token === "string" && TOKEN.test(t.access_token) && typeof t.refresh_token === "string" && t.refresh_token !== "") {
    const expires = Number.isFinite(t.expires_in) ? t.expires_in : 300;
    writeFileSync(a[1], JSON.stringify({ access_token: t.access_token, refresh_token: t.refresh_token, expires_in: expires }), { mode: 0o600 });
    process.stdout.write("done\n");
  } else process.stdout.write("error\n");
} else if (cmd === "headers") {
  // headers <login file> <curl header file>: `authorization: Bearer <access token>`. The value is never printed.
  const t = obj(readJson(a[0], "the login file")) ?? fail("the login file is not an object");
  if (typeof t.access_token !== "string" || !TOKEN.test(t.access_token)) fail("the login file has no access_token");
  writeFileSync(a[1], `authorization: Bearer ${t.access_token}\n`, { mode: 0o600 });
} else if (cmd === "sha") {
  // The sha256 that the manifest a[0] lists for the path a[1].
  let m;
  try { m = JSON.parse(readFileSync(a[0], "utf8")); } catch { fail("manifest.json is not JSON"); }
  const f = Array.isArray(m && m.files) ? m.files.find((x) => x && x.path === a[1]) : undefined;
  if (!f || typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) fail(`the manifest does not list ${a[1]}`);
  process.stdout.write(`${f.sha256}\n`);
} else fail("unknown command");
EOF
  fi
  "$RT" "$T/j.mjs" "$@"
}

# One string or number field of a flat JSON answer, read in sh: the field must occur exactly once, as `"key": "value"` with a value of
# plain characters. Prints the value; returns 1 when the field is missing, repeated, or not in that form.
jstr() { # <file> <key>
  js_n=$(tr -d '\r\n' <"$1" | tr ',' '\n' | sed -n 's|^[{ ]*"'"$2"'" *: *"\([A-Za-z0-9._~:/%+?=\&@-]*\)"[} ]*$|\1|p')
  [ -n "$js_n" ] && [ "$(printf '%s\n' "$js_n" | wc -l | tr -d ' ')" = 1 ] || return 1
  [ "$(tr -d '\r\n' <"$1" | tr ',' '\n' | grep -c "\"$2\" *:")" = 1 ] || return 1
  printf '%s' "$js_n"
}
jnum() { # <file> <key>
  jn_n=$(tr -d '\r\n' <"$1" | tr ',' '\n' | sed -n 's/^[{ ]*"'"$2"'" *: *\([0-9]\{1,9\}\)[} ]*$/\1/p')
  [ -n "$jn_n" ] && [ "$(printf '%s\n' "$jn_n" | wc -l | tr -d ' ')" = 1 ] || return 1
  printf '%s' "$jn_n"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  else openssl dgst -sha256 "$1" | sed 's/^.*= //'; fi
}
# get <relative path (may carry a query)> <out name> [-w]: with -w prints the HTTP status and never fails on it; else fails on a status >= 400.
get() {
  g_code=
  if [ "$PROTO" = http ]; then
    if [ "${3:-}" = -w ]; then
      g_code=$(curl -sS --max-redirs 0 --proto =http --noproxy '*' --connect-timeout 10 --max-time 120 -H "@$T/h" -o "$T/$2" -w '%{http_code}' "$GW/install/$1") || return 1
    else
      curl -fsS --max-redirs 0 --proto =http --noproxy '*' --connect-timeout 10 --max-time 120 -H "@$T/h" -o "$T/$2" "$GW/install/$1"
    fi
  elif [ "${3:-}" = -w ]; then
    g_code=$(curl -sS --max-redirs 0 --proto =https --connect-timeout 10 --max-time 120 -H "@$T/h" -o "$T/$2" -w '%{http_code}' "$GW/install/$1") || return 1
  else
    curl -fsS --max-redirs 0 --proto =https --connect-timeout 10 --max-time 120 -H "@$T/h" -o "$T/$2" "$GW/install/$1"
  fi
  [ -z "$g_code" ] || printf '%s' "$g_code"
}

# cu <proto> curl-args...: a request to the issuer, which can be a different host than the gateway.
cu() {
  cu_proto=$1; shift
  if [ "$cu_proto" = http ]; then
    curl -sS --max-redirs 0 --proto =http --noproxy '*' --connect-timeout 10 --max-time 60 "$@"
  else
    curl -sS --max-redirs 0 --proto =https --connect-timeout 10 --max-time 60 "$@"
  fi
}

# Login: the device flow (RFC 8628). The device code and the tokens only ever sit in files of $T.
cu "$IPROTO" -f -o "$T/disc.json" "${ISSUER}.well-known/openid-configuration" || { echo "install-bootstrap: cannot read ${ISSUER}.well-known/openid-configuration" >&2; exit 1; }
if [ "$(jstr "$T/disc.json" issuer 2>/dev/null)" = "$ISSUER" ] || [ "$(jstr "$T/disc.json" issuer 2>/dev/null)" = "${ISSUER%/}" ]; then
  DEVICE_URL=$(jstr "$T/disc.json" device_authorization_endpoint) || DEVICE_URL=
  TOKEN_URL=$(jstr "$T/disc.json" token_endpoint) || TOKEN_URL=
  case $DEVICE_URL in "$IPROTO"://*) ;; *) DEVICE_URL= ;; esac
  case $TOKEN_URL in "$IPROTO"://*) ;; *) TOKEN_URL= ;; esac
else
  DEVICE_URL=; TOKEN_URL=
fi
if [ -z "$DEVICE_URL" ] || [ -z "$TOKEN_URL" ]; then
  js endpoints "$T/disc.json" "$ISSUER" "$IPROTO" "$T/device.url" "$T/token.url"
  DEVICE_URL=$(cat "$T/device.url"); TOKEN_URL=$(cat "$T/token.url")
fi
code=$(cu "$IPROTO" -X POST --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "scope=$SCOPE" -o "$T/dev.json" -w '%{http_code}' "$DEVICE_URL") || code=000
[ "$code" = 200 ] || { echo "install-bootstrap: the device authorization request answered $code" >&2; exit 1; }
interval=5; expires=600; user_code=; verification=
device_code=$(jstr "$T/dev.json" device_code 2>/dev/null) || device_code=
user_code=$(jstr "$T/dev.json" user_code 2>/dev/null) || user_code=
verification=$(jstr "$T/dev.json" verification_uri_complete 2>/dev/null) || verification=$(jstr "$T/dev.json" verification_uri 2>/dev/null) || verification=
if [ -n "$device_code" ] && [ -n "$user_code" ] && [ -n "$verification" ]; then
  umask 077; printf '%s' "$device_code" >"$T/device_code"
  interval=$(jnum "$T/dev.json" interval 2>/dev/null) || interval=5
  expires=$(jnum "$T/dev.json" expires_in 2>/dev/null) || expires=600
  [ "$interval" -gt 0 ] || interval=5
else
  while IFS='=' read -r k v; do
    case $k in user_code) user_code=$v ;; verification_uri) verification=$v ;; interval) interval=$v ;; expires_in) expires=$v ;; esac
  done <<EOF2
$(js device "$T/dev.json" "$T/device_code")
EOF2
fi
device_code=
echo "To log in, open $verification and enter the code $user_code"
echo "Waiting for you to approve it (up to $expires s)..."
end=$(( $(date +%s) + expires ))

# poll_result: pending | slow_down | done | denied | expired | error. A token answer in the flat form is read in sh and the one-line
# login file is written with printf; anything else goes to the fallback helper.
poll_result() {
  pr_err=$(jstr "$T/tok.json" error 2>/dev/null) || pr_err=
  if [ -n "$pr_err" ]; then
    case $pr_err in
      authorization_pending) echo pending ;;
      slow_down) echo slow_down ;;
      access_denied) echo denied ;;
      expired_token) echo expired ;;
      *) echo error ;;
    esac
    return 0
  fi
  pr_at=$(jstr "$T/tok.json" access_token 2>/dev/null) || pr_at=
  pr_rt=$(jstr "$T/tok.json" refresh_token 2>/dev/null) || pr_rt=
  if [ -n "$pr_at" ] && [ -n "$pr_rt" ]; then
    case $pr_at$pr_rt in *[!A-Za-z0-9._~+/=-]*) echo error; return 0 ;; esac
    pr_ex=$(jnum "$T/tok.json" expires_in 2>/dev/null) || pr_ex=300
    printf '{"access_token":"%s","refresh_token":"%s","expires_in":%s}\n' "$pr_at" "$pr_rt" "$pr_ex" >"$T/login.json"
    echo 'done'
    return 0
  fi
  if grep -q '"access_token"' "$T/tok.json" 2>/dev/null; then
    js poll "$T/tok.json" "$T/login.json" || echo error
    [ ! -f "$T/login.json" ] || printf '\n' >>"$T/login.json"
  else
    echo error
  fi
}
while :; do
  [ "$(date +%s)" -lt "$end" ] || { echo "install-bootstrap: the login code expired" >&2; exit 1; }
  sleep "$interval"
  code=$(cu "$IPROTO" -X POST --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:device_code" --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "device_code@$T/device_code" -o "$T/tok.json" -w '%{http_code}' "$TOKEN_URL") || code=000
  case $(poll_result) in
    done) break ;;
    pending) ;;
    slow_down) interval=$((interval + 5)) ;;
    denied) echo "install-bootstrap: the login was denied" >&2; exit 1 ;;
    expired) echo "install-bootstrap: the login code expired" >&2; exit 1 ;;
    *) echo "install-bootstrap: the token endpoint answered $code without a usable login (is offline_access allowed?)" >&2; exit 1 ;;
  esac
done
rm -f "${T:?}"/device_code "${T:?}"/tok.json "${T:?}"/dev.json
echo "logged in"

# The download header comes from the one-line login file (the exact form written above); the helper only reads other layouts.
login=$(cat "$T/login.json")
case $login in
  '{"access_token":"'*'","refresh_token":"'*) token=${login#'{"access_token":"'}; token=${token%%'"'*} ;;
  *) token= ;;
esac
case $token in
  '' | *[!A-Za-z0-9._~+/=-]*) js headers "$T/login.json" "$T/h" ;;
  *) printf 'authorization: Bearer %s\n' "$token" >"$T/h" ;;
esac
token=; login=

# Platform for the manifest: install.sh asks again, with the harness versions, for the files it needs.
os=$(uname -s | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '_'); arch=$(uname -m | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '_')
case $arch in x86_64 | amd64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; esac
status=$(get "manifest.txt?os=$os&arch=$arch" manifest.txt -w) || status=000
want=
if [ "$status" = 200 ]; then
  # The line `file <sha256> <size> install.sh`, exactly.
  want=$(sed -n 's/^file \([0-9a-f]\{64\}\) [0-9]\{1,12\} install\.sh$/\1/p' "$T/manifest.txt")
  if [ -z "$want" ] || [ "$(printf '%s\n' "$want" | wc -l | tr -d ' ')" != 1 ]; then echo "install-bootstrap: the manifest does not list install.sh" >&2; exit 1; fi
else
  get manifest.json manifest.json >/dev/null || { echo "install-bootstrap: cannot fetch $GW/install/manifest.json" >&2; exit 1; }
  want=$(js sha "$T/manifest.json" install.sh)
fi
get install.sh install.sh >/dev/null || { echo "install-bootstrap: cannot fetch $GW/install/install.sh" >&2; exit 1; }
rm -f "${T:?}"/h
[ "$(sha256_of "$T/install.sh")" = "$want" ] || { echo "install-bootstrap: install.sh does not match the manifest sha256" >&2; exit 1; }
# install.sh asks for the token again with the login file; the header file is gone, so it makes its own from that file.
# Not exec: the temporary directory (and the login file, if install.sh could not store it) is removed when this script ends.
rc=0
sh "$T/install.sh" --url "$GW" --issuer "$ISSUER" --client-id "$CLIENT_ID" --login-file "$T/login.json" "$@" || rc=$?
exit "$rc"
