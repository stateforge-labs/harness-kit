import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// A stand-in for the login agent that implements socket op `hook` (contract C1 of docs/plans/g13-fast-hook-client/contract.md):
// it posts the payload to `upstream` and answers `{ok, status, body}`. In process: `startFakeHookAgent(...)`. As a program (what the
// binary starts on demand, through HOOK_AGENT_ENTRY): `bun fake-hook-agent.ts agent`, with FAKE_AGENT_UPSTREAM, FAKE_AGENT_NOT_LOGGED_IN
// and FAKE_AGENT_LOG (one line per request).

export interface HookRequest {
  op: string;
  harness?: string;
  body?: string;
  headers?: Record<string, string>;
}

export interface FakeHookAgentOptions {
  /** The directory that holds `agent.sock` (mode 0700). */
  dir: string;
  /** The hook server origin the agent posts to. */
  upstream?: string;
  /** Answers every hook with this line instead of calling `upstream` (a fixed answer, for the latency guard). */
  reply?: Record<string, unknown>;
  /** Answers `not_logged_in` to every hook. */
  notLoggedIn?: boolean;
  /** Waits this long before it answers (0: at once; `Infinity`: never). */
  delayMs?: number;
  /** Appends one line per request to this file. */
  log?: string;
  onStop?: () => void;
}

export interface FakeHookAgent {
  socket: string;
  requests: HookRequest[];
  stop(): void;
}

const encoder = new TextEncoder();

async function answerFor(o: FakeHookAgentOptions, request: HookRequest): Promise<Record<string, unknown>> {
  if (request.op === "stop") return { ok: true };
  if (request.op !== "hook") return { ok: false, reason: "bad_request" };
  if (o.reply) return o.reply;
  if (o.notLoggedIn) return { ok: false, reason: "not_logged_in" };
  try {
    const res = await fetch(`${o.upstream}/hook/${request.harness}`, { method: "POST", headers: { "content-type": "application/json", ...request.headers }, body: request.body });
    return { ok: true, status: res.status, body: await res.text() };
  } catch {
    return { ok: false, reason: "upstream_unreachable" };
  }
}

export function startFakeHookAgent(o: FakeHookAgentOptions): FakeHookAgent {
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  chmodSync(o.dir, 0o700);
  const socket = join(o.dir, "agent.sock");
  if (existsSync(socket)) rmSync(socket);
  const requests: HookRequest[] = [];
  const listener = Bun.listen<{ buffer: string }>({
    unix: socket,
    socket: {
      open(conn) {
        conn.data = { buffer: "" };
      },
      data(conn, chunk) {
        conn.data.buffer += chunk.toString();
        const end = conn.data.buffer.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(conn.data.buffer.slice(0, end)) as HookRequest;
        conn.data.buffer = "";
        requests.push(request);
        if (o.log) appendFileSync(o.log, `${request.op}\n`);
        void (async () => {
          if (o.delayMs === Infinity) return;
          if (o.delayMs) await Bun.sleep(o.delayMs);
          const answer = await answerFor(o, request);
          conn.write(encoder.encode(`${JSON.stringify(answer)}\n`));
          conn.end();
          if (request.op === "stop") o.onStop?.();
        })();
      },
      error() {},
    },
  });
  chmodSync(socket, 0o600);
  return { socket, requests, stop: () => listener.stop(true) };
}

if (import.meta.main && process.argv[2] === "agent") {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const dir = runtime ? join(runtime, "harness-hooks") : join(process.env.TMPDIR || "/tmp", `harness-hooks-${process.getuid?.() ?? 0}`);
  setTimeout(() => process.exit(0), Number(process.env.FAKE_AGENT_IDLE_MS ?? "30000")).unref?.();
  startFakeHookAgent({ dir, upstream: process.env.FAKE_AGENT_UPSTREAM, ...(process.env.FAKE_AGENT_NEVER === "1" ? { delayMs: Infinity } : {}), notLoggedIn: process.env.FAKE_AGENT_NOT_LOGGED_IN === "1", log: process.env.FAKE_AGENT_LOG, onStop: () => process.exit(0) });
  if (process.env.FAKE_AGENT_LOG) appendFileSync(process.env.FAKE_AGENT_LOG, "started\n");
}
