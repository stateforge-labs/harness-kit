import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processEnv } from "@stateforge-labs/harness-hooks";
import type { FakeAuthentik } from "./fake-authentik.ts";

// A sandbox for the login CLI and its agent: its own HOME, config, runtime dir and PATH, the CLI built to one node-target ESM
// file (as the install bundle ships it), and helpers that talk to the agent socket the way the shim does.

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const CLI_ENTRY = join(REPO, "packages", "hooks", "clients", "agent", "cli.ts");
export const SECRET_TOOL_STUB = join(import.meta.dir, "fake-secret-tool.sh");
export const SECURITY_STUB = join(import.meta.dir, "fake-security.js");

let built: Promise<string> | undefined;

/** Builds `harness-hooks.mjs` once per test process (bun build, node target, ESM). */
export function buildCli(): Promise<string> {
  built ??= (async () => {
    const out = await mkdtemp(join(tmpdir(), "harness-hooks-cli-"));
    const result = await Bun.build({ entrypoints: [CLI_ENTRY], root: REPO, target: "node", format: "esm", outdir: out, naming: "harness-hooks.mjs" });
    if (!result.success) throw new Error(`bundling the CLI failed: ${result.logs.map(String).join("; ")}`);
    return join(out, "harness-hooks.mjs");
  })();
  return built;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunningCli {
  /** Resolves with the first stdout line that matches. */
  waitForOutput(pattern: RegExp, ms?: number): Promise<RegExpExecArray>;
  result(): Promise<CliResult>;
  kill(): void;
}

export interface Sandbox {
  root: string;
  env: Record<string, string>;
  runtimeDir: string;
  socketDir: string;
  socket: string;
  configDir: string;
  refreshFile: string;
  /** Every stdout and stderr this sandbox's commands wrote. */
  output: string[];
  cli(args: string[], options?: { env?: Record<string, string | undefined>; runtime?: string }): Promise<CliResult>;
  startCli(args: string[], options?: { env?: Record<string, string | undefined>; runtime?: string }): Promise<RunningCli>;
  /** One request to the agent socket; rejects when nothing answers. */
  ask(request: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The socket exists and a connection is accepted. */
  agentUp(): Promise<boolean>;
  allFiles(): Promise<{ path: string; text: string }[]>;
  cleanup(): Promise<void>;
}

export async function makeSandbox(fake: FakeAuthentik, extra: Record<string, string | undefined> = {}): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), "hh-agent-"));
  const home = join(root, "home");
  const runtimeDir = join(root, "run");
  await mkdir(home, { recursive: true });
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await chmod(runtimeDir, 0o700);
  const base: Record<string, string> = {
    PATH: processEnv().PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_RUNTIME_DIR: runtimeDir,
    TMPDIR: join(root, "tmp"),
    HOOK_AUTH_ISSUER: fake.issuer,
    HOOK_TOKEN_STORE: "file",
    HOOK_AGENT_IDLE_S: "120",
    HOOK_AUTH_POLL_SCALE: "0.01",
    HOOK_TEST_SEAMS: "1",
  };
  await mkdir(base.TMPDIR!, { recursive: true });
  const socketDir = join(runtimeDir, "harness-hooks");
  const socket = join(socketDir, "agent.sock");
  const configDir = join(root, "config", "harness-hooks");
  const output: string[] = [];

  const envFor = (more: Record<string, string | undefined> = {}): Record<string, string> => {
    const merged: Record<string, string | undefined> = { ...base, ...extra, ...more };
    return Object.fromEntries(Object.entries(merged).filter((e): e is [string, string] => e[1] !== undefined));
  };

  const ask = (request: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const socketConn = createConnection(socket);
      let buffer = "";
      socketConn.setEncoding("utf8");
      socketConn.setTimeout(10_000, () => socketConn.destroy(new Error("no answer")));
      socketConn.on("error", reject);
      socketConn.on("connect", () => socketConn.write(`${JSON.stringify(request)}\n`));
      socketConn.on("data", (chunk: string) => (buffer += chunk));
      socketConn.on("close", () => {
        try {
          resolve(JSON.parse(buffer) as Record<string, unknown>);
        } catch (error) {
          reject(error);
        }
      });
    });

  const agentUp = (): Promise<boolean> => ask({ op: "status" }).then(() => true, () => false);

  async function startCli(args: string[], options: { env?: Record<string, string | undefined>; runtime?: string } = {}): Promise<RunningCli> {
    const bundle = await buildCli();
    const proc = Bun.spawn([options.runtime ?? process.execPath, bundle, ...args], { env: envFor(options.env), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    let stdout = "";
    let stderr = "";
    const waiters: { pattern: RegExp; resolve: (m: RegExpExecArray) => void }[] = [];
    const pump = async (stream: ReadableStream<Uint8Array>, onText: (text: string) => void): Promise<void> => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
    };
    const outDone = pump(proc.stdout, (text) => {
      stdout += text;
      for (const w of [...waiters]) {
        const m = w.pattern.exec(stdout);
        if (m) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    });
    const errDone = pump(proc.stderr, (text) => (stderr += text));
    const timer = setTimeout(() => proc.kill(), 60_000);
    return {
      waitForOutput: (pattern, ms = 20_000) =>
        new Promise((resolve, reject) => {
          const m = pattern.exec(stdout);
          if (m) return resolve(m);
          const t = setTimeout(() => reject(new Error(`no output matching ${pattern} yet`)), ms);
          waiters.push({ pattern, resolve: (found) => (clearTimeout(t), resolve(found)) });
        }),
      async result() {
        const code = await proc.exited;
        await Promise.all([outDone, errDone]);
        clearTimeout(timer);
        output.push(stdout, stderr);
        return { code, stdout, stderr };
      },
      kill: () => proc.kill(),
    };
  }

  async function walk(dir: string, into: { path: string; text: string }[]): Promise<void> {
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const path = join(dir, name);
      const st = await lstat(path);
      if (st.isDirectory()) await walk(path, into);
      else if (st.isFile()) into.push({ path, text: await readFile(path, "utf8").catch(() => "") });
    }
  }

  return {
    root,
    env: envFor(),
    runtimeDir,
    socketDir,
    socket,
    configDir,
    refreshFile: join(configDir, "refresh-token"),
    output,
    cli: async (args, options) => (await startCli(args, options)).result(),
    startCli,
    ask,
    agentUp,
    async allFiles() {
      const files: { path: string; text: string }[] = [];
      await walk(root, files);
      return files;
    },
    async cleanup() {
      await ask({ op: "stop" }).catch(() => undefined);
      for (let i = 0; i < 100 && (await agentUp()); i++) await Bun.sleep(25);
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** A directory with a `secret-tool` stub on it and an empty keyring dir; returns the env that puts both in effect. */
export async function installSecretToolStub(root: string): Promise<{ env: Record<string, string>; keyringDir: string }> {
  const bin = join(root, "stub-bin");
  const keyringDir = join(root, "stub-keyring");
  await mkdir(bin, { recursive: true });
  await mkdir(keyringDir, { recursive: true });
  await copyFile(SECRET_TOOL_STUB, join(bin, "secret-tool"));
  await chmod(join(bin, "secret-tool"), 0o755);
  return { env: { PATH: `${bin}:${processEnv().PATH ?? ""}`, FAKE_KEYRING_DIR: keyringDir }, keyringDir };
}

export const decodeClaims = (jwt: string): Record<string, unknown> => JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;

/** A directory with a stand-in `security` (macOS) on it; the env also selects it (`HOOK_KEYRING_TOOL=security`, a test seam) and logs every argv. */
export async function installSecurityStub(root: string): Promise<{ env: Record<string, string>; keyringDir: string; argvLog: string }> {
  const bin = join(root, "stub-security-bin");
  const keyringDir = join(root, "stub-security-keyring");
  const argvLog = join(root, "security-argv.log");
  await mkdir(bin, { recursive: true });
  await mkdir(keyringDir, { recursive: true });
  await copyFile(SECURITY_STUB, join(bin, "security"));
  await chmod(join(bin, "security"), 0o755);
  return { env: { PATH: `${bin}:${processEnv().PATH ?? ""}`, FAKE_KEYRING_DIR: keyringDir, FAKE_SECURITY_ARGV_LOG: argvLog, HOOK_KEYRING_TOOL: "security" }, keyringDir, argvLog };
}
