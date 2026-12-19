import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";
import { EnvDefault, EnvVar, installDataHome, isSecureUrl, processEnv, testSeams, withClientFile, type EnvSource } from "../../src/env.ts";
import { AGENT } from "./agent-constants.ts";

/** What the clients need to find, ask and (when it is not running) start the login agent. */
export interface AgentSettings {
  /** The agent is the token source: an issuer is configured and no header helper is set in the process environment. */
  enabled: boolean;
  /** The socket directory (mode 0700, ours). */
  dir: string;
  socket: string;
  lock: string;
  /** The hook server URL may carry the token: https, or http on a loopback host. Any other URL gets no token. */
  secureUrl: boolean;
  /** `HOOK_AGENT_ENTRY` (a script run with the runtime), a test seam: read only when `HOOK_TEST_SEAMS=1`. */
  entry: string;
  /** `HOOK_RUNTIME`. */
  runtime: string;
  /** `$STATE/current/bin/harness-hooks`. */
  wrapper: string;
}

export type AgentToken = { ok: true; authorization: string } | { ok: false; reason: string; /** The provider refused the stored login: only a new login helps. */ definitive?: boolean };

type Reply = { status: "reply"; value: Record<string, unknown> } | { status: "down" } | { status: "broken" } | { status: "late" };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** `$XDG_RUNTIME_DIR/harness-hooks`, else `${TMPDIR:-/tmp}/harness-hooks-<uid>`. */
export function socketDir(source: EnvSource = processEnv()): string {
  const runtime = source[EnvVar.XdgRuntimeDir];
  if (runtime && isAbsolute(runtime)) return join(runtime, AGENT.DirName);
  return join(source[EnvVar.Tmpdir] || AGENT.DefaultTmp, `${AGENT.DirName}-${process.getuid?.() ?? 0}`);
}

export function agentSettings(source: EnvSource = withClientFile()): AgentSettings {
  const dir = socketDir(source);
  return {
    enabled: Boolean(source[EnvVar.AuthIssuer]) && !source[EnvVar.HeadersHelper],
    dir,
    socket: join(dir, AGENT.SocketName),
    lock: join(dir, AGENT.LockName),
    secureUrl: isSecureUrl(source[EnvVar.HookUrl] ?? EnvDefault.HookUrl),
    entry: testSeams(source) ? (source[EnvVar.AgentEntry] ?? "") : "",
    runtime: source[EnvVar.Runtime] ?? "",
    wrapper: join(installDataHome(source), AGENT.StateName, AGENT.CurrentName, AGENT.BinName, AGENT.WrapperName),
  };
}

/** Makes the socket directory when it is missing, and says whether it is a directory of ours that nobody else can enter. */
export function ensureDir(dir: string): boolean {
  try {
    try {
      mkdirSync(dir, { mode: AGENT.DirMode });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    const st = lstatSync(dir);
    const uid = process.getuid?.();
    return st.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & AGENT.UnsafeModeBits) === 0;
  } catch {
    return false;
  }
}

function ask(socket: string, request: Record<string, unknown>, deadline: number): Promise<Reply> {
  return new Promise((resolve) => {
    const left = deadline - Date.now();
    if (left <= 0) return resolve({ status: "late" });
    let connected = false;
    let settled = false;
    let buffer = "";
    const conn = createConnection(socket);
    const finish = (reply: Reply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(reply);
    };
    const timer = setTimeout(() => finish({ status: "late" }), left);
    conn.setEncoding("utf8");
    conn.on("connect", () => {
      connected = true;
      conn.write(`${JSON.stringify(request)}\n`);
    });
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0 && buffer.length <= AGENT.ReplyMaxBytes) return;
      try {
        const value: unknown = JSON.parse(buffer.slice(0, end < 0 ? undefined : end));
        finish(isObject(value) ? { status: "reply", value } : { status: "broken" });
      } catch {
        finish({ status: "broken" });
      }
    });
    conn.on("error", () => finish({ status: connected ? "broken" : "down" }));
    conn.on("close", () => finish({ status: connected ? "broken" : "down" }));
  });
}

function startCommand(s: AgentSettings): [string, string[]] | undefined {
  if (s.entry) return existsSync(s.entry) ? [s.runtime || process.execPath, [s.entry, AGENT.AgentCommand]] : undefined;
  return existsSync(s.wrapper) ? ["sh", [s.wrapper, AGENT.AgentCommand]] : undefined;
}

