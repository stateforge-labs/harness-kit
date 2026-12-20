import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { emitter } from "../agent/emitter.ts";
import { portOwner, readTcpTables } from "../agent/listener.ts";

// The JSON work of install.sh, as commands: `harness-hooks install-helper <command> ...` (the binary) or `<node|bun> helper.mjs <command> ...`
// (the runtime path). Output goes to stdout only where the command says so; a token or the relay key is never printed.

const NAME = "harness-hooks";
const PLUGIN_KEY = "harness-hooks@harness-hooks";
const PLUGIN_DIR = "harness-hooks";
const SEGMENT = /^[A-Za-z0-9._@+-]+$/;
const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const RELAY_KEY = /^[0-9a-f]{64}$/;
const HARNESS_NAME = /^[a-z0-9-]{1,32}$/;
const EVENT_NAME = /^[A-Za-z]{1,40}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const HEADER_SUFFIX = /^[a-z0-9-]{1,40}$/;
const SAFE_PATH = /^[A-Za-z0-9._@+/-]+$/;
const GROUP_OTHER_BITS = 0o077;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const SOCKET_NAME = "agent.sock";
const START_LOCK = "start.lock";
const AGENT_DEADLINE_MS = 15_000;
const LOCK_STALE_MS = 10_000;
const AGENT_STOP_WAIT_MS = 30_000;
const POLL_MS = 50;
const SOCKET_PROBE_MS = 2_000;
const REPLY_LIMIT = 16_384;
const EXIT_NOT_LOGGED_IN = 3;
const HOOK_TIMEOUT_S = 10;
const HTTP_HOOK_TIMEOUT_S = 5;
const LOOPBACK = "127.0.0.1";
const KEY_HEADER = "x-harness-hooks-key";
const KEY_BYTES = 32;
const PORT_MIN = 1024;
const PORT_MAX = 65_535;
const PORT_TRIES_DEFAULT = 64;
const PLUGIN_VERSION_HASH_CHARS = 12;
const STATE_PLACEHOLDER = "@STATE@";
const UNIT_PREFIX = /^[a-z0-9][a-z0-9-]{0,40}$/;
const LAUNCHD_LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,80}$/;
const DEFAULT_UNIT_PREFIX = "harness-hooks";
const DEFAULT_LAUNCHD_LABEL = "dev.harness-hooks.agent";
const SOCKET_MODE_DECIMAL = 384;
const Transport = { Http: "http", Aot: "aot", Shim: "shim" } as const;

class HelperError extends Error {
  constructor(message: string, readonly code = 1) {
    super(message);
  }
}
const fail = (message: string): never => {
  throw new HelperError(message);
};
const out = (text: string): void => void process.stdout.write(`${text}\n`);

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const uid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function readJson(file: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fail(`${what} is not JSON`);
  }
}

function writeHeader(outFile: string, token: string): void {
  const fd = openSync(outFile, "w", FILE_MODE);
  try {
    writeFileSync(fd, `authorization: Bearer ${token}\n`);
  } finally {
    closeSync(fd);
  }
  chmodSync(outFile, FILE_MODE);
}

function desired(marketplace: string): { extraKnownMarketplaces: Json; enabledPlugins: Json } {
  return {
    extraKnownMarketplaces: { [NAME]: { source: { source: "directory", path: marketplace } } },
    enabledPlugins: { [PLUGIN_KEY]: true },
  };
}

