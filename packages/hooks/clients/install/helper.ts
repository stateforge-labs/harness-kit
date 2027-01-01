import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, cpSync, fchmodSync, fsyncSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { mergeAntigravityHooksFile, planAntigravityHooksFile, type AntigravityNamedHookSpec } from "../../src/adapters/antigravity/install.ts";
import { AntigravityHook } from "../../src/adapters/antigravity/names.ts";
import { ANTIGRAVITY_EVENTS } from "../../src/capabilities/constants.ts";
import { EnvDefault } from "../../src/env.ts";
import { emitter } from "../agent/emitter.ts";

// The JSON work of install.sh, as commands: `harness-hooks install-helper <command> ...` (the binary) or `<node|bun> helper.mjs <command> ...`
// (the runtime path). Output goes to stdout only where the command says so; a token is never printed.

const NAME = "harness-hooks";
const PLUGIN_KEY = "harness-hooks@harness-hooks";
const PLUGIN_DIR = "harness-hooks";
const SEGMENT = /^[A-Za-z0-9._@+-]+$/;
const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const HARNESSES = ["claude", "codex", "opencode", "antigravity"];
const HARNESS_NAME = /^[a-z0-9-]{1,32}$/;
const EVENT_NAME = /^[A-Za-z]{1,40}$/;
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
const PLUGIN_VERSION_HASH_CHARS = 12;
const STATE_PLACEHOLDER = "@STATE@";
const UNIT_PREFIX = /^[a-z0-9][a-z0-9-]{0,40}$/;
const LAUNCHD_LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,80}$/;
const DEFAULT_UNIT_PREFIX = "harness-hooks";
const DEFAULT_LAUNCHD_LABEL = "dev.harness-hooks.agent";
const SOCKET_MODE_DECIMAL = 384;
const Transport = { Aot: "aot", Shim: "shim" } as const;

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

/**
 * Copies `file` to `<file>.harness-hooks-backup.<epoch ms>` before the installer changes it (the original bytes and mode, a name that is never reused: O_EXCL),
 * says so on stdout (`backup <path>`) and returns the path.
 */
// Durability: a file this helper writes is fsynced before the close (or the rename) and its directory after the rename. A sync that fails is said,
// never passed over: the write may still be in the page cache only. HOOK_TEST_SEAMS=1 and HOOK_TEST_FSYNC_FAIL=1 make every sync fail (a test seam).
const unconfirmed = (file: string): void => void process.stderr.write(`harness-hooks: could not confirm the write of ${file} to disk\n`);
function syncFile(fd: number, file: string): void {
  try {
    if (process.env.HOOK_TEST_SEAMS === "1" && process.env.HOOK_TEST_FSYNC_FAIL === "1") throw new Error("seam: fsync fails");
    fsyncSync(fd);
  } catch {
    unconfirmed(file);
  }
}
function syncDirectory(dir: string, file: string): void {
  try {
    if (process.env.HOOK_TEST_SEAMS === "1" && process.env.HOOK_TEST_FSYNC_FAIL === "1") throw new Error("seam: fsync fails");
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    unconfirmed(file);
  }
}

function backupBeforeChange(file: string): string {
  const mode = statSync(file).mode & 0o777;
  const backup = `${file}.harness-hooks-backup.${Date.now()}.${randomBytes(3).toString("hex")}`;
  const fd = openSync(backup, "wx", mode);
  try {
    writeFileSync(fd, readFileSync(file));
    fchmodSync(fd, mode);
    syncFile(fd, backup);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dirname(backup), backup);
  out(`backup ${backup}`);
  return backup;
}

/**
 * Writes `content` to a new file `<dir>/.<base>.tmp.<pid>.<random>` and renames it over `target`. The temp file is created with flag "wx" (O_EXCL), so a
 * symlink planted at that name is never followed (the open fails), and its mode is set on the open descriptor, not by path.
 */
