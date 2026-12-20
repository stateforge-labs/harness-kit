import { afterEach, beforeEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EnvVar } from "@stateforge-labs/harness-hooks";
import { createConnection } from "node:net";
import { startFakeAuthentik, type FakeAuthentik } from "./fake-authentik.ts";
import { startGatewayProxy, type GatewayProxy } from "./gateway-proxy.ts";
import { startServer, type RunningServer } from "./harness.ts";

/** Helpers for the install.sh e2e tests: a bundle, a switchable front door, a temp HOME and stub harnesses. */

const SERVER_DIR = join(import.meta.dir, "..", "..");
const BUILD_SCRIPT = join(SERVER_DIR, "scripts", "build-install.ts");
export const INSTALL_SH = join(SERVER_DIR, "install", "install.sh");
/** The folder of the `bun` that PATH names (CI installs it with npm, so process.execPath is `.../bun/bin/bun.exe`, a name install.sh does not take). */
const RUNTIME_DIR = dirname(Bun.which("bun") ?? process.execPath);
export const BOOTSTRAP_SH = join(SERVER_DIR, "..", "..", "docs", "install-bootstrap.sh");
export const REAL_BUILD = existsSync(BUILD_SCRIPT);

/** Commands of the service managers; makeMachine puts a stub that fails for each on the machine's PATH. */
export const USER_MANAGER_COMMANDS = ["systemctl", "loginctl", "launchctl"];

const cleanups: Array<() => unknown> = [];
/** Agents and fake servers: stopped all at once, before any directory is removed (a machine's agent lives in its runtime dir). */
const stoppers: Array<() => Promise<unknown>> = [];
export async function cleanupAll(): Promise<void> {
  await Promise.all([...stoppers.splice(0), ...keptStoppers.splice(0)].map((stop) => stop().catch(() => undefined)));
  for (const fn of [...cleanups.splice(0), ...kept.splice(0)].reverse()) await fn();
}

/** What one test created: stopped first (every agent), then its directories removed. */
async function cleanupSince(mark: { c: number; s: number }): Promise<void> {
  await Promise.all(stoppers.splice(mark.s).map((stop) => stop().catch(() => undefined)));
  for (const fn of cleanups.splice(mark.c).reverse()) await fn();
}

/**
 * Call at the top of a test file: after each test, the agents that test started are stopped and the directories it made (a machine home holds a binary
 * of about 100 MB per version) are removed, so a file does not keep every test's home until its afterAll. Things made in beforeAll stay.
 */
export function useTestScope(): void {
  let mark = { c: 0, s: 0 };
  beforeEach(() => {
    mark = { c: cleanups.length, s: stoppers.length };
  });
  afterEach(async () => {
    await cleanupSince(mark);
  });
}

/** Builds a fixture that later tests of the file reuse (a bundle): what it makes belongs to the whole file, not to the test that asked first. */
export function sharedFixture<T>(make: () => T): T {
  const mark = { c: cleanups.length, s: stoppers.length };
  const value = make();
  kept.push(...cleanups.splice(mark.c), );
  for (const stop of stoppers.splice(mark.s)) keptStoppers.push(stop);
  return value;
}
const kept: Array<() => unknown> = [];
const keptStoppers: Array<() => Promise<unknown>> = [];
export function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  cleanups.push(() => {
    try {
      chmodRecursive(dir, 0o755);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
function chmodRecursive(path: string, mode: number): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    chmodSync(path, mode);
    for (const e of readdirSync(path)) chmodRecursive(join(path, e), mode);
  }
}

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const run = (cmd: string[], opts: { cwd?: string } = {}) => {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, SOURCE_DATE_EPOCH: String(Math.floor(Date.now() / 1000)) }, ...opts });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString();
};

export interface BundleOptions {
  serial: number;
  /** Runs after the build; a change here is a change the manifest does not know about. */
  edit?: (dir: string) => void;
}

const STUB_FILES: Record<string, string> = {
  "shim/run-shim.sh": "#!/bin/sh\necho '{}'\n",
  "shim/hook-shim.mjs": "// stub shim\n",
  "opencode/loader.js": "// stub loader\n",
  "opencode/harness-hooks.js": "// stub plugin\n",
  "codex/hooks.json.tmpl": '{\n  "hooks": {\n    "SessionStart": [{ "hooks": [{ "type": "command", "command": "sh @STATE@/current/shim/run-shim.sh codex SessionStart" }] }]\n  }\n}\n',
  "claude-marketplace/.claude-plugin/marketplace.json": '{ "name": "harness-hooks", "plugins": [{ "name": "harness-hooks", "source": "./harness-hooks" }] }\n',
  "claude-marketplace/harness-hooks/.claude-plugin/plugin.json": '{ "name": "harness-hooks", "version": "0.4.0+@SERIAL@" }\n',
};