function manifest(file: string): void {
  const m = readJson(file, "manifest.json");
  if (!isObject(m) || m.schema !== 1) fail("manifest schema is not 1");
  const doc = m as Json;
  if (doc.name !== NAME) fail(`manifest name is not ${NAME}`);
  if (!Number.isSafeInteger(doc.serial) || (doc.serial as number) < 0) fail("manifest serial is not a non-negative integer");
  if (typeof doc.version !== "string" || !/^[0-9A-Za-z.+-]+$/.test(doc.version)) fail("manifest version is invalid");
  if (!Array.isArray(doc.files) || doc.files.length === 0) fail("manifest lists no files");
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const f of doc.files as unknown[]) {
    const p = isObject(f) ? f.path : undefined;
    if (typeof p !== "string" || p === "" || p.startsWith("/")) fail("manifest has an invalid path");
    for (const seg of (p as string).split("/")) if (seg === "." || seg === ".." || !SEGMENT.test(seg)) fail(`manifest path is not accepted: ${p}`);
    if (p === "manifest.json") fail("manifest lists itself");
    if (seen.has(p as string)) fail(`manifest lists a path twice: ${p}`);
    seen.add(p as string);
    const entry = f as Json;
    if (typeof entry.sha256 !== "string" || !SHA256.test(entry.sha256)) fail(`manifest sha256 is invalid for ${p}`);
    if (!Number.isSafeInteger(entry.size) || (entry.size as number) < 0) fail(`manifest size is invalid for ${p}`);
    lines.push(`file ${entry.sha256} ${entry.size} ${p}`);
  }
  out(`serial ${doc.serial}`);
  out(`version ${doc.version}`);
  for (const l of lines) out(l);
}

// login-headers <login file> <out file>: the curl header file (0600) for the access token of a bootstrap's login file. Never prints a value.
function loginHeaders(file: string, outFile: string): void {
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return fail("the login file does not exist");
  }
  if (!st.isFile() || (uid() !== undefined && st.uid !== uid()) || (st.mode & GROUP_OTHER_BITS) !== 0) fail("the login file must be a regular file of yours with mode 600");
  const t = readJson(file, "the login file");
  if (!isObject(t) || typeof t.access_token !== "string" || !TOKEN_CHARS.test(t.access_token)) fail("the login file has no access_token");
  writeHeader(outFile, (t as Json).access_token as string);
}

interface Reply {
  status: "reply" | "late" | "down" | "broken";
  value?: Json;
}

function ask(sock: string, request: unknown, deadline: number): Promise<Reply> {
  return new Promise((resolve) => {
    const left = deadline - Date.now();
    if (left <= 0) return resolve({ status: "late" });
    let connected = false;
    let done = false;
    let buf = "";
    const c = createConnection(sock);
    const end = (r: Reply): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      c.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => end({ status: "late" }), left);
    c.setEncoding("utf8");
    c.on("connect", () => {
      connected = true;
      c.write(`${JSON.stringify(request)}\n`);
    });
    c.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0 && buf.length < REPLY_LIMIT) return;
      try {
        end({ status: "reply", value: JSON.parse(buf.slice(0, nl < 0 ? undefined : nl)) as Json });
      } catch {
        end({ status: "broken" });
      }
    });
    c.on("error", () => end({ status: connected ? "broken" : "down" }));
    c.on("close", () => end({ status: connected ? "broken" : "down" }));
  });
}

