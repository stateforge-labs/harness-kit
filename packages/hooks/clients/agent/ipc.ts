import { emitter } from "./emitter.ts";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { join } from "node:path";
import { probe } from "./agent.ts";
import { releaseLock, takeLock } from "./lock.ts";
import { LOCK_NAME, prepareSocketDir, socketPath } from "./paths.ts";
import type { AuthSettings } from "./settings.ts";

const REQUEST_TIMEOUT_MS = 20_000;
const ASK_TIMEOUT_MESSAGE = "the agent did not answer in time";
const START_TIMEOUT_MS = 5000;
/** Bun names the files inside a compiled executable like this. */
const COMPILED_PREFIX = "/$bunfs/";

/** One request, one answer, on the agent's socket. Rejects when no agent answers. */
export function ask(dir: string, request: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(dir));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(ASK_TIMEOUT_MESSAGE)));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => (buffer += chunk));
    socket.on("close", () => {
      try {
        const answer: unknown = JSON.parse(buffer);
        if (typeof answer === "object" && answer !== null) resolve(answer as Record<string, unknown>);
        else reject(new Error("the agent sent an unreadable answer"));
      } catch {
        reject(new Error("the agent sent an unreadable answer"));
      }
    });
  });
}

export const agentRunning = (dir: string): Promise<boolean> => probe(socketPath(dir));

const STOP_WAIT_MS = 30_000;
const STOP_REPLY_MS = 3000;
const STOP_POLL_MS = 25;

const isPid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 1;

/** True while a process with this pid exists (signal 0 only looks). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Tells a running agent to stop and waits until that process has exited (it first finishes a refresh in flight). Does nothing when none
 * runs. The wait is on the pid in the reply, not on "does a connect succeed": under socket activation the service manager owns the socket,
 * so a connect always succeeds (and starts the service again). An agent that sends no pid (an older one, never activated) is waited for
 * by connecting. Resolves false when the agent is still running at the end of the bound.
 */
export async function stopAgent(dir: string, lenient = false): Promise<boolean> {
  const deadline = Date.now() + STOP_WAIT_MS;
  // The reply may come late (an agent that is busy with a refresh): it is waited for within the same bound, and the pid after it.
  let reply: Record<string, unknown>;
  try {
    reply = await ask(dir, { op: "stop" }, lenient ? STOP_REPLY_MS : STOP_WAIT_MS);
  } catch (error) {
    // A refused connection means no agent runs; a missing answer means one runs and has not stopped. A lenient call (the second round of
    // a logout) takes a socket that accepts but never answers as "nothing runs": a socket unit keeps the socket open without a process.
    return lenient || !(error instanceof Error && error.message === ASK_TIMEOUT_MESSAGE);
  }
  if (isPid(reply.pid)) {
    while (Date.now() < deadline && pidAlive(reply.pid)) await new Promise((r) => setTimeout(r, STOP_POLL_MS));
    return !pidAlive(reply.pid);
  }
  while (Date.now() < deadline && (await agentRunning(dir))) await new Promise((r) => setTimeout(r, STOP_POLL_MS));
  return !(await agentRunning(dir));
}

/**
 * Starts the agent detached (its own session, stdio on /dev/null) when none answers, and waits until it does. The agent gets the
 * issuer and client id of the caller as flags, so a `--issuer` given to the CLI also reaches the agent.
 */
export async function ensureAgent(dir: string, settings: Pick<AuthSettings, "issuer" | "clientId">, options: { refreshAtStart?: boolean } = {}): Promise<void> {
  await prepareSocketDir(dir);
  if (await agentRunning(dir)) return;
  const lock = join(dir, LOCK_NAME);
  const mine = await takeLock(lock);
  try {
    if (mine && !(await agentRunning(dir))) {
      const script = process.argv[1];
      if (script === undefined) throw new Error("cannot tell which file starts the agent");
      // A compiled binary is its own program (`<self> agent`); a script is started again with its runtime.
      const self = script.startsWith(COMPILED_PREFIX) ? [] : [...process.execArgv, script];
      const child = spawn(process.execPath, [...self, "agent", "--issuer", settings.issuer, "--client-id", settings.clientId, ...(options.refreshAtStart === false ? ["--no-refresh"] : [])], { detached: true, stdio: "ignore", env: process.env });
      emitter(child).on("error", () => undefined);
      child.unref();
    }
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await agentRunning(dir)) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("the agent did not start; run 'harness-hooks agent' in a terminal to see why");
  } finally {
    if (mine) await releaseLock(lock);
  }
}