function writeReplacing(target: string, content: string | Uint8Array, mode: number): void {
  // The name has a random part. A test can fix it (only with HOOK_TEST_SEAMS=1) to plant a symlink at exactly that name.
  const suffix = process.env.HOOK_TEST_SEAMS === "1" && process.env.HOOK_TEST_TMP_SUFFIX ? process.env.HOOK_TEST_TMP_SUFFIX : `${process.pid}.${randomBytes(6).toString("hex")}`;
  const tmp = join(dirname(target), `.${basename(target)}.tmp.${suffix}`);
  const fd = openSync(tmp, "wx", mode);
  try {
    writeFileSync(fd, content);
    fchmodSync(fd, mode);
    syncFile(fd, target);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  syncDirectory(dirname(target), target);
}

/** A symlink (a dangling one too) is never written through or over: the callers' answer for it is `differs`, "left alone", the same as the shell's own check. */
const isLink = (file: string): boolean => {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

// claude-merge <settings.json> <marketplace path> [<earlier marketplace path>]: wrote | unchanged | differs. An entry that is exactly what an
// earlier install wrote for <earlier marketplace path> (before G13: the bundle's own marketplace) is moved to the new path.
function claudeMerge(file: string, marketplace: string, earlier?: string): void {
  if (isLink(file)) return out("differs");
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
  if (existsSync(file)) backupBeforeChange(file);
  // an agent reads this file as hook configuration: group and other write are not kept when the installer rewrites it
  writeReplacing(file, `${JSON.stringify(next, null, 2)}\n`, mode & ~0o022);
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
function choicesFor(file: string, harness: string, required?: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [kind, h, event, transport] = line.split(" ");
    if (kind !== "choice" || h !== harness) continue;
    if (required && (!event || !required.includes(event) || map.has(event) || (transport !== Transport.Aot && transport !== Transport.Shim))) {
      fail(`the manifest has an invalid or duplicate choice for ${harness}`);
    }
    if (event && EVENT_NAME.test(event) && transport) map.set(event, transport);
  }
  if (required && map.size !== required.length) fail(`the manifest lacks choices for ${harness}`);
  return map;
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
  return sameTreeExcept(a, b, []);
}

/** Like sameTree, but the files named by their path below the two roots (`skip`) are not compared (both must exist). */
function sameTreeExcept(a: string, b: string, skip: string[], rel = ""): boolean {
  const names = (dir: string): string[] => readdirSync(dir).sort();
  const left = names(a);
  if (left.join("\0") !== names(b).join("\0")) return false;
  for (const name of left) {
    const x = join(a, name);
    const y = join(b, name);
    const sx = lstatSync(x);
    const sy = lstatSync(y);
    if (sx.isDirectory() !== sy.isDirectory()) return false;
    if (skip.includes(join(rel, name))) continue;
    if (sx.isDirectory() ? !sameTreeExcept(x, y, skip, join(rel, name)) : !readFileSync(x).equals(readFileSync(y))) return false;
  }
  return true;
}

// claude-render <template dir> <out dir> <state dir> <bundle version> <choices file>
// Builds the per-user Claude marketplace (dir 0700, files 0600): the template, with hooks/hooks.json per chosen transport and the plugin version
// `<bundle version>-<first 12 hex of the sha256 of hooks.json>`. Prints that plugin version.
function claudeRender(argv: string[]): void {
  const [template, outDir, state, bundleVersion, choicesFile] = argv;
  if (!template || !outDir || !state || !bundleVersion || !choicesFile) fail("claude-render needs 5 arguments");
  const hooksFile = join(template as string, PLUGIN_DIR, "hooks", "hooks.json");
  const pluginFile = join(template as string, PLUGIN_DIR, ".claude-plugin", "plugin.json");
  const hooksDoc = readJson(hooksFile, "the template hooks.json");
  const pluginDoc = readJson(pluginFile, "the template plugin.json");
  if (!isObject(hooksDoc) || !isObject(hooksDoc.hooks) || !isObject(pluginDoc)) return fail("the template is not a plugin");
  const transports = choicesFor(choicesFile as string, "claude");
  const make = (event: string, transport: string): Json | undefined => {
    if (!EVENT_NAME.test(event)) return fail(`the template has an event this script does not accept: ${event}`);
    // Exec form (`args`): Claude Code spawns the binary itself, without `sh -c` (the shell costs time on every hook).
    if (transport === Transport.Aot) return { type: "command", command: `${state}/current/bin/${NAME}`, args: ["hook", "claude", event], timeout: HOOK_TIMEOUT_S };
    return undefined;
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
    // An existing render is changed in place, every file by its own rename (hooks.json, then plugin.json last): the directory is never absent, and a run that
    // dies half way leaves a tree in which each file is whole (old or new) and the hooks are prebuilt commands in both.
    if (existsSync(outDir as string) && !lstatSync(outDir as string).isSymbolicLink()) {
      const last = [join(PLUGIN_DIR, "hooks", "hooks.json"), join(PLUGIN_DIR, ".claude-plugin", "plugin.json")];
      const files = (root: string): string[] => {
        const found: string[] = [];
        const walk = (dir: string): void => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) walk(path);
            else found.push(relative(root, path));
          }
        };
        walk(root);
        return found;
      };
      for (const rel of files(fresh)) {
        if (last.includes(rel)) continue;
        const target = join(outDir as string, rel);
        mkdirSync(dirname(target), { recursive: true, mode: DIR_MODE });
        if (existsSync(target) && !lstatSync(target).isSymbolicLink() && readFileSync(target).equals(readFileSync(join(fresh, rel)))) continue;
        writeReplacing(target, readFileSync(join(fresh, rel)), FILE_MODE);
      }
      for (const rel of files(outDir as string)) if (!existsSync(join(fresh, rel))) rmSync(join(outDir as string, rel), { force: true });
      writeReplacing(join(outDir as string, last[0] as string), hooksText, FILE_MODE);
      writeReplacing(join(outDir as string, last[1] as string), pluginText, FILE_MODE);
      return out(version);
    }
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

// A render that died between its renames leaves `<out>.new.<pid>` or `<out>.old.<pid>`: removed when that pid is gone.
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

// units-render <state> <binary> <out dir> [<unit prefix>]: the systemd user units (contract C10), files 0600, in <out dir> (made 0700).
function unitsRender(a: string[]): void {
  const [state, binary, outDir, prefix = DEFAULT_UNIT_PREFIX] = a;
  if (!state || !binary || !outDir) return fail("units-render needs <state> <binary> <out dir>");
  if (!UNIT_PREFIX.test(prefix)) return fail("units-render: bad unit prefix");
  for (const p of [state, binary]) if (!SAFE_PATH.test(p) || !p.startsWith("/")) return fail("units-render: the paths must be absolute and plain");
  const service = `${prefix}-agent.service`;
  const socketUnit = (description: string, listen: string, extra: string[]): string =>
    ["[Unit]", `Description=${description}`, "", "[Socket]", `ListenStream=${listen}`, ...extra, `Service=${service}`, "", "[Install]", "WantedBy=sockets.target", ""].join("\n");
  const files: Record<string, string> = {
    [`${prefix}-agent.socket`]: socketUnit("harness-hooks agent socket", `%t/${prefix}/${SOCKET_NAME}`, ["SocketMode=0600", "DirectoryMode=0700", "FileDescriptorName=agent"]),
    [service]: ["[Unit]", "Description=harness-hooks agent (holds the login, answers hooks)", "", "[Service]", `ExecStart=${binary} agent`, ""].join("\n"),
    // Not the agent service itself: that one is started by every first connection and must always refresh. This one only decides, at user-manager start.
    [`${prefix}-warm.service`]: ["[Unit]", "Description=harness-hooks: wake the agent at start-up when it was used lately", "After=sockets.target", "", "[Service]", "Type=oneshot", `ExecStart=${binary} warm`, "", "[Install]", "WantedBy=default.target", ""].join("\n"),
  };
  mkdirSync(outDir, { recursive: true, mode: DIR_MODE });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(outDir, name), body, { mode: FILE_MODE });
    chmodSync(join(outDir, name), FILE_MODE);
  }
}