function socketDirOk(dir: string): boolean {
  try {
    mkdirSync(dir, { mode: DIR_MODE });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  const st = lstatSync(dir);
  return st.isDirectory() && (uid() === undefined || st.uid === uid()) && (st.mode & GROUP_OTHER_BITS) === 0;
}

// agent-headers <socket dir> <out file> <starter> <runtime>: asks the login agent for the access token (starting it when it is not running)
// and writes the curl header file (0600). The starter is the binary (runtime empty: it is run as `<starter> agent`) or the sh wrapper (run
// with the runtime in HOOK_RUNTIME). Never prints a value. Exit 3: not logged in.
async function agentHeaders(dir: string, outFile: string, starter: string, runtime: string): Promise<void> {
  const sock = join(dir, SOCKET_NAME);
  const deadline = Date.now() + AGENT_DEADLINE_MS;
  if (!socketDirOk(dir)) fail(`the agent socket directory is not yours or is open to others: ${dir}`);
  let r = await ask(sock, { op: "token" }, deadline);
  if (r.status === "down" && starter && existsSync(starter)) {
    const lock = join(dir, START_LOCK);
    let mine = false;
    try {
      mkdirSync(lock, { mode: DIR_MODE });
      mine = true;
    } catch {
      // A stale lock is taken over with one rename (only one racer moves it); what was moved must itself be stale.
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          const grave = `${lock}.stale-${process.pid}`;
          renameSync(lock, grave);
          if (Date.now() - statSync(grave).mtimeMs > LOCK_STALE_MS) {
            rmSync(grave, { recursive: true, force: true });
            mkdirSync(lock, { mode: DIR_MODE });
            mine = true;
          } else {
            try {
              renameSync(grave, lock);
            } catch {
              rmSync(grave, { recursive: true, force: true });
            }
          }
        }
      } catch {}
    }
    try {
      if (mine) {
        const [command, args, env] = runtime ? ["sh", [starter, "agent"], { ...process.env, HOOK_RUNTIME: runtime }] as const : [starter, ["agent"], process.env] as const;
        const child = spawn(command, args, { detached: true, stdio: "ignore", env });
        emitter(child).on("error", () => {});
        child.unref();
      }
      for (;;) {
        r = await ask(sock, { op: "token" }, deadline);
        if (r.status !== "down" || Date.now() >= deadline) break;
        await sleep(POLL_MS);
      }
    } finally {
      if (mine) rmSync(lock, { recursive: true, force: true });
    }
  }
  const v = r.status === "reply" ? r.value : undefined;
  const bearer = v && typeof v.authorization === "string" ? v.authorization : "";
  if (!v || v.ok !== true || !bearer.startsWith("Bearer ") || !TOKEN_CHARS.test(bearer.slice(7))) {
    const why = v && typeof v.reason === "string" ? ` (${v.reason})` : r.status === "reply" ? "" : " (the login agent did not answer)";
    throw new HelperError(`not logged in${why}`, EXIT_NOT_LOGGED_IN);
  }
  writeHeader(outFile, bearer.slice(7));
}

const socketUp = (sock: string): Promise<boolean> =>
  new Promise((resolve) => {
    const c = createConnection(sock);
    const timer = setTimeout(() => (c.destroy(), resolve(true)), SOCKET_PROBE_MS);
    c.on("connect", () => (clearTimeout(timer), c.destroy(), resolve(true)));
    c.on("error", () => (clearTimeout(timer), resolve(false)));
  });

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

// agent-stop <socket dir>: tells a running login agent to stop and waits (up to 30 s) until that process has exited, by the pid in its reply.
// A connect proves nothing under socket activation (it always succeeds and starts the service again), so only an agent that sends no pid
// is waited for by connecting. Never fails and never prints. The next hook starts an agent from the bundle that is current then.
async function agentStop(dir: string): Promise<void> {
  const sock = join(dir, SOCKET_NAME);
  const reply = await new Promise<string>((resolve) => {
    let text = "";
    const c = createConnection(sock);
    const timer = setTimeout(() => (c.destroy(), resolve(text)), AGENT_STOP_WAIT_MS);
    c.on("connect", () => c.write('{"op":"stop"}\n'));
    c.on("data", (chunk) => (text += chunk.toString("utf8")));
    c.on("close", () => (clearTimeout(timer), resolve(text)));
    c.on("error", () => (clearTimeout(timer), resolve("")));
  });
  if (reply === "") return;
  let pid: unknown;
  try {
    pid = (JSON.parse(reply.split("\n")[0] ?? "") as { pid?: unknown }).pid;
  } catch {
    pid = undefined;
  }
  const end = Date.now() + AGENT_STOP_WAIT_MS;
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 1) {
    while (Date.now() < end && pidAlive(pid)) await sleep(POLL_MS);
    if (pidAlive(pid)) process.stderr.write("the agent did not exit in time\n");
    return;
  }
  while (Date.now() < end && (await socketUp(sock))) await sleep(POLL_MS);
}

