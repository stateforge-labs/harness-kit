import { emitter } from "./emitter.ts";
import { spawn } from "node:child_process";
import { mkdir, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { probe } from "./agent.ts";
import { LOCK_NAME, prepareSocketDir, socketPath } from "./paths.ts";

const REQUEST_TIMEOUT_MS = 20_000;
const START_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 10_000;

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

async function takeLock(lock: string): Promise<boolean> {
  try {
    await mkdir(lock);
    return true;
  } catch {
    const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age <= STALE_LOCK_MS) return false;
    await rm(lock, { recursive: true, force: true });
    return mkdir(lock).then(() => true, () => false);
  }
}

/** Starts the agent detached (its own session, stdio on /dev/null) when none answers, and waits until it does. */
export async function ensureAgent(dir: string, options: { refreshAtStart?: boolean } = {}): Promise<void> {
  await prepareSocketDir(dir);
  if (await agentRunning(dir)) return;
  const lock = join(dir, LOCK_NAME);
  const mine = await takeLock(lock);
  try {
    if (mine && !(await agentRunning(dir))) {
      const script = process.argv[1];
      if (script === undefined) throw new Error("cannot tell which file starts the agent");
      const child = spawn(process.execPath, [...process.execArgv, script, "agent", ...(options.refreshAtStart === false ? ["--no-refresh"] : [])], { detached: true, stdio: "ignore", env: process.env });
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
    if (mine) await rm(lock, { recursive: true, force: true });
  }
}