const xml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// launchd-render <binary> <socket path> <out file> [<label>]: the launchd agent plist (contract C10): no RunAtLoad, no KeepAlive.
function launchdRender(a: string[]): void {
  const [binary, socketPath, outFile, label = DEFAULT_LAUNCHD_LABEL] = a;
  if (!binary || !socketPath || !outFile) return fail("launchd-render needs <binary> <socket path> <out file>");
  if (!LAUNCHD_LABEL.test(label)) return fail("launchd-render: bad label");
  for (const p of [binary, socketPath]) if (!SAFE_PATH.test(p) || !p.startsWith("/")) return fail("launchd-render: the paths must be absolute and plain");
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
  if (isLink(file)) return out("differs");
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
  backupBeforeChange(file);
  writeReplacing(file, `${JSON.stringify(next, null, 2)}\n`, mode & ~0o022);
  out("removed");
}

// claude-drop-http <settings.json> <apply|check> <rendered hooks.json> <backed|fresh> <hook url>...: (`backed`: this run already made a backup of the file) prints one line `removed <Event> <url> => <what happens to it>` for each entry
// removed (or that would be), `backup <path>` when a backup was made, then removed | unchanged | differs.
// It removes only the exact form that the checkout installer's old claude target printed (before ADR 0008): a handler with exactly the keys
// {type, url, timeout}, type "http", timeout 10 or 60 and url `<base>/hook` or `<base>/hook/<harness>`, where <base> is one of the given URLs or the old default
// (EnvDefault.HookUrl). An entry with headers, allowedEnvVars or any other key is the user's own and stays. Nothing is removed unless this very file enables
// harness-hooks@harness-hooks (the prebuilt hooks cover the events). Every other handler, group and key stays. Before the first change a backup is made in
// the same directory (never over an earlier one), then the file is rewritten (same mode, a new temp file and a rename). A symlink is never touched.
const OLD_HTTP_KEYS = ["timeout", "type", "url"];
const OLD_HTTP_TIMEOUTS = [10, 60];
// The checkout installer wrote `hooks[event] = [{ hooks: [handler] }]` (no matcher, one handler) with timeout 60 for the two worktree events and 10 for the rest.
const OLD_HTTP_WORKTREE_EVENTS = ["WorktreeCreate", "WorktreeRemove"];
const oldHttpTimeout = (event: string): number => (OLD_HTTP_WORKTREE_EVENTS.includes(event) ? 60 : 10);
const printable = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?");
function claudeDropHttp(file: string, mode: string, renderedHooks: string, backed: string, bases: string[]): void {
  if (!existsSync(file) || lstatSync(file).isSymbolicLink()) return out("unchanged");
  let cur: unknown;
  try {
    cur = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return out("differs");
  }
  if (!isObject(cur) || (cur.hooks !== undefined && !isObject(cur.hooks))) return out("differs");
  if (cur.hooks === undefined) return out("unchanged");
  // The old entries go only when the prebuilt hooks are what loads: this file enables our plugin AND registers our rendered marketplace for it.
  const marketplace = dirname(dirname(dirname(renderedHooks)));
  const mk = cur.extraKnownMarketplaces;
  const enabled = isObject(cur.enabledPlugins) && cur.enabledPlugins[PLUGIN_KEY] === true;
  const registered = isObject(mk) && JSON.stringify(mk[NAME]) === JSON.stringify(desired(marketplace).extraKnownMarketplaces[NAME]);
  const why = !enabled ? "left: this file does not enable harness-hooks@harness-hooks, so the prebuilt hooks do not replace it" : !registered ? "left: this file registers another marketplace for harness-hooks than the rendered one, so the prebuilt hooks are not what loads" : "";
  const left: string[] = [];
  // what our rendered hooks cover: event -> matcher (undefined: every tool)
  const ours = new Map<string, string | undefined>();
  const rendered = existsSync(renderedHooks) ? (JSON.parse(readFileSync(renderedHooks, "utf8")) as { hooks?: Record<string, Array<{ matcher?: string }>> }) : undefined;
  for (const [event, groups] of Object.entries(rendered?.hooks ?? {})) ours.set(event, groups[0]?.matcher);
  if (ours.size === 0) return out("unchanged");
  const trim = (u: string): string => u.replace(/\/+$/, "");
  const wanted = new Set<string>();
  for (const base of [...bases, EnvDefault.HookUrl]) if (base.trim() !== "") for (const tail of ["/hook", ...[...HARNESSES].map((h) => `/hook/${h}`)]) wanted.add(trim(base) + tail);
  const isOldForm = (h: unknown): h is Json =>
    isObject(h) && JSON.stringify(Object.keys(h).sort()) === JSON.stringify(OLD_HTTP_KEYS) && h.type === "http" && typeof h.url === "string" && wanted.has(trim(h.url)) && OLD_HTTP_TIMEOUTS.includes(h.timeout as number);
  const removed: string[] = [];
  const nextHooks: Json = {};
  for (const [event, groups] of Object.entries(cur.hooks as Json)) {
    if (!Array.isArray(groups)) {
      nextHooks[event] = groups;
      continue;
    }
    const keptGroups: unknown[] = [];
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks)) {
        keptGroups.push(group);
        continue;
      }
      const kept = group.hooks.filter((h: unknown) => {
        if (!isOldForm(h)) return true;
        // only the exact group the old script wrote goes: no matcher, nothing else in the group, the timeout it wrote for this event
        const notExact =
          (group.hooks as unknown[]).length !== 1 ? "the group holds other handlers, so it is not the group the old script wrote"
          : Object.hasOwn(group, "matcher") ? "the group has a matcher, so it is not the group the old script wrote"
          : JSON.stringify(Object.keys(group)) !== JSON.stringify(["hooks"]) ? "the group has other keys, so it is not the group the old script wrote"
          : h.timeout !== oldHttpTimeout(event) ? `the timeout ${String(h.timeout)} is not the ${oldHttpTimeout(event)} the old script wrote for ${printable(event)}`
          : "";
        if (notExact !== "") {
          left.push(`left ${printable(event)} ${printable(h.url as string)} => left: ${notExact}`);
          return true;
        }
        if (why !== "") {
          left.push(`left ${printable(event)} ${printable(h.url as string)} => ${why}`);
          return true;
        }
        let what: string;
        if (!ours.has(event)) what = `removed, not covered by the eng hook set: ${printable(event)}`;
        else if (ours.get(event) === undefined || ours.get(event) === group.matcher) what = "replaced by the prebuilt command";
        else what = `removed; ${printable(event)} (tools other than ${ours.get(event)}) is not covered by the eng hook set`;
        removed.push(`removed ${printable(event)} ${printable(h.url as string)} => ${what}`);
        return false;
      });
      if (kept.length === group.hooks.length) keptGroups.push(group);
      else if (kept.length > 0) keptGroups.push({ ...group, hooks: kept });
    }
    // an event that had no groups at all is the user's and stays; one that lost all its groups here goes
    if (keptGroups.length > 0 || groups.length === 0) nextHooks[event] = keptGroups;
  }
  for (const line of left) out(line);
  if (removed.length === 0) return out("unchanged");
  if (mode === "apply") {
    const fileMode = statSync(file).mode & 0o777;
    if (backed !== "backed") backupBeforeChange(file);
    // the keys keep their order: `hooks` stays where it was
    const next: Json = {};
    for (const [key, value] of Object.entries(cur)) {
      if (key !== "hooks") next[key] = value;
      else if (Object.keys(nextHooks).length > 0) next.hooks = nextHooks;
    }
    writeReplacing(file, `${JSON.stringify(next, null, 2)}\n`, fileMode & ~0o022);
  }
  for (const line of removed) out(line);
  out("removed");
}

