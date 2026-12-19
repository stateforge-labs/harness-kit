import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { AGENT } from "./agent-constants.ts";
import { agentSettings, ensureDir, noticeOnce, socketDir, takeLock, type AgentSettings } from "./agent-files.ts";

export { agentSettings, ensureDir, noticeOnce, socketDir, type AgentSettings };

export type AgentToken = { ok: true; authorization: string } | { ok: false; reason: string; /** The provider refused the stored login: only a new login helps. */ definitive?: boolean };

type Reply = { status: "reply"; value: Record<string, unknown> } | { status: "down" } | { status: "broken" } | { status: "late" };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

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

// ELF, and Mach-O 64-bit in either byte order: the first four bytes of the compiled binary.
const EXECUTABLE_MAGIC = [Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from([0xfe, 0xed, 0xfa, 0xcf])];

/** On the binary path `bin/harness-hooks` is the compiled binary (run directly); on the shim path it is the sh wrapper. */
function isCompiled(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(4);
    return readSync(fd, head, 0, 4, 0) === 4 && EXECUTABLE_MAGIC.some((magic) => magic.equals(head));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function startCommand(s: AgentSettings): [string, string[]] | undefined {
  if (s.entry) return existsSync(s.entry) ? [s.runtime || process.execPath, [s.entry, AGENT.AgentCommand]] : undefined;
  if (!existsSync(s.wrapper)) return undefined;
  return isCompiled(s.wrapper) ? [s.wrapper, [AGENT.AgentCommand]] : ["sh", [s.wrapper, AGENT.AgentCommand]];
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