/** Builds a bundle: the real build-install.ts when it exists, otherwise a small stand-in with the same layout. */
export function buildBundle(o: BundleOptions): string {
  const dir = temp("installer-bundle");
  rmSync(dir, { recursive: true });
  if (REAL_BUILD) {
    run(["bun", BUILD_SCRIPT, "--out", dir, "--serial", String(o.serial), "--commit", "a".repeat(40), "--platforms", "none"], { cwd: SERVER_DIR });
  } else {
    mkdirSync(dir, { recursive: true });
    const files: Record<string, string> = { "install.sh": readFileSync(INSTALL_SH, "utf8") };
    for (const [p, body] of Object.entries(STUB_FILES)) files[p] = body.replace("@SERIAL@", String(o.serial));
    files["opencode/harness-hooks.js"] += `// serial ${o.serial}\n`;
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), body);
    }
    writeManifest(dir, o, files);
  }
  o.edit?.(dir);
  return dir;
}

function writeManifest(dir: string, o: BundleOptions, files: Record<string, string>): void {
  const manifest = {
    schema: 1,
    name: "harness-hooks",
    version: "0.4.0",
    serial: o.serial,
    commit: "a".repeat(40),
    built_at: new Date().toISOString(),
    files: Object.entries(files)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, body]) => ({ path, sha256: sha(body), size: Buffer.byteLength(body) })),
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The address the machine knows. It forwards to whatever is plugged in, so a new serial can appear at the same HOOK_URL. */
export interface Front {
  readonly base: string;
  /** `${base}/hooks`: the value of HOOK_URL. */
  readonly hooksUrl: string;
  /** Plugs a bundle in: a real server and the gateway stand-in in front of it. */
  plug(bundleDir: string): Promise<void>;
  unplug(): Promise<void>;
  /** Rewrites the body of one install path on its way out (a tampered download). */
  tamper(path: string | null, body?: string): void;
  /** Answers 502 for these install paths. */
  fail(paths: string[]): void;
  /** The `activation` line of manifest.txt, set in place of the server's (undefined: left as the server sent it). */
  activation: "systemd" | "none" | undefined;
  /** Delays every manifest answer. */
  delayMs: number;
  requests: string[];
  /** The query string of every manifest.txt request. */
  queries: string[];
}