// claude-serve-old <rendered marketplace> <old marketplace dir>: synced | unchanged | missing. The path that an earlier install registered with Claude Code
// ($STATE/current/claude-marketplace) keeps being loaded for one more session start after settings.json names the rendered marketplace (measured, Claude
// Code 2.1.353), so it must serve the same hooks. The two files the render changes (hooks.json, then plugin.json) are replaced one by one, each by a temp
// file and a rename in its own directory: the old path is never missing and a reader never sees a half-written file. Nothing else under it is touched.
const SERVED_FILES = [join(PLUGIN_DIR, "hooks", "hooks.json"), join(PLUGIN_DIR, ".claude-plugin", "plugin.json")];
function claudeServeOld(rendered: string, old: string): void {
  if (!rendered || !old) fail("claude-serve-old needs 2 arguments");
  if (!existsSync(join(old, PLUGIN_DIR)) || !existsSync(join(rendered, PLUGIN_DIR))) return out("missing");
  let changed = false;
  for (const rel of SERVED_FILES) {
    const from = join(rendered, rel);
    const to = join(old, rel);
    const text = readFileSync(from);
    if (existsSync(to) && readFileSync(to).equals(text)) {
      // equal content: the file is not rewritten, but it does not stay writable by group or others
      const st = lstatSync(to);
      if (st.isFile() && (st.mode & 0o022) !== 0) chmodSync(to, st.mode & 0o777 & ~0o022);
      continue;
    }
    // A target that is a link or not a regular file is refused (its lstat mode would be 0777): the render is not served there, and the caller says so.
    if (existsSync(to) && !lstatSync(to).isFile()) return out("refused: not a regular file: " + rel);
    const mode = existsSync(to) ? lstatSync(to).mode & 0o777 : FILE_MODE;
    writeReplacing(to, text, mode & ~0o022);
    changed = true;
  }
  out(changed ? "synced" : "unchanged");
}

