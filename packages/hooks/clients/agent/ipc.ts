import { emitter } from "./emitter.ts";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { join } from "node:path";
import { probe } from "./agent.ts";
import { releaseLock, takeLock } from "./lock.ts";
import { LOCK_NAME, prepareSocketDir, socketPath } from "./paths.ts";
import type { AuthSettings } from "./settings.ts";

const REQUEST_TIMEOUT_MS = 20_000;
const START_TIMEOUT_MS = 5000;
/** Bun names the files inside a compiled executable like this. */
const COMPILED_PREFIX = "/$bunfs/";

/** One request, one answer, on the agent's socket. Rejects when no agent answers. */
export function ask(dir: string, request: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(dir));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("the agent did not answer in time")));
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

/** Tells a running agent to stop and waits until its socket stops answering (it first finishes a refresh in flight). Does nothing when none runs. */
export async function stopAgent(dir: string): Promise<void> {
  if (!(await agentRunning(dir))) return;
  await ask(dir, { op: "stop" }).catch(() => undefined);
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline && (await agentRunning(dir))) await new Promise((r) => setTimeout(r, 25));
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