export async function startFront(): Promise<Front> {
  let gw: GatewayProxy | undefined;
  let srv: RunningServer | undefined;
  let tamperPath: string | null = null;
  let tamperBody = "";
  let failing: string[] = [];
  const state = { delayMs: 0, activation: undefined as "systemd" | "none" | undefined };
  const requests: string[] = [];
  const queries: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      // A test can reach the same gateway through `/hooks/<segment>/install/...` (an install URL with an odd path segment): it is served as `/hooks/install/...`.
      url.pathname = url.pathname.replace(/^\/hooks\/(?!install\/)[^/]+\/install\//, "/hooks/install/");
      requests.push(`${req.method} ${url.pathname}`);
      if (url.pathname.endsWith("/manifest.txt")) queries.push(url.search);
      if (!gw) return new Response("down", { status: 502 });
      const rel = url.pathname.replace(/^\/hooks\/install\//, "");
      const isManifest = rel === "manifest.json" || rel === "manifest.txt";
      if (failing.includes(rel) || (isManifest && failing.includes("manifest.json"))) return new Response("fail", { status: 502 });
      if (state.delayMs && isManifest) await Bun.sleep(state.delayMs);
      const headers = new Headers(req.headers);
      headers.delete("host");
      const upstream = await fetch(`${gw.base}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
        redirect: "manual",
      }).catch(() => undefined);
      if (!upstream) return new Response("down", { status: 502 });
      const out = new Headers(upstream.headers);
      out.delete("content-encoding");
      out.delete("content-length");
      if (tamperPath !== null && rel === tamperPath && upstream.status === 200) return new Response(tamperBody, { status: 200, headers: out });
      if (state.activation && rel === "manifest.txt" && upstream.status === 200 && req.method === "GET") {
        // Contract C11: the server names the activation; a test can force another answer.
        const text = (await upstream.text()).replace(/^activation .*\n/gm, "");
        return new Response(`${text.replace(/\n*$/, "\n")}activation ${state.activation}\n`, { status: 200, headers: out });
      }
      return new Response(req.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers: out });
    },
  });
  const unplug = async () => {
    await gw?.stop();
    await srv?.stop();
    gw = undefined;
    srv = undefined;
  };
  cleanups.push(async () => {
    await unplug();
    await server.stop(true);
  });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    base,
    hooksUrl: `${base}/hooks`,
    async plug(bundleDir) {
      await unplug();
      srv = await startServer({ [EnvVar.HookAdmission]: "trusted-proxy", [EnvVar.HookInstallDir]: bundleDir });
      gw = startGatewayProxy({ target: srv.base });
    },
    unplug,
    tamper(path, body = "") {
      tamperPath = path;
      tamperBody = body;
    },
    fail(paths) {
      failing = paths;
    },
    get activation() {
      return state.activation;
    },
    set activation(v: "systemd" | "none" | undefined) {
      state.activation = v;
    },
    get delayMs() {
      return state.delayMs;
    },
    set delayMs(v: number) {
      state.delayMs = v;
    },
    requests,
    queries,
  };
}

export interface Machine {
  home: string;
  /** Directory of the stub `claude`, `codex`, `opencode`. */
  bin: string;
  stateDir: string;
  confDir: string;
  env: Record<string, string>;
  /** The fake Authentik the machine logs in with, and its issuer (the value of `--issuer`). */
  authentik: FakeAuthentik;
  issuer: string;
  /** `XDG_RUNTIME_DIR` of the machine: the login agent's socket directory is under it. */
  runtime: string;
  /** True once an install with `--apply` succeeded, so the login agent holds the login and later runs do not need a login file. */
  logged: boolean;
  /** A new 0600 login file ({access_token, refresh_token, expires_in}) from the fake Authentik, as the bootstrap writes it. */
  loginFile(): string;
  /** The access and refresh tokens the fake Authentik issued so far. */
  issued(): { access: string[]; refresh: string[] };
  claudeLog: string;
}

/** Stops the login agent of a machine (the agent exits on `stop`) and waits until its socket is gone. */
export async function stopAgent(runtime: string, dirName = "harness-hooks"): Promise<void> {
  const socket = join(runtime, dirName, "agent.sock");
  await new Promise<void>((done) => {
    const timer = setTimeout(done, 2000);
    const c = createConnection(socket, () => c.write('{"op":"stop"}\n'));
    c.on("close", () => (clearTimeout(timer), done()));
    c.on("error", () => (clearTimeout(timer), done()));
  });
  const end = Date.now() + 2000;
  while (existsSync(socket) && Date.now() < end) await Bun.sleep(25);
}

/** A temp HOME with stub harnesses on PATH that record their arguments, a fake Authentik and the runtime dir of a login agent. */
export function makeMachine(harnesses = ["claude", "codex", "opencode"]): Machine {
  const home = temp("installer-home");
  const bin = temp("installer-bin");
  const claudeLog = join(bin, "calls.log");
  for (const name of harnesses) {
    writeFileSync(join(bin, name), `#!/bin/sh\n[ "\${1:-}" = --version ] && exit 0\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> '${claudeLog}'\nprintf 'cfg=%s\\n' "\${CLAUDE_CONFIG_DIR:-}" >> '${claudeLog}'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  // No user manager answers on a test machine: install.sh never touches the units of the host it runs on, whatever PATH holds.
  for (const name of USER_MANAGER_COMMANDS) {
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, name), 0o755);
  }
  const authentik = startFakeAuthentik({ deviceIntervalS: 1 });
  stoppers.push(() => authentik.stop());
  const runtime = temp("installer-run");
  chmodSync(runtime, 0o700);
  stoppers.push(() => stopAgent(runtime));
  stoppers.push(async () => stopProcessesUnder(home));
  const confDir = join(home, ".config", "harness-hooks");
  mkdirSync(confDir, { recursive: true, mode: 0o700 });
  chmodSync(confDir, 0o700);
  const machine: Machine = {
    home,
    bin,
    authentik,
    issuer: authentik.issuer,
    runtime,
    logged: false,
    loginFile() {
      const file = join(temp("installer-login"), "login.json");
      writeFileSync(file, JSON.stringify(authentik.mint()), { mode: 0o600 });
      return file;
    },
    issued: () => ({ access: [...authentik.issued.access], refresh: [...authentik.issued.refresh] }),
    claudeLog,
    stateDir: join(home, ".local", "share", "harness-hooks"),
    confDir,
    env: {
      HOME: home,
      PATH: `${bin}:${RUNTIME_DIR}:/usr/bin:/bin`,
      TMPDIR: temp("installer-tmp"),
      LANG: "C",
      XDG_RUNTIME_DIR: runtime,
      HOOK_TOKEN_STORE: "file",
      HOOK_AGENT_IDLE_S: "300",
      HOOK_AUTH_POLL_SCALE: "0.01",
      HOOK_TEST_SEAMS: "1",
    },
  };
  return machine;
}

/** A user manager that answers: `systemctl --user show-environment` works, units are "active", everything else succeeds. install.sh then reports `manager=systemd`. */
export function workingUserManager(m: Machine): void {
  // every call is recorded in systemctl.log (next to the stub) as its arguments
  writeFileSync(join(m.bin, "systemctl"), `#!/bin/sh\necho "$*" >> "$(dirname "$0")/systemctl.log"\n[ "$1" = --user ] || exit 1\ncase $2 in show-environment) echo "HOME=$HOME" ;; is-active) echo active ;; esac\nexit 0\n`);
  writeFileSync(join(m.bin, "loginctl"), "#!/bin/sh\necho Linger=yes\n");
  for (const name of ["systemctl", "loginctl"]) chmodSync(join(m.bin, name), 0o755);
}

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export async function sh(args: string[], env: Record<string, string>, stdin?: string): Promise<Ran> {
  const proc = Bun.spawn(["sh", ...args], { env, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

/** Until a first install succeeded the run gets a login file (the bootstrap's way in); after it the login agent has the login. */
export function installArgs(front: Front, m: Machine, extra: string[] = [], script = INSTALL_SH): string[] {
  const login = !m.logged && !extra.includes("--login-file") ? ["--login-file", m.loginFile()] : [];
  return [script, "--url", front.hooksUrl, "--issuer", m.issuer, ...login, ...extra];
}

export async function install(front: Front, m: Machine, extra: string[] = ["--apply"], script = INSTALL_SH): Promise<Ran> {
  const args = installArgs(front, m, extra, script);
  const r = await sh(args, m.env);
  if (r.code === 0 && extra.includes("--apply") && args.includes("--login-file")) m.logged = true;
  return r;
}

/** Every file under a directory with its mtime and size: a second run that writes nothing leaves this unchanged. */
export function snapshot(root: string): string {
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = lstatSync(p);
      rows.push(`${p} ${st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : `file ${st.size}`} ${st.mtimeMs}`);
      if (st.isDirectory()) walk(p);
    }
  };
  if (existsSync(root)) walk(root);
  return rows.join("\n");
}

export function filesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

export const serialOf = (m: Machine): string | undefined => {
  try {
    return Bun.spawnSync(["readlink", join(m.stateDir, "current")]).stdout.toString().trim().split("/").pop();
  } catch {
    return undefined;
  }
};

export async function eventuallyTrue(check: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(50);
  }
}

export { existsSync, statSync, readFileSync, writeFileSync, join };

/** Pids (not this process) whose command line names a path under `dir`, or whose HOME is `dir`: what a machine's install and its hooks started. */
export function processesUnder(dir: string): number[] {
  const pids: number[] = [];
  if (!existsSync("/proc") || dir.length < 8) return pids;
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8");
      let env = "";
      try {
        env = readFileSync(`/proc/${name}/environ`, "utf8");
      } catch {
        // not readable
      }
      if (cmd.includes(`${dir}/`) || env.split("\0").includes(`HOME=${dir}`)) pids.push(Number(name));
    } catch {
      // gone
    }
  }
  return pids;
}

/** Stops every process of `processesUnder(dir)`: TERM first, KILL for what is left after a second. */
export async function stopProcessesUnder(dir: string): Promise<void> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    for (const pid of processesUnder(dir)) {
      try {
        process.kill(pid, signal);
      } catch {
        // gone
      }
    }
    if (signal === "SIGTERM") await new Promise((done) => setTimeout(done, 1000));
  }
}