// https://antigravity.google/docs/hooks.md groups only the two tool events. All other events take handlers directly.
function antigravitySpec(state: string, transports: Map<string, string>): AntigravityNamedHookSpec {
  return Object.fromEntries(ANTIGRAVITY_EVENTS.map((event) => {
    const command = transports.get(event) === Transport.Aot
      ? `${state}/current/bin/${NAME} hook antigravity ${event}`
      : `sh ${state}/current/shim/run-shim.sh antigravity ${event}`;
    const hooks = [{ type: "command", command, timeout: HOOK_TIMEOUT_S }];
    return [event, event === AntigravityHook.PreToolUse || event === AntigravityHook.PostToolUse ? [{ matcher: "*", hooks }] : hooks];
  }));
}

// antigravity-render <out file> <state dir> <choices file>
function antigravityRender(argv: string[]): void {
  const [file, state, choices] = argv;
  if (!file || !state || !choices || argv.length !== 3) return fail("antigravity-render needs 3 arguments");
  if (!state.startsWith("/") || !SAFE_PATH.test(state)) return fail("antigravity-render: the state path must be absolute and plain");
  if (isLink(dirname(file))) return fail("antigravity-render: output directory is a symlink");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) return fail("antigravity-render: output is not a regular file");
  const spec = antigravitySpec(state, choicesFor(choices, "antigravity", ANTIGRAVITY_EVENTS));
  const body = `${JSON.stringify({ [NAME]: spec }, null, 2)}\n`;
  if (stat && readFileSync(file, "utf8") === body) return;
  writeReplacing(file, body, FILE_MODE);
}