/**
 * The start lock is a directory made with `mkdir`. One older than the stale age belongs to a process that died; it is taken over with
 * one `rename` (only one of several racers moves it), after a check that what was moved was stale.
 */
function takeLock(lock: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lock, { mode: AGENT.DirMode });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs <= AGENT.LockStaleMs) return false;
    } catch {
      continue;
    }
    const grave = `${lock}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(lock, grave);
    } catch {
      continue;
    }
    try {
      if (Date.now() - statSync(grave).mtimeMs <= AGENT.LockStaleMs) {
        try {
          renameSync(grave, lock);
        } catch {
          rmSync(grave, { recursive: true, force: true });
        }
        return false;
      }
    } catch {
      continue;
    }
    rmSync(grave, { recursive: true, force: true });
  }
  return false;
}

/** Starts the agent detached (once, under the lock) and asks it, retrying the connection until the deadline. */
async function askStarting(s: AgentSettings, request: Record<string, unknown>, deadline: number): Promise<Reply> {
  const command = startCommand(s);
  const locked = command !== undefined && takeLock(s.lock);
  let exited = false;
  try {
    if (locked && command) {
      const child = spawn(command[0], command[1], { detached: true, stdio: "ignore", env: process.env });
      (child as unknown as { on(e: string, l: () => void): unknown }).on("error", () => (exited = true));
      (child as unknown as { on(e: string, l: () => void): unknown }).on("exit", () => (exited = true));
      child.unref();
    }
    for (;;) {
      const reply = await ask(s.socket, request, deadline);
      if (reply.status !== "down" || command === undefined || (locked && exited) || Date.now() >= deadline) return reply;
      await sleep(AGENT.RetryMs);
    }
  } finally {
    if (locked) rmSync(s.lock, { recursive: true, force: true });
  }
}

/** The access token from the agent, starting the agent when it is not running. Never throws; never returns more than the header. */
export async function agentToken(s: AgentSettings, deadline: number): Promise<AgentToken> {
  // The token goes only to a gateway URL that is https (or loopback): nothing is asked for a URL that would send it in the clear.
  if (!s.secureUrl) return { ok: false, reason: AGENT.ReasonInsecureUrl };
  if (!ensureDir(s.dir)) return { ok: false, reason: "unsafe_dir" };
  const request = { op: AGENT.OpToken };
  let reply = await ask(s.socket, request, deadline);
  if (reply.status === "down") reply = await askStarting(s, request, deadline);
  if (reply.status === "late") return { ok: false, reason: "timeout" };
  if (reply.status !== "reply") return { ok: false, reason: "agent_unreachable" };
  const { ok, authorization, reason, definitive } = reply.value;
  if (ok === true && typeof authorization === "string" && AGENT.AuthorizationPattern.test(authorization)) return { ok: true, authorization };
  return { ok: false, reason: typeof reason === "string" && AGENT.ReasonPattern.test(reason) ? reason : "bad_answer", ...(definitive === true ? { definitive: true } : {}) };
}

/** Tells the agent to drop its access token (the server refused it). Waits a moment for the answer and ignores failure. */
export async function agentForget(s: AgentSettings): Promise<void> {
  await ask(s.socket, { op: AGENT.OpForget }, Date.now() + AGENT.ForgetWaitMs);
}

const sessionKey = (session: string | undefined): string => (session ?? AGENT.NoSession).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, AGENT.SessionKeyMax) || AGENT.NoSession;

/** True the first time it is called for this harness and session: a stamp file in the socket directory records it. */
export function noticeOnce(s: Pick<AgentSettings, "dir">, harness: string, session: string | undefined): boolean {
  if (!ensureDir(s.dir)) return false;
  try {
    closeSync(openSync(join(s.dir, `${AGENT.NoticePrefix}${harness}-${sessionKey(session)}`), "wx", AGENT.FileMode));
  } catch {
    return false;
  }
  try {
    for (const name of readdirSync(s.dir)) {
      if (name.startsWith(AGENT.NoticePrefix) && Date.now() - statSync(join(s.dir, name)).mtimeMs > AGENT.NoticeKeepMs) rmSync(join(s.dir, name), { force: true });
    }
  } catch {
    return true;
  }
  return true;
}
