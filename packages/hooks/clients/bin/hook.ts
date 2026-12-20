// The hook path of the compiled binary. Bun-native I/O only (Bun.stdin, Bun.write, Bun.connect, Bun.spawn): no process.stdin/stdout,
// node:net, node:stream or zod (they cost 15-20 ms at start). Everything else is loaded with import() when it is needed.
import { rmSync } from "node:fs";
import { shimEnv, type ShimEnv } from "../../src/env.ts";
import { AGENT } from "../shim/agent-constants.ts";
import { agentSettings, ensureDir, noticeOnce, takeLock, type AgentSettings } from "../shim/agent-files.ts";
import { envClaimHeaders } from "../shim/claims.ts";
import { dropHeldLocks, dropLock, holdLock } from "./held-locks.ts";
import { noLoginNotice } from "../shim/agent-constants.ts";
import {
  COMPILED_PREFIX,
  DIRECT_BUDGET_MS,
  EMPTY_ANSWER,
  FAIL_CLOSED_HARNESSES,
  HTTP_OK,
  NOTICE_REASONS,
  OP_HOOK,
  REASON_BAD_REQUEST,
  ReplyStatus,
  SESSION_START,
} from "./constants.ts";

type Reply = { status: typeof ReplyStatus.Reply; value: Record<string, unknown> } | { status: typeof ReplyStatus.Down | typeof ReplyStatus.Broken | typeof ReplyStatus.Late };

/** The hook cannot get an answer from the server; `notice` is the one line to show once per session. */
export class HookFailure extends Error {
  constructor(
    message: string,
    readonly notice?: string,
  ) {
    super(message);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** One request line to the agent socket, one answer line back. `down`: nobody listens. */
function ask(socket: string, request: string, deadline: number): Promise<Reply> {
  return new Promise((resolve) => {
    const left = deadline - Date.now();
    if (left <= 0) return resolve({ status: ReplyStatus.Late });
    const out = new TextEncoder().encode(`${request}\n`);
    const decoder = new TextDecoder();
    let sent = 0;
    let connected = false;
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => finish({ status: ReplyStatus.Late }), left);
    const finish = (reply: Reply, conn?: { end(): void }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn?.end();
      resolve(reply);
    };
    const flush = (conn: { write(data: Uint8Array): number }): void => {
      if (sent < out.length) sent += conn.write(out.subarray(sent));
    };
    Bun.connect({
      unix: socket,
      socket: {
        open(conn) {
          connected = true;
          flush(conn);
        },
        drain: flush,
        data(conn, chunk) {
          buffer += decoder.decode(chunk, { stream: true });
          const end = buffer.indexOf("\n");
          if (end < 0) return;
          try {
            const value: unknown = JSON.parse(buffer.slice(0, end));
            finish(isObject(value) ? { status: ReplyStatus.Reply, value } : { status: ReplyStatus.Broken }, conn);
          } catch {
            finish({ status: ReplyStatus.Broken }, conn);
          }
        },
        error: () => finish({ status: connected ? ReplyStatus.Broken : ReplyStatus.Down }),
        close: () => finish({ status: connected ? ReplyStatus.Broken : ReplyStatus.Down }),
        connectError: () => finish({ status: ReplyStatus.Down }),
      },
    }).catch(() => finish({ status: ReplyStatus.Down }));
  });
}

/** `[<self>, "agent"]`: the compiled binary starts itself; a source run (development) starts the same script with the same runtime. */
function selfAgentCommand(agent: AgentSettings): string[] {
  if (agent.entry) return [agent.runtime || process.execPath, agent.entry, AGENT.AgentCommand];
  return Bun.main.startsWith(COMPILED_PREFIX) ? [process.execPath, AGENT.AgentCommand] : [process.execPath, Bun.main, AGENT.AgentCommand];
}

/** Starts the agent detached (once, under the start lock) and asks it, retrying the connection until `until` (the answer may take until `deadline`). */
async function askStarting(agent: AgentSettings, request: string, deadline: number, until: number): Promise<Reply> {
  const command = selfAgentCommand(agent);
  const entryMissing = agent.entry !== "" && !(await Bun.file(agent.entry).exists());
  const locked = !entryMissing && takeLock(agent.lock);
  let exited = false;
  if (locked) holdLock(agent.lock);
  try {
    if (locked) {
      const child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: process.env, detached: true, onExit: () => void (exited = true) });
      child.unref();
    }
    for (;;) {
      const reply = await ask(agent.socket, request, deadline);
      if (reply.status !== ReplyStatus.Down || entryMissing || (locked && exited) || Date.now() >= until) return reply;
      await sleep(AGENT.RetryMs);
    }
  } finally {
    if (locked) {
      rmSync(agent.lock, { recursive: true, force: true });
      dropLock(agent.lock);
    }
  }
}

function parseAnswer(text: string): string {
  const trimmed = text.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new HookFailure("server answer is not JSON");
  }
  if (!isObject(parsed)) throw new HookFailure("server answer is not a JSON object");
  return trimmed;
}

/** The answer text from an agent reply, or the reason it is not one. A reply of `undefined` means "go direct". */
function fromReply(reply: Reply): string | undefined {
  if (reply.status === ReplyStatus.Late) throw new HookFailure("timeout");
  if (reply.status !== ReplyStatus.Reply) return undefined;
  const { ok, status, body, reason, definitive } = reply.value;
  if (ok === true) {
    if (status !== HTTP_OK || typeof body !== "string") throw new HookFailure(`server answered ${String(status)}`);
    return parseAnswer(body);
  }
  const why = typeof reason === "string" && AGENT.ReasonPattern.test(reason) ? reason : "bad_answer";
  if (why === REASON_BAD_REQUEST) return undefined;
  throw new HookFailure(`agent: ${why}`, NOTICE_REASONS.has(why) ? noLoginNotice({ reason: why, ...(definitive === true ? { definitive: true } : {}) }) : undefined);
}