// claude-merge <settings.json> <marketplace path> [<earlier marketplace path>]: wrote | unchanged | differs. An entry that is exactly what an
// earlier install wrote for <earlier marketplace path> (before G13: the bundle's own marketplace) is moved to the new path.
function claudeMerge(file: string, marketplace: string, earlier?: string): void {
  const want = desired(marketplace);
  let cur: Json = {};
  let mode = FILE_MODE;
  if (existsSync(file)) {
    mode = lstatSync(file).mode & 0o777;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return out("differs");
    }
    if (!isObject(parsed)) return out("differs");
    cur = parsed;
  }
  const mk = cur.extraKnownMarketplaces;
  const ep = cur.enabledPlugins;
  for (const x of [mk, ep]) if (x !== undefined && !isObject(x)) return out("differs");
  const hasM = mk !== undefined && Object.hasOwn(mk as Json, NAME);
  const hasP = ep !== undefined && Object.hasOwn(ep as Json, PLUGIN_KEY);
  if (hasM || hasP) {
    const entryIs = (path: string): boolean => hasM && hasP && JSON.stringify((mk as Json)[NAME]) === JSON.stringify(desired(path).extraKnownMarketplaces[NAME]) && (ep as Json)[PLUGIN_KEY] === true;
    if (entryIs(marketplace)) return out("unchanged");
    if (!earlier || !entryIs(earlier)) return out("differs");
  }
  const next = { ...cur, extraKnownMarketplaces: { ...(mk as Json | undefined), ...want.extraKnownMarketplaces }, enabledPlugins: { ...(ep as Json | undefined), ...want.enabledPlugins } };
  const tmp = join(dirname(file), `.settings.json.tmp.${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
  out("wrote");
}

// plugin-versions <installed_plugins.json>: the versions recorded for the plugin, one per line (exit 2 when the file is unreadable)
function pluginVersions(file: string): number {
  let d: unknown;
  try {
    d = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return 2;
  }
  const e = isObject(d) && isObject(d.plugins) ? (d.plugins as Json)[PLUGIN_KEY] : undefined;
  for (const x of Array.isArray(e) ? e : e ? [e] : []) if (isObject(x) && typeof x.version === "string") out(x.version);
  return 0;
}

// ---- C6 rendering

/** The `choice <harness> <Event> <transport> <row>` lines of the text manifest, for one harness: Event -> transport. */
function choicesFor(file: string, harness: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [kind, h, event, transport] = line.split(" ");
    if (kind === "choice" && h === harness && event && EVENT_NAME.test(event) && transport) map.set(event, transport);
  }
  return map;
}

/** `ENG_PROJECT=project,ENG_AGENT_ROLE=role` -> [{ env: "ENG_PROJECT", header: "x-hook-project" }, ...] */
function claimHeaders(spec: string): { env: string; header: string }[] {
  const claims: { env: string; header: string }[] = [];
  for (const pair of spec.split(",").filter((p) => p !== "")) {
    const [env, suffix, ...extra] = pair.split("=");
    if (!env || !suffix || extra.length > 0 || !ENV_NAME.test(env) || !HEADER_SUFFIX.test(suffix)) fail(`the claim headers spec is not accepted: ${pair}`);
    claims.push({ env: env as string, header: `x-hook-${suffix}` });
  }
  return claims;
}

function validPort(text: string): number {
  const n = /^[0-9]{1,5}$/.test(text) ? Number(text) : 0;
  return n >= PORT_MIN && n <= PORT_MAX ? n : fail(`the port ${text} is not in ${PORT_MIN}-${PORT_MAX}`);
}

function readRelayKey(file: string): string {
  const text = readFileSync(file, "utf8").trim();
  return RELAY_KEY.test(text) ? text : fail(`${file} does not hold a relay key`);
}

function replaceHandlers(hooks: Json, make: (event: string, transport: string) => Json | undefined, transports: Map<string, string>): Json {
  const next: Json = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const transport = transports.get(event) ?? Transport.Shim;
    const handler = make(event, transport);
    next[event] = !handler || !Array.isArray(groups) ? groups : groups.map((g) => (isObject(g) ? { ...g, hooks: [handler] } : g));
  }
  return next;
}

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true, mode: DIR_MODE });
  chmodSync(to, DIR_MODE);
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else if (entry.isFile()) {
      cpSync(source, target);
      chmodSync(target, FILE_MODE);
    }
  }
}

function sameTree(a: string, b: string): boolean {
  const names = (dir: string): string[] => readdirSync(dir).sort();
  const left = names(a);
  if (left.join("\0") !== names(b).join("\0")) return false;
  for (const name of left) {
    const x = join(a, name);
    const y = join(b, name);
    const sx = lstatSync(x);
    const sy = lstatSync(y);
    if (sx.isDirectory() !== sy.isDirectory()) return false;
    if (sx.isDirectory() ? !sameTree(x, y) : !readFileSync(x).equals(readFileSync(y))) return false;
  }
  return true;
}

// claude-render <template dir> <out dir> <state dir> <bundle version> <choices file> <relay port|-> <relay key file|-> <claim headers spec>
// Builds the per-user Claude marketplace (dir 0700, files 0600): the template, with hooks/hooks.json per chosen transport and the plugin version
// `<bundle version>-<first 12 hex of the sha256 of hooks.json>`. Prints that plugin version. The relay key goes into the file, never to stdout.
function claudeRender(argv: string[]): void {
  const [template, outDir, state, bundleVersion, choicesFile, port, keyFile, spec] = argv;
  if (!template || !outDir || !state || !bundleVersion || !choicesFile || !port || !keyFile || spec === undefined) fail("claude-render needs 8 arguments");
  const hooksFile = join(template as string, PLUGIN_DIR, "hooks", "hooks.json");
  const pluginFile = join(template as string, PLUGIN_DIR, ".claude-plugin", "plugin.json");
  const hooksDoc = readJson(hooksFile, "the template hooks.json");
  const pluginDoc = readJson(pluginFile, "the template plugin.json");
  if (!isObject(hooksDoc) || !isObject(hooksDoc.hooks) || !isObject(pluginDoc)) return fail("the template is not a plugin");
  const transports = choicesFor(choicesFile as string, "claude");
  const claims = claimHeaders(spec as string);
  const noHttp = keyFile === "-";
  const make = (event: string, chosen: string): Json | undefined => {
    // No relay key means no proof that the loopback port is ours (F1): an `http` choice becomes the binary, whatever the manifest says.
    const transport = chosen === Transport.Http && noHttp ? Transport.Aot : chosen;
    if (!EVENT_NAME.test(event)) return fail(`the template has an event this script does not accept: ${event}`);
    // Exec form (`args`): Claude Code spawns the binary itself, without `sh -c` (the shell costs time on every hook).
    if (transport === Transport.Aot) return { type: "command", command: `${state}/current/bin/${NAME}`, args: ["hook", "claude", event], timeout: HOOK_TIMEOUT_S };
    if (transport !== Transport.Http) return undefined;
    const headers: Json = { [KEY_HEADER]: readRelayKey(keyFile as string) };
    for (const c of claims) headers[c.header] = `$${c.env}`;
    return { type: "http", url: `http://${LOOPBACK}:${validPort(port as string)}/hook/claude`, timeout: HTTP_HOOK_TIMEOUT_S, headers, allowedEnvVars: claims.map((c) => c.env) };
  };
  const hooksText = `${JSON.stringify({ ...hooksDoc, hooks: replaceHandlers(hooksDoc.hooks as Json, make, transports) }, null, 2)}\n`;
  const version = `${bundleVersion}-${sha256(hooksText).slice(0, PLUGIN_VERSION_HASH_CHARS)}`;
  const pluginText = `${JSON.stringify({ ...pluginDoc, version }, null, 2)}\n`;
  // Built beside the target and moved in, so a reader never sees a half-written marketplace.
  // The tree is built in the temporary directory first and compared, so a run that changes nothing touches nothing.
  removeStaleRenders(outDir as string);
  const fresh = mkdtempSync(join(tmpdir(), "harness-hooks-render-"));
  const next = `${outDir}.new.${process.pid}`;
  const old = `${outDir}.old.${process.pid}`;
  copyTree(template as string, fresh);
  writeFileSync(join(fresh, PLUGIN_DIR, "hooks", "hooks.json"), hooksText, { mode: FILE_MODE });
  writeFileSync(join(fresh, PLUGIN_DIR, ".claude-plugin", "plugin.json"), pluginText, { mode: FILE_MODE });
  try {
    if (existsSync(outDir as string) && sameTree(fresh, outDir as string)) return out(version);
    mkdirSync(dirname(outDir as string), { recursive: true, mode: DIR_MODE });
    copyTree(fresh, next);
    if (existsSync(outDir as string)) renameSync(outDir as string, old);
    renameSync(next, outDir as string);
    rmSync(old, { recursive: true, force: true });
    out(version);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}