// Only a render generated for this installation's state directory can authorize a replacement or removal.
function readAntigravityRender(file: string, state: string): AntigravityNamedHookSpec | undefined {
  if (isLink(dirname(file)) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
  const doc = readJson(file, "the Antigravity render");
  if (!isObject(doc) || Object.keys(doc).length !== 1 || !isObject(doc[NAME])) return;
  const spec = doc[NAME];
  const transports = new Map<string, string>();
  for (const event of ANTIGRAVITY_EVENTS) {
    const entries = spec[event];
    if (!Array.isArray(entries)) return;
    const handler = Array.isArray(entries[0]?.hooks) ? entries[0].hooks[0] : entries[0];
    if (typeof handler?.command !== "string") return;
    transports.set(event, handler.command.startsWith("sh ") ? Transport.Shim : Transport.Aot);
  }
  const expected = antigravitySpec(state, transports);
  return isDeepStrictEqual(spec, expected) ? expected : undefined;
}

// antigravity-install <hooks.json> <render> <state dir> [<previous render|->] [check]
// antigravity-unmerge <hooks.json> <render> <state dir> [check]
function antigravityEdit(argv: string[], remove: boolean): void {
  const check = argv.at(-1) === "check";
  const args = check ? argv.slice(0, -1) : argv;
  const [file, rendered, state, earlier] = args;
  if (!file || !rendered || !state || args.length > (remove ? 3 : 4)) return fail("Antigravity needs a hooks.json path, a render and a state directory");
  if (!state.startsWith("/") || !SAFE_PATH.test(state)) return fail("Antigravity: the state path must be absolute and plain");
  const previous = earlier === "-" ? undefined : earlier;
  const spec = readAntigravityRender(rendered, state);
  const prior = previous ? readAntigravityRender(previous, state) : undefined;
  if (!spec || (previous && !prior)) return out("differs");
  const change = planAntigravityHooksFile(file, NAME, remove ? undefined : spec, remove ? spec : prior);
  if (typeof change === "string") return out(change);
  if (!check) {
    if (change.existing) backupBeforeChange(file);
    else mkdirSync(dirname(file), { recursive: true, mode: DIR_MODE });
    writeReplacing(file, change.body, change.mode);
  }
  out(remove ? "removed" : "wrote");
}

function antigravityMerge(file: string, hookName: string, specJson: string): void {
  if (!file || !hookName || !specJson) fail("antigravity-merge needs 3 arguments");
  let spec: unknown;
  try {
    spec = JSON.parse(specJson);
  } catch {
    return fail("antigravity-merge: spec is not JSON");
  }
  if (!isObject(spec)) return fail("antigravity-merge: spec must be a JSON object");
  out(mergeAntigravityHooksFile(file, hookName, spec as AntigravityNamedHookSpec));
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
      case "antigravity-merge": antigravityMerge(a[0] ?? "", a[1] ?? "", a[2] ?? ""); break;
      case "antigravity-render": antigravityRender(a); break;
      case "antigravity-install": antigravityEdit(a, false); break;
      case "antigravity-unmerge": antigravityEdit(a, true); break;
      case "plugin-versions": return pluginVersions(a[0] ?? "");
      case "claude-render": claudeRender(a); break;
      case "codex-render": codexRender(a); break;
      case "units-render": unitsRender(a); break;
      case "launchd-render": launchdRender(a); break;
      case "claude-serve-old": claudeServeOld(a[0] ?? "", a[1] ?? ""); break;
      case "claude-drop-http": claudeDropHttp(a[0] ?? "", a[1] ?? "check", a[2] ?? "", a[3] ?? "fresh", a.slice(4)); break;
      case "claude-unmerge": claudeUnmerge(a[0] ?? "", a[1] ?? "", a[2] === "-" ? undefined : a[2], a[3] === "check"); break;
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