/** The agent relays the hook: socket op `hook`, the agent being started when it is down. `undefined`: ask the server directly. */
async function viaAgent(harness: string, body: string, env: ShimEnv, agent: AgentSettings, deadline: number): Promise<string | undefined> {
  if (!agent.secureUrl) throw new HookFailure("the hook URL is not https", noLoginNotice({ reason: AGENT.ReasonInsecureUrl }));
  if (!ensureDir(agent.dir)) return undefined;
  const request = JSON.stringify({ op: OP_HOOK, harness, body, headers: envClaimHeaders(env), ...(env.failClosed ? { failClosed: true } : {}) });
  const first = await ask(agent.socket, request, deadline);
  if (first.status !== ReplyStatus.Down) return fromReply(first);
  const direct = Math.min(DIRECT_BUDGET_MS, Math.floor(env.timeoutMs / 2));
  return fromReply(await askStarting(agent, request, deadline, deadline - direct));
}

async function forward(harness: string, body: string, env: ShimEnv, agent: AgentSettings, deadline: number): Promise<string> {
  const relayed = agent.enabled ? await viaAgent(harness, body, env, agent, deadline) : undefined;
  if (relayed !== undefined) return relayed;
  const { directHook } = await import("./direct.ts");
  return directHook(harness, body, env, agent, deadline);
}

async function fallback(harness: string, body: string, env: ShimEnv | undefined): Promise<string> {
  if (!env?.failClosed || !(harness in FAIL_CLOSED_HARNESSES)) return EMPTY_ANSWER;
  const { failClosedAnswer } = await import("./answer.ts");
  return failClosedAnswer(harness, body, env.denyReason);
}

/** Adds the notice to the fallback answer, once per harness session (Claude: `systemMessage`; Codex: a stderr line at SessionStart). */
async function announce(harness: string, body: string, out: string, agent: AgentSettings, notice: string): Promise<string> {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    payload = undefined;
  }
  const session = isObject(payload) && typeof payload.session_id === "string" ? payload.session_id : undefined;
  const event = isObject(payload) ? payload.hook_event_name : undefined;
  if (harness === FAIL_CLOSED_HARNESSES.codex) {
    if (event === SESSION_START && noticeOnce(agent, harness, session)) await Bun.write(Bun.stderr, `${notice}\n`);
    return out;
  }
  if (harness !== FAIL_CLOSED_HARNESSES.claude || !noticeOnce(agent, harness, session)) return out;
  try {
    const answer: unknown = JSON.parse(out);
    return isObject(answer) ? JSON.stringify({ ...answer, systemMessage: notice }) : out;
  } catch {
    return out;
  }
}

/** The relay notice (see relay-watch.ts) added to an answer as `systemMessage`; the answer when there is none or it is late. */
async function withRelayNotice(out: string, watch: Promise<string | undefined> | undefined, deadline: number): Promise<string> {
  if (watch === undefined) return out;
  const notice = await Promise.race([watch, sleep(Math.max(0, deadline - Date.now())).then((): undefined => undefined)]);
  if (notice === undefined) return out;
  try {
    const answer: unknown = JSON.parse(out);
    if (!isObject(answer)) return out;
    const before = typeof answer.systemMessage === "string" && answer.systemMessage !== "" ? `${answer.systemMessage}\n` : "";
    return JSON.stringify({ ...answer, systemMessage: `${before}${notice}` });
  } catch {
    return out;
  }
}

/**
 * Runs one hook: stdin payload -> the answer text. Never throws, never takes longer than the deadline (the stdin read is inside it:
 * a harness that leaves stdin open gets the fallback answer, not a hang).
 */
export async function runHook(harness: string, event?: string): Promise<string> {
  let body = "";
  let env: ShimEnv | undefined;
  let agent: AgentSettings | undefined;
  let watch: Promise<string | undefined> | undefined;
  let deadline = Date.now();
  try {
    const shim = shimEnv();
    env = shim; // before anything else that can throw: a closed client must deny then too
    const settings = agentSettings();
    agent = settings;
    deadline = Date.now() + shim.timeoutMs;
    const expired = sleep(Math.max(0, deadline - Date.now())).then((): never => {
      throw new HookFailure("timeout");
    });
    expired.catch(() => undefined);
    const answer = (async (): Promise<string> => {
      body = await Bun.stdin.text();
      if (harness === FAIL_CLOSED_HARNESSES.claude && event === SESSION_START) {
        watch = import("./relay-watch.ts").then((m) => m.watchRelay(body, settings)).catch((): undefined => undefined);
      }
      return forward(harness, body, shim, settings, deadline);
    })();
    answer.catch(() => undefined);
    return await withRelayNotice(await Promise.race([answer, expired]), watch, deadline);
  } catch (err) {
    dropHeldLocks();
    env ??= (() => { try { return shimEnv(); } catch { return undefined; } })();
    // a failure before the payload was read: the event name from the command line is all there is to refuse by
    const refuse = body === "" && event ? JSON.stringify({ hook_event_name: event }) : body;
    let out = await fallback(harness, refuse, env).catch(() => EMPTY_ANSWER);
    if (err instanceof HookFailure && err.notice && agent) out = await announce(harness, body, out, agent, err.notice).catch(() => out);
    out = await withRelayNotice(out, watch, deadline).catch(() => out);
    if (env?.debug) await Bun.write(Bun.stderr, `harness-hooks hook: failing ${env.failClosed ? "closed" : "open"} (${err instanceof HookFailure ? err.message : "unexpected error"})\n`);
    return out;
  }
}