// A render that died between its renames leaves `<out>.new.<pid>` (it holds the relay key) or `<out>.old.<pid>`: removed when that pid is gone.
function removeStaleRenders(outDir: string): void {
  const dir = dirname(outDir);
  if (!existsSync(dir)) return;
  const base = basename(outDir);
  for (const name of readdirSync(dir)) {
    const match = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(new|old)\\.([0-9]{1,10})$`).exec(name);
    if (match === null || Number(match[2]) === process.pid) continue;
    try {
      process.kill(Number(match[2]), 0);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") continue;
    }
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}

// codex-render <template> <out file> <state dir> <choices file>: the Codex hooks.json, `aot` events run the binary, the others keep the template's command.
function codexRender(argv: string[]): void {
  const [template, outFile, state, choicesFile] = argv;
  if (!template || !outFile || !state || !choicesFile) fail("codex-render needs 4 arguments");
  const text = readFileSync(template as string, "utf8").replaceAll(STATE_PLACEHOLDER, state as string);
  const transports = choicesFor(choicesFile as string, "codex");
  if (![...transports.values()].includes(Transport.Aot)) {
    writeFileSync(outFile as string, text, { mode: FILE_MODE });
    return;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return fail("the template hooks is not JSON");
  }
  if (!isObject(doc) || !isObject(doc.hooks)) return fail("the template has no hooks");
  const make = (event: string, transport: string): Json | undefined => (transport === Transport.Aot ? { type: "command", command: `${state}/current/bin/${NAME} hook codex ${event}` } : undefined);
  writeFileSync(outFile as string, `${JSON.stringify({ ...doc, hooks: replaceHandlers(doc.hooks as Json, make, transports) }, null, 2)}\n`, { mode: FILE_MODE });
}

// relay-key <file>: makes the relay key (32 random bytes as 64 lowercase hex and a newline, mode 0600) when the file is missing; keeps a valid one.
// The key is written to a temp file in the same directory and linked to its name, so a reader (or a crash) never meets a half-written key;
// an empty file (left by an older run) is made again. Prints `created` or `kept`, never the key.
function relayKey(file: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: DIR_MODE });
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing !== undefined && existing.isFile() && existing.size === 0 && (uid() === undefined || existing.uid === uid())) rmSync(file, { force: true });
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    rmSync(tmp, { force: true });
    writeFileSync(tmp, `${randomBytes(KEY_BYTES).toString("hex")}\n`, { mode: FILE_MODE, flag: "wx" });
    chmodSync(tmp, FILE_MODE);
    try {
      linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return fail(`cannot create ${file}`);
      const st = lstatSync(file);
      if (!st.isFile() || (uid() !== undefined && st.uid !== uid()) || (st.mode & GROUP_OTHER_BITS) !== 0) return fail(`${file} must be a regular file of yours with mode 600`);
      readRelayKey(file);
      return out("kept");
    }
    out("created");
  } finally {
    rmSync(tmp, { force: true });
  }
}

const portFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = createServer();
    emitter(s).on("error", () => resolve(false));
    s.listen(port, LOOPBACK, () => s.close(() => resolve(true)));
  });

// free-port <first> [<tries>]: the first port from <first> upward that can be bound on 127.0.0.1.
async function freePort(first: string, tries: string | undefined): Promise<void> {
  const start = validPort(first);
  const count = tries === undefined ? PORT_TRIES_DEFAULT : Number(tries);
  if (!Number.isInteger(count) || count < 1) fail("free-port tries must be a positive integer");
  for (let port = start; port < start + count && port <= PORT_MAX; port++) {
    if (await portFree(port)) return out(String(port));
  }
  fail(`no free port in ${start}-${Math.min(start + count - 1, PORT_MAX)}`);
}

// port-owner <port>: `none` when nobody listens on 127.0.0.1:<port>, `self` when only this user does, `other` when another uid does
// (Linux: the TCP tables; elsewhere `none`).
async function portOwnerCommand(port: string): Promise<void> {
  const tables = process.platform === "linux" ? await readTcpTables() : [];
  // No readable table is no answer (an `none` would be taken as "nobody listens"): the caller treats it as no proof.
  if (process.platform === "linux" && tables.every((table) => table === "")) return fail("port-owner: cannot read the TCP tables");
  out(portOwner(tables, validPort(port)));
}

// units-render <state> <binary> <port|-> <out dir> [<unit prefix>]: the systemd user units (contract C10), files 0600, in <out dir> (made 0700).
// Without a relay port there is no relay socket unit.
function unitsRender(a: string[]): void {
  const [state, binary, port, outDir, prefix = DEFAULT_UNIT_PREFIX] = a;
  if (!state || !binary || !port || !outDir) return fail("units-render needs <state> <binary> <port|-> <out dir>");
  if (!UNIT_PREFIX.test(prefix)) return fail("units-render: bad unit prefix");
  for (const p of [state, binary]) if (!SAFE_PATH.test(p) || !p.startsWith("/")) return fail("units-render: the paths must be absolute and plain");
  const relay = port === "-" ? undefined : validPort(port);
  const service = `${prefix}-agent.service`;
  const socketUnit = (description: string, listen: string, extra: string[]): string =>
    ["[Unit]", `Description=${description}`, "", "[Socket]", `ListenStream=${listen}`, ...extra, `Service=${service}`, "", "[Install]", "WantedBy=sockets.target", ""].join("\n");
  const files: Record<string, string> = {
    [`${prefix}-agent.socket`]: socketUnit("harness-hooks agent socket", `%t/${prefix}/${SOCKET_NAME}`, ["SocketMode=0600", "DirectoryMode=0700", "FileDescriptorName=agent"]),
    [service]: ["[Unit]", "Description=harness-hooks agent (holds the login, relays hooks)", "", "[Service]", `ExecStart=${binary} agent`, ""].join("\n"),
    // Not the agent service itself: that one is started by every first connection and must always refresh. This one only decides, at user-manager start.
    [`${prefix}-warm.service`]: ["[Unit]", "Description=harness-hooks: wake the agent at start-up when it was used lately", "After=sockets.target", "", "[Service]", "Type=oneshot", `ExecStart=${binary} warm`, "", "[Install]", "WantedBy=default.target", ""].join("\n"),
  };
  if (relay !== undefined) files[`${prefix}-relay.socket`] = socketUnit("harness-hooks relay socket (loopback)", `${LOOPBACK}:${relay}`, ["FileDescriptorName=relay"]);
  mkdirSync(outDir, { recursive: true, mode: DIR_MODE });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(outDir, name), body, { mode: FILE_MODE });
    chmodSync(join(outDir, name), FILE_MODE);
  }
}

const xml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// launchd-render <binary> <port|-> <socket path> <out file> [<label>]: the launchd agent plist (contract C10): no RunAtLoad, no KeepAlive.
function launchdRender(a: string[]): void {
  const [binary, port, socketPath, outFile, label = DEFAULT_LAUNCHD_LABEL] = a;
  if (!binary || !port || !socketPath || !outFile) return fail("launchd-render needs <binary> <port|-> <socket path> <out file>");
  if (!LAUNCHD_LABEL.test(label)) return fail("launchd-render: bad label");
  for (const p of [binary, socketPath]) if (!SAFE_PATH.test(p) || !p.startsWith("/")) return fail("launchd-render: the paths must be absolute and plain");
  const relay = port === "-" ? undefined : validPort(port);
  const str = (indent: string, key: string, value: string): string[] => [`${indent}<key>${key}</key>`, `${indent}<string>${xml(value)}</string>`];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    ...str("  ", "Label", label),
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xml(binary)}</string>`,
    "    <string>agent</string>",
    "  </array>",
    "  <key>Sockets</key>",
    "  <dict>",
    "    <key>Agent</key>",
    "    <dict>",
    ...str("      ", "SockPathName", socketPath),
    "      <key>SockPathMode</key>",
    `      <integer>${SOCKET_MODE_DECIMAL}</integer>`,
    "    </dict>",
    ...(relay === undefined ? [] : ["    <key>Relay</key>", "    <dict>", ...str("      ", "SockNodeName", LOOPBACK), ...str("      ", "SockServiceName", String(relay)), "    </dict>"]),
    "  </dict>",
    "</dict>",
    "</plist>",
    "",
  ];
  writeFileSync(outFile, lines.join("\n"), { mode: FILE_MODE });
  chmodSync(outFile, FILE_MODE);
}

