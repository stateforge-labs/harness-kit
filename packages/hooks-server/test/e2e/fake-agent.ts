import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

// A stand-in for the login agent: it speaks the socket protocol of docs/plans/g12-login-agent/contract.md and nothing else.
// In process: `startFakeAgent(...)`. As a program (what the shim starts on demand, through HOOK_AGENT_ENTRY): `bun fake-agent.ts agent`,
// with FAKE_AGENT_JWT (empty: not logged in) and FAKE_AGENT_LOG (a file that gets one line per request).

export interface FakeAgentOptions {
  /** The directory that holds `agent.sock` (mode 0700). */
  dir: string;
  /** The access token it hands out; `null` answers `not_logged_in`. */
  jwt: string | null;
  /** Appends the op of every request to this file. */
  log?: string;
  /** Runs after a `stop` request is answered (the program form exits; the in-process form keeps running). */
  onStop?: () => void;
}

export interface FakeAgent {
  socket: string;
  /** The ops it received, in order. */
  ops: string[];
  stop(): Promise<void>;
}

const exp = (): number => Math.floor(Date.now() / 1000) + 3600;

function answer(op: unknown, jwt: string | null, state: { forgotten: number }): Record<string, unknown> {
  switch (op) {
    case "token":
      return jwt === null ? { ok: false, reason: "not_logged_in" } : { ok: true, authorization: `Bearer ${jwt}`, exp: exp() };
    case "status":
      return jwt === null ? { ok: false, reason: "not_logged_in" } : { ok: true, user: "fake-user", exp: exp() };
    case "forget":
      state.forgotten++;
      return { ok: true };
    case "set":
    case "stop":
      return { ok: true };
    default:
      return { ok: false, reason: "unknown_op" };
  }
}

export async function startFakeAgent(o: FakeAgentOptions): Promise<FakeAgent> {
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  chmodSync(o.dir, 0o700);
  const socket = join(o.dir, "agent.sock");
  if (existsSync(socket)) rmSync(socket);
  const ops: string[] = [];
  const state = { forgotten: 0 };
  const server: Server = createServer((conn) => {
    let buffer = "";
    conn.setEncoding("utf8");
    conn.on("error", () => undefined);
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      let request: { op?: unknown } = {};
      try {
        request = JSON.parse(buffer.slice(0, end));
      } catch {
        request = {};
      }
      const op = String(request.op);
      ops.push(op);
      if (o.log) appendFileSync(o.log, `${op}\n`);
      conn.end(`${JSON.stringify(answer(op, o.jwt, state))}\n`, () => {
        if (op === "stop") o.onStop?.();
      });
    });
  });
  await new Promise<void>((done, fail) => {
    (server as unknown as { on(e: string, l: (err: Error) => void): unknown }).on("error", fail);
    server.listen(socket, () => {
      chmodSync(socket, 0o600);
      done();
    });
  });
  return {
    socket,
    ops,
    stop: () => new Promise<void>((done) => server.close(() => done())),
  };
}

if (import.meta.main && process.argv[2] === "agent") {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const dir = runtime ? join(runtime, "harness-hooks") : join(process.env.TMPDIR || "/tmp", `harness-hooks-${process.getuid?.() ?? 0}`);
  const startDelay = Number(process.env.FAKE_AGENT_START_MS ?? "0");
  if (startDelay > 0) await Bun.sleep(startDelay);
  const idleMs = Number(process.env.FAKE_AGENT_IDLE_MS ?? "30000");
  setTimeout(() => process.exit(0), idleMs).unref?.();
  await startFakeAgent({ dir, jwt: process.env.FAKE_AGENT_JWT || null, log: process.env.FAKE_AGENT_LOG, onStop: () => process.exit(0) });
  if (process.env.FAKE_AGENT_LOG) appendFileSync(process.env.FAKE_AGENT_LOG, "started\n");
}