// claude-unmerge <settings.json> <marketplace path> <earlier marketplace path|-> [check]: removed | unchanged | differs. Removes the two keys only
// when they are exactly what claude-merge wrote (for either path); anything else is left. With `check` nothing is written.
function claudeUnmerge(file: string, marketplace: string, earlier: string | undefined, dry: boolean): void {
  if (!existsSync(file)) return out("unchanged");
  let cur: unknown;
  try {
    cur = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return out("differs");
  }
  if (!isObject(cur)) return out("differs");
  const mk = cur.extraKnownMarketplaces;
  const ep = cur.enabledPlugins;
  for (const x of [mk, ep]) if (x !== undefined && !isObject(x)) return out("differs");
  const hasM = mk !== undefined && Object.hasOwn(mk as Json, NAME);
  const hasP = ep !== undefined && Object.hasOwn(ep as Json, PLUGIN_KEY);
  if (!hasM && !hasP) return out("unchanged");
  const entryIs = (path: string): boolean => hasM && hasP && JSON.stringify((mk as Json)[NAME]) === JSON.stringify(desired(path).extraKnownMarketplaces[NAME]) && (ep as Json)[PLUGIN_KEY] === true;
  if (!entryIs(marketplace) && !(earlier && entryIs(earlier))) return out("differs");
  const { [NAME]: _m, ...mkRest } = mk as Json;
  const { [PLUGIN_KEY]: _p, ...epRest } = ep as Json;
  const { extraKnownMarketplaces: _a, enabledPlugins: _b, ...rest } = cur;
  const next: Json = { ...rest, ...(Object.keys(mkRest).length > 0 ? { extraKnownMarketplaces: mkRest } : {}), ...(Object.keys(epRest).length > 0 ? { enabledPlugins: epRest } : {}) };
  if (dry) return out("removed");
  const mode = lstatSync(file).mode & 0o777;
  const tmp = join(dirname(file), `.settings.json.tmp.${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
  out("removed");
}

export async function runInstallHelper(argv: string[]): Promise<number> {
  const [cmd, ...a] = argv;
  try {
    switch (cmd) {
      case "manifest": manifest(a[0] ?? ""); break;
      case "login-headers": loginHeaders(a[0] ?? "", a[1] ?? ""); break;
      case "agent-headers": await agentHeaders(a[0] ?? "", a[1] ?? "", a[2] ?? "", a[3] ?? ""); break;
      case "agent-stop": await agentStop(a[0] ?? ""); break;
      case "claude-block": out(JSON.stringify(desired(a[0] ?? ""), null, 2)); break;
      case "claude-merge": claudeMerge(a[0] ?? "", a[1] ?? "", a[2]); break;
      case "plugin-versions": return pluginVersions(a[0] ?? "");
      case "claude-render": claudeRender(a); break;
      case "codex-render": codexRender(a); break;
      case "relay-key": relayKey(a[0] ?? ""); break;
      case "units-render": unitsRender(a); break;
      case "launchd-render": launchdRender(a); break;
      case "claude-unmerge": claudeUnmerge(a[0] ?? "", a[1] ?? "", a[2] === "-" ? undefined : a[2], a[3] === "check"); break;
      case "port-owner": await portOwnerCommand(a[0] ?? ""); break;
      case "free-port": await freePort(a[0] ?? "", a[1]); break;
      default: fail("unknown install-helper command");
    }
    return 0;
  } catch (error) {
    if (error instanceof HelperError) {
      process.stderr.write(`${error.message}\n`);
      return error.code;
    }
    process.stderr.write(`install-helper: ${(error as Error).message}\n`);
    return 1;
  }
}
