import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { packageVersion } from "@stateforge-labs/harness-hooks";
import { buildCli, installSecretToolStub, makeSandbox, type Sandbox } from "./agent-kit.ts";
import { startFakeAuthentik, type FakeAuthentik } from "./fake-authentik.ts";
import { eventually, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { compileBinary } from "../../scripts/lib/compile-binary.ts";

// G13 contract C8 and C9 (docs/plans/g13-fast-hook-client/contract.md): the agent under socket activation (systemd-socket-activate hands
// it both listening fds exactly as a socket unit does), the relay's HTTP/1.1 parser, and the login the agent keeps when the OS starts it.
// The real CLI and agent, a fake Authentik, the real hooks-server behind a recorder.

const NOTICE = "harness-hooks: not logged in; run 'harness-hooks login'";
const KEY = randomBytes(32).toString("hex");
const MIB = 1024 * 1024;
const ACTIVATE = "systemd-socket-activate";
const ACTIVATE_SCRIPT = 'sock=$1; port=$2; shift 2; exec systemd-socket-activate -l "$sock" -l "127.0.0.1:$port" --fdname=agent:relay "$@"';
const LISTEN_TIMEOUT_MS = 10_000;

const root = join(tmpdir(), `hh-act-${crypto.randomUUID().slice(0, 8)}`);
const binary = join(root, "harness-hooks");
let server: RunningServer;
let front: ReturnType<typeof Bun.serve>;
const seen: { path: string; authorization: string | null; session?: string }[] = [];

beforeAll(async () => {
  if (Bun.which(ACTIVATE) === null) {
    throw new Error(`${ACTIVATE} is required by these tests and was not found on PATH (Debian/Ubuntu: apt-get install systemd; it lives in /usr/bin)`);
  }
  mkdirSync(root, { recursive: true });
  await compileBinary(`bun-${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`, binary, `${packageVersion()}+dev`);
  server = await startServer();
  front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      let session: string | undefined;
      try {
        session = (JSON.parse(text) as { session_id?: string }).session_id;
      } catch {
        session = undefined;
      }
      seen.push({ path: url.pathname, authorization: req.headers.get("authorization"), session });
      return await fetch(`${server.base}${url.pathname}`, { method: req.method, headers: { "content-type": "application/json" }, body: text });
    },
  });
}, 120_000);
afterAll(async () => {
  await server?.stop();
  await front?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

interface Rig {
  box: Sandbox;
  fake: FakeAuthentik;
  port: number;
  base: string;
}

const rigs: Rig[] = [];
const procs: Array<{ kill(): void }> = [];
const sockets: Socket[] = [];
afterEach(async () => {
  seen.length = 0;
  for (const s of sockets.splice(0)) s.destroy();
  for (const p of procs.splice(0)) p.kill();
  for (const r of rigs.splice(0)) {
    await r.box.cleanup();
    await r.fake.stop();
  }
});

// A port is not handed out twice in one run: fetch keeps connections, and a reused port would meet a dead one.
const handedOut = new Set<number>();
async function freePort(): Promise<number> {
  for (;;) {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = probe.port ?? 0;
    await probe.stop(true);
    if (!handedOut.has(port)) return handedOut.add(port) && port;
  }
}

async function stopAgent(box: Sandbox): Promise<void> {
  await box.ask({ op: "stop" }).catch(() => undefined);
  await eventually(async () => ((await box.agentUp()) ? undefined : true));
}

/** A private machine with a relay key; `login` stores a login (and stops the agent that the login command started). */
async function rig(options: { env?: Record<string, string>; login?: boolean } = {}): Promise<Rig> {
  const fake = startFakeAuthentik();
  const port = await freePort();
  const box = await makeSandbox(fake, { HOOK_URL: front.url.origin, HOOK_RELAY_PORT: String(port), ...options.env });
  const r: Rig = { box, fake, port, base: `http://127.0.0.1:${port}` };
  rigs.push(r);
  await mkdir(box.configDir, { recursive: true, mode: 0o700 });
  await writeFile(join(box.configDir, "relay.key"), `${KEY}\n`, { mode: 0o600 });
  if (options.login !== false) {
    expect((await box.cli(["login", "--no-browser"])).code).toBe(0);
    await stopAgent(box);
  }
  return r;
}

const payload = (session: string) => variant(fixture("claude", "PreToolUse"), {}, session);
const relayPost = (r: Rig, session: string, headers: Record<string, string> = { "x-harness-hooks-key": KEY }) =>
  fetch(`${r.base}/hook/claude`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload(session)) });
const loginNeededPath = (r: Rig) => join(r.box.root, "state", "harness-hooks", "login-needed");

interface Activated {
  proc: ReturnType<typeof Bun.spawn>;
  stderr: () => string;
  exited: Promise<number>;
}

/** systemd-socket-activate starts the program with an empty environment; `-E NAME` passes a variable it has itself. */
const passEnv = (env: Record<string, string>): string[] => Object.keys(env).flatMap((name) => ["-E", name]);

/** What a socket unit does: listens on the agent socket and the relay port, and starts the program on the first connection. */
async function activator(r: Rig, program: string[], options: { mode?: number; relayPort?: number } = {}): Promise<Activated> {
  mkdirSync(r.box.socketDir, { recursive: true, mode: 0o700 });
  chmodSync(r.box.socketDir, 0o700);
  const proc = Bun.spawn(["sh", "-c", ACTIVATE_SCRIPT, "sh", r.box.socket, String(options.relayPort ?? r.port), ...passEnv(r.box.env), ...program], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  procs.push(proc);
  let text = "";
  const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  };
  void pump(proc.stderr as ReadableStream<Uint8Array>);
  void pump(proc.stdout as ReadableStream<Uint8Array>);
  await eventually(async () => ((text.match(/Listening on/g) ?? []).length >= 2 ? true : undefined), LISTEN_TIMEOUT_MS);
  // The tool ignores the umask; a unit's SocketMode=0600 is a chmod too.
  chmodSync(r.box.socket, options.mode ?? 0o600);
  return { proc, stderr: () => text, exited: proc.exited };
}

const bundleProgram = async (): Promise<string[]> => [process.execPath, await buildCli(), "agent"];

/** Stops the unit's leftovers the way a socket unit would keep them: the stale socket path stays until it is replaced. */
function dropStaleSocket(r: Rig): void {
  rmSync(r.box.socket, { force: true });
}

describe("the agent under socket activation (C8)", () => {
  test.each(["binary", "bundle"] as const)("%s: op socket and relay answer on the inherited fds; guards hold; idle exit leaves the socket; the next connection starts it again", async (kind) => {
    const r = await rig({ env: { HOOK_AGENT_IDLE_S: "1" } });
    const program = kind === "binary" ? [binary, "agent"] : await bundleProgram();
    const first = await activator(r, program);
    // The first connection starts the program; the agent serves its inherited op socket.
    const status = await r.box.ask({ op: "status" });
    expect(status.ok).toBe(true);
    expect(status.user).toBe("alice");
    expect(((await r.box.ask({ op: "relay" })).relay as { state: string; inherited?: boolean }).inherited).toBe(true);

    // The relay answers through the inherited fd; the peer-uid check (on by default) passes for this user.
    const ok = await relayPost(r, "act-1", { "x-harness-hooks-key": KEY });
    expect(ok.status).toBe(200);
    expect(typeof (await ok.json())).toBe("object");
    expect(seen.map((s) => s.path)).toEqual(["/hook/claude"]);
    expect(seen[0]!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
    expect((await relayPost(r, "act-1", { "x-harness-hooks-key": "f".repeat(64) })).status).toBe(403);
    expect((await relayPost(r, "act-1", {})).status).toBe(403);
    expect((await relayPost(r, "act-1", { "x-harness-hooks-key": KEY, origin: "http://evil.example.test" })).status).toBe(403);
    const wrongHost = await rawOnce(r.port, `POST /hook/claude HTTP/1.1\r\nhost: localhost:${r.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-length: 2\r\n\r\n{}`);
    expect(wrongHost.status).toBe(403);
    const cli = await r.box.cli(["status"]);
    expect(cli.stderr).toContain(`relay: listening on 127.0.0.1:${r.port} (socket from the service manager)`);

    // No lock is taken, and the path is the service manager's: it is still there after the agent has exited on idle.
    await expect(stat(join(r.box.socketDir, "listen.lock"))).rejects.toBeDefined();
    expect(await first.exited).toBe(0);
    expect(lstatSync(r.box.socket).isSocket()).toBe(true);
    await expect(r.box.ask({ op: "status" })).rejects.toBeDefined();

    // The next connection starts the program again (here a new activator on the same names; a socket unit keeps the socket itself).
    dropStaleSocket(r);
    const second = await activator(r, program);
    const t0 = performance.now();
    const cold = await relayPost(r, "act-2");
    const coldMs = performance.now() - t0;
    expect(cold.status).toBe(200);
    expect(typeof (await cold.json())).toBe("object");
    console.log(`cold relay hook after idle exit (${kind}, started by the connection): ${coldMs.toFixed(0)} ms, ${seen.length > 1 ? "forwarded with the token" : "answered while the refresh ran (warming)"}`);
    await r.box.ask({ op: "stop" });
    expect(await second.exited).toBe(0);
  }, 60_000);

  test("an inherited op socket with the wrong mode is not served: the agent exits with the reason", async () => {
    const r = await rig();
    const act = await activator(r, [binary, "agent"], { mode: 0o644 });
    await r.box.ask({ op: "status" }).catch(() => undefined);
    expect(await act.exited).toBe(1);
    expect(act.stderr()).toContain("the inherited agent socket is not served");
    expect(act.stderr()).toContain("mode 600");
  });

  test("an inherited relay socket that is not 127.0.0.1:<HOOK_RELAY_PORT> is not served, and status says why", async () => {
    const r = await rig();
    const other = await freePort();
    await activator(r, [binary, "agent"], { relayPort: other });
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    const relay = (await r.box.ask({ op: "relay" })).relay as { state: string; reason: string };
    expect(relay.state).toBe("inherited_invalid");
    expect(relay.reason).toContain(`is not 127.0.0.1:${r.port}`);
    expect((await r.box.cli(["status"])).stderr).toContain("relay: the inherited socket is not served");
  });

  test("LISTEN_PID of another process: the fds are ignored and the agent listens on its own socket and port", async () => {
    const r = await rig();
    const agent = await r.box.startCli(["agent"], { env: { LISTEN_PID: "1", LISTEN_FDS: "2", LISTEN_FDNAMES: "agent:relay" } });
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    expect(((await r.box.ask({ op: "relay" })).relay as { state: string; port: number })).toEqual({ state: "listening", port: r.port });
    expect((await relayPost(r, "act-pid")).status).toBe(200);
    await r.box.ask({ op: "stop" });
    expect((await agent.result()).code).toBe(0);
    // Its own socket is removed on exit, as before.
    await expect(stat(r.box.socket)).rejects.toBeDefined();
  });
});

// A raw HTTP/1.1 client: one request or several on one connection, and the answers read by content-length.
class Http {
  private text = "";
  closed = false;
  private constructor(readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (this.text += chunk));
    socket.on("close", () => (this.closed = true));
    socket.on("error", () => (this.closed = true));
    sockets.push(socket);
  }
  static async open(port: number): Promise<Http> {
    const socket = createConnection(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => (socket.once("connect", () => resolve()), socket.once("error", reject)));
    return new Http(socket);
  }
  send(text: string): void {
    this.socket.write(text);
  }
  async response(): Promise<{ status: number; head: string; body: string }> {
    return eventually(async () => {
      const at = this.text.indexOf("\r\n\r\n");
      if (at < 0) return this.closed && this.text === "" ? { status: 0, head: "", body: "" } : undefined;
      const head = this.text.slice(0, at);
      const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
      if (this.text.length < at + 4 + length) return undefined;
      const body = this.text.slice(at + 4, at + 4 + length);
      this.text = this.text.slice(at + 4 + length);
      return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0), head, body };
    }, 10_000);
  }
  async waitClosed(ms = 3000): Promise<boolean> {
    return eventually(async () => (this.closed ? true : undefined), ms).catch(() => false);
  }
}

async function rawOnce(port: number, text: string): Promise<{ status: number; head: string; body: string }> {
  const http = await Http.open(port);
  http.send(text);
  return http.response();
}

describe("the relay's HTTP/1.1 parser (C8)", () => {
  async function relayRig(): Promise<Rig> {
    const r = await rig();
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    return r;
  }
  const post = (r: Rig, body: string, over: Record<string, string | null> = {}, line = "POST /hook/claude HTTP/1.1"): string => {
    const headers: Record<string, string | null> = { host: `127.0.0.1:${r.port}`, "x-harness-hooks-key": KEY, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...over };
    const lines = Object.entries(headers).filter((e): e is [string, string] => e[1] !== null).map(([k, v]) => `${k}: ${v}`);
    return `${line}\r\n${lines.join("\r\n")}\r\n\r\n${body}`;
  };
  const body = (session: string) => JSON.stringify(payload(session));

  test("HTTP/1.0 and HTTP/2.0 are 505; a header block over 16 KiB is 431; no content-length is 411; over 8 MiB is 413; transfer-encoding is 501", async () => {
    const r = await relayRig();
    expect((await rawOnce(r.port, post(r, "{}", {}, "POST /hook/claude HTTP/1.0"))).status).toBe(505);
    expect((await rawOnce(r.port, post(r, "{}", {}, "POST /hook/claude HTTP/2.0"))).status).toBe(505);
    expect((await rawOnce(r.port, post(r, "{}", { "x-pad": "a".repeat(17 * 1024) }))).status).toBe(431);
    expect((await rawOnce(r.port, post(r, "{}", { "content-length": null }))).status).toBe(411);
    expect((await rawOnce(r.port, post(r, "", { "content-length": String(8 * MIB + 1) }))).status).toBe(413);
    expect((await rawOnce(r.port, post(r, "{}", { "transfer-encoding": "chunked", "content-length": null }))).status).toBe(501);
    expect(seen).toHaveLength(0);
  });

  test("a head that never ends is 431 once it is over 16 KiB", async () => {
    const r = await relayRig();
    const http = await Http.open(r.port);
    http.send(`POST /hook/claude HTTP/1.1\r\nx-pad: ${"a".repeat(17 * 1024)}`);
    expect((await http.response()).status).toBe(431);
    expect(await http.waitClosed()).toBe(true);
  });

  test("other methods are 405, other paths 404, a malformed request is 400 and the connection closes", async () => {
    const r = await relayRig();
    expect((await rawOnce(r.port, post(r, "{}", {}, "GET /hook/claude HTTP/1.1"))).status).toBe(405);
    expect((await rawOnce(r.port, post(r, "{}", {}, "POST /other HTTP/1.1"))).status).toBe(404);
    const malformed = [
      "this is not http\r\n\r\n",
      "POST /hook/claude HTTP/1.1\r\nhost 127.0.0.1\r\n\r\n",
      "POST /hook/claude HTTP/1.1\r\n folded: header\r\n\r\n",
      post(r, "{}", {}, "POST  /hook/claude HTTP/1.1"),
      `${post(r, "{}").replace("\r\n\r\n", "\r\ncontent-length: 2\r\n\r\n")}`,
      post(r, "{}", { "content-length": "2x" }),
      post(r, "{}", { "content-length": "-1" }),
    ];
    for (const text of malformed) {
      const http = await Http.open(r.port);
      http.send(text);
      const res = await http.response();
      expect([res.status, text]).toEqual([400, text]);
      expect(await http.waitClosed()).toBe(true);
    }
    expect(seen).toHaveLength(0);
  });

  test("keep-alive: several requests on one connection, answered in order; a pipelined pair too; a body in pieces", async () => {
    const r = await relayRig();
    const http = await Http.open(r.port);
    for (const n of [1, 2, 3]) {
      http.send(post(r, body(`ka-${n}`)));
      const res = await http.response();
      expect(res.status).toBe(200);
      expect(res.head.toLowerCase()).toContain("content-type: application/json");
      expect(typeof JSON.parse(res.body)).toBe("object");
    }
    http.send(post(r, body("ka-4")) + post(r, body("ka-5")));
    expect((await http.response()).status).toBe(200);
    expect((await http.response()).status).toBe(200);
    const text = post(r, body("ka-6"));
    http.send(text.slice(0, 40));
    await Bun.sleep(50);
    http.send(text.slice(40, text.length - 10));
    await Bun.sleep(50);
    http.send(text.slice(text.length - 10));
    expect((await http.response()).status).toBe(200);
    expect(seen).toHaveLength(6);
    await Bun.sleep(200);
    expect(http.closed).toBe(false);
  });

  test("connection: close closes after the answer", async () => {
    const r = await relayRig();
    const http = await Http.open(r.port);
    http.send(post(r, body("cc-1"), { connection: "keep-alive, Close" }));
    expect((await http.response()).status).toBe(200);
    expect(await http.waitClosed()).toBe(true);
  });

  test("a refusal closes the connection and has no body", async () => {
    const r = await relayRig();
    const http = await Http.open(r.port);
    http.send(post(r, "{}", { "x-harness-hooks-key": "f".repeat(64) }));
    const res = await http.response();
    expect(res).toMatchObject({ status: 403, body: "" });
    expect(res.head.toLowerCase()).toContain("connection: close");
    expect(await http.waitClosed()).toBe(true);
  });
});

describe("the relay's HTTP/1.1 parser: limits, fuzz and the header deadline (C8)", () => {
  async function relayRig(env: Record<string, string> = {}): Promise<Rig> {
    const r = await rig({ env });
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    return r;
  }
  const BODY = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "fz" });
  const post = (r: Rig, over: Record<string, string | null> = {}, body = BODY, line = "POST /hook/claude HTTP/1.1"): string => {
    const headers: Record<string, string | null> = { host: `127.0.0.1:${r.port}`, "x-harness-hooks-key": KEY, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...over };
    const lines = Object.entries(headers).filter((e): e is [string, string] => e[1] !== null).map(([k, v]) => `${k}: ${v}`);
    return `${line}\r\n${lines.join("\r\n")}\r\n\r\n${body}`;
  };
  const stillServes = async (r: Rig): Promise<void> => {
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    const http = await Http.open(r.port);
    http.send(post(r));
    expect((await http.response()).status).toBe(200);
  };

  test("many small headers that add up to over 16 KiB are 431", async () => {
    const r = await relayRig();
    const many = Array.from({ length: 400 }, (_, i) => `x-h${i}: ${"v".repeat(40)}`).join("\r\n");
    expect((await rawOnce(r.port, post(r).replace("\r\n\r\n", `\r\n${many}\r\n\r\n`))).status).toBe(431);
    await stillServes(r);
  });

  test("a bad content-length is 400 (or 413 when it is only too big); transfer-encoding wins over a length", async () => {
    const r = await relayRig();
    const status = async (over: Record<string, string | null>, body = "{}") => (await rawOnce(r.port, post(r, over, body))).status;
    for (const bad of ["-1", "abc", "+2", "2x", "2, 2", "0x2", "", "1e3", "2 2", "٢"]) expect([bad, await status({ "content-length": bad })]).toEqual([bad, 400]);
    expect(await status({ "content-length": "99999999999" })).toBe(413);
    expect(await status({ "content-length": "9".repeat(13) })).toBe(400);
    // Two different lengths, or the same one twice, are a smuggling shape: refused.
    expect((await rawOnce(r.port, post(r).replace("\r\n\r\n", "\r\ncontent-length: 5\r\n\r\n"))).status).toBe(400);
    expect((await rawOnce(r.port, post(r, {}, "{}").replace("\r\n\r\n", "\r\ncontent-length: 2\r\n\r\n"))).status).toBe(400);
    // Whitespace: before the colon is malformed; around the value is allowed.
    expect((await rawOnce(r.port, post(r, { "content-length": null }, "{}").replace("\r\n\r\n", "\r\ncontent-length : 2\r\n\r\n"))).status).toBe(400);
    expect(await status({ "content-length": " \t2\t " }, "{}")).toBe(200);
    expect(await status({ "transfer-encoding": "chunked" })).toBe(501);
    expect(await status({ "transfer-encoding": "identity", "content-length": null })).toBe(501);
    // A body longer than its length is the next request's start: here garbage, so the connection is closed with 400 after the first answer.
    const http = await Http.open(r.port);
    http.send(post(r, {}, "{}") + "junk");
    expect((await http.response()).status).toBe(200);
    http.send("\r\n\r\n");
    expect((await http.response()).status).toBe(400);
    await stillServes(r);
  });

  test("one request sent byte by byte, and two requests in one write", async () => {
    const r = await relayRig();
    const http = await Http.open(r.port);
    http.socket.setNoDelay(true);
    for (const byte of Buffer.from(post(r))) await new Promise<void>((done) => http.socket.write(Buffer.of(byte), () => done()));
    expect((await http.response()).status).toBe(200);
    http.send(post(r) + post(r, { "x-harness-hooks-key": "f".repeat(64) }));
    expect((await http.response()).status).toBe(200);
    expect((await http.response()).status).toBe(403);
    expect(await http.waitClosed()).toBe(true);
  });

  test("a client that drips its header block is cut at the header deadline even though it keeps sending", async () => {
    const r = await relayRig({ HOOK_RELAY_HEAD_DEADLINE_MS: "400" });
    const http = await Http.open(r.port);
    const started = performance.now();
    http.send("POST /hook/claude HTTP/1.1\r\n");
    for (let i = 0; i < 40 && !http.closed; i++) {
      http.send(`x-slow-${i}: a\r\n`);
      await Bun.sleep(100);
    }
    expect(http.closed).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
    await stillServes(r);
  });

  test("seeded fuzz: thousands of mutated requests never crash or hang the agent, every answer is a well-formed HTTP status, and a valid request works afterwards", async () => {
    const seed = Number(process.env.HOOK_FUZZ_SEED) || (Date.now() & 0x7fffffff);
    console.log(`relay fuzz seed: ${seed} (HOOK_FUZZ_SEED=${seed} repeats it)`);
    let state = seed;
    const rand = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (n: number): number => Math.floor(rand() * n);
    const r = await relayRig();
    const base = Buffer.from(post(r));
    const mutate = (): Buffer => {
      let b = Buffer.from(base);
      for (let k = 0, n = 1 + int(4); k < n; k++) {
        switch (int(7)) {
          case 0: // random bytes in place
            for (let i = 0, m = 1 + int(8); i < m; i++) b[int(b.length)] = int(256);
            break;
          case 1: // truncate
            b = b.subarray(0, int(b.length));
            break;
          case 2: { // duplicate a header line
            const lines = b.toString("latin1").split("\r\n");
            const at = 1 + int(Math.max(1, lines.length - 3));
            lines.splice(at, 0, lines[at] ?? "x: y");
            b = Buffer.from(lines.join("\r\n"), "latin1");
            break;
          }
          case 3: // insert random bytes
            b = Buffer.concat([b.subarray(0, int(b.length)), Buffer.from(Array.from({ length: 1 + int(30) }, () => int(256))), b.subarray(int(b.length))]);
            break;
          case 4: // a different content-length
            b = Buffer.from(b.toString("latin1").replace(/content-length: \d+/i, `content-length: ${[0, 1, 999, -5, 99999999, 4294967296, int(100)][int(7)]}`), "latin1");
            break;
          case 5: // a long header value
            b = Buffer.from(b.toString("latin1").replace("\r\n\r\n", `\r\nx-f: ${"a".repeat(int(20000))}\r\n\r\n`), "latin1");
            break;
          default: // repeat the whole request, or part of it
            b = Buffer.concat([b, b.subarray(0, int(b.length))]);
        }
      }
      return b;
    };
    const ALLOWED = new Set([200, 400, 403, 404, 405, 411, 413, 431, 501, 505]);
    const total = 3000;
    const batch = 100;
    // A request that is cut short is waiting for the rest: no answer within this long counts as "waiting" (the agent holds it; it is not hung).
    const ANSWER_WAIT_MS = 1000;
    const outcomes = new Map<string, number>();
    for (let done = 0; done < total; done += batch) {
      await Promise.all(
        Array.from({ length: batch }, async () => {
          const input = mutate();
          const socket = createConnection(r.port, "127.0.0.1");
          let text = "";
          let closed = false;
          socket.on("data", (c: Buffer) => (text += c.toString("latin1")));
          socket.on("close", () => (closed = true));
          socket.on("error", () => (closed = true));
          await new Promise<void>((resolve) => (socket.once("connect", () => resolve()), socket.once("error", () => resolve())));
          socket.write(input);
          for (let waited = 0; waited < ANSWER_WAIT_MS && !closed && !/\r\n\r\n/.test(text); waited += 10) await Bun.sleep(10);
          socket.destroy();
          if (text !== "") {
            const status = Number(/^HTTP\/1\.1 (\d{3}) /.exec(text)?.[1]);
            expect([status, ALLOWED.has(status), input.toString("latin1")]).toEqual([status, true, input.toString("latin1")]);
            outcomes.set(String(status), (outcomes.get(String(status)) ?? 0) + 1);
          } else outcomes.set(closed ? "closed" : "waiting", (outcomes.get(closed ? "closed" : "waiting") ?? 0) + 1);
        }),
      );
      if (done % 500 === 0) await stillServes(r);
    }
    console.log(`relay fuzz outcomes: ${JSON.stringify(Object.fromEntries(outcomes))}`);
    await stillServes(r);
    expect(await r.box.agentUp()).toBe(true);
    // The mutations really exercised both the parser's refusals and the forwarding path.
    expect(outcomes.get("400") ?? 0).toBeGreaterThan(0);
    expect(outcomes.get("200") ?? 0).toBeGreaterThan(0);
  }, 300_000);
});

describe("the agent's login when the OS starts it (C9)", () => {
  const stateFile = async (r: Rig): Promise<{ reason: string; mode: number } | undefined> => {
    const path = loginNeededPath(r);
    const text = await readFile(path, "utf8").catch(() => undefined);
    if (text === undefined) return undefined;
    expect(text).toMatch(/^[a-z_]+ \d{4}-\d\d-\d\dT[\d:.]+Z\n$/);
    return { reason: text.split(" ")[0]!, mode: (await stat(path)).mode & 0o777 };
  };

  test("a slow token endpoint: the first hook gets {} within its warming budget (no notice) while the refresh goes on; the next one is forwarded with the token", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 700;
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    // Connect as soon as the relay listens: the refresh began when the op socket did.
    const http = await eventually(async () => Http.open(r.port).catch(() => undefined));
    const t0 = performance.now();
    http.send(`POST /hook/claude HTTP/1.1\r\nhost: 127.0.0.1:${r.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-length: ${JSON.stringify(payload("slow-1")).length}\r\n\r\n${JSON.stringify(payload("slow-1"))}`);
    const first = await http.response();
    const waited = performance.now() - t0;
    expect(first.status).toBe(200);
    expect(first.body).toBe("{}");
    expect(waited).toBeLessThan(450);
    expect(seen).toHaveLength(0);
    expect(await stateFile(r)).toBeUndefined();
    await eventually(async () => (r.fake.grants("refresh_token").length === 1 && (await r.box.ask({ op: "token" })).ok === true ? true : undefined));
    const second = await relayPost(r, "slow-1");
    expect(second.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
  });

  test("W1: an activated agent with a 335 ms token endpoint answers the first hook {} within the 150 ms cold target (boot and wait do not add up); the second gets the token", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 335;
    await activator(r, [binary, "agent"]);
    const t0 = performance.now();
    const first = await relayPost(r, "w1-1");
    const ms = performance.now() - t0;
    console.log(`W1 first hook under activation with a 335 ms token endpoint: ${ms.toFixed(0)} ms`);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({});
    expect(ms).toBeLessThan(250); // the target is 150 ms; the bound leaves room for a loaded host and still tells it from the 335 ms token
    expect(seen).toHaveLength(0);
    await eventually(async () => (r.fake.grants("refresh_token").length === 1 && (await r.box.ask({ op: "token" })).ok === true ? true : undefined));
    const second = await relayPost(r, "w1-1");
    expect(second.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
  });

  test("m6, fail closed: the first hook waits for the token (not 100 ms) and is forwarded, not denied", async () => {
    const r = await rig({ env: { HOOK_SHIM_FAIL: "closed", HOOK_SHIM_DENY_REASON: "closed for test" } });
    r.fake.refreshDelayMs = 700;
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    const http = await eventually(async () => Http.open(r.port).catch(() => undefined));
    const t0 = performance.now();
    http.send(`POST /hook/claude HTTP/1.1\r\nhost: 127.0.0.1:${r.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-length: ${JSON.stringify(payload("fc-1")).length}\r\n\r\n${JSON.stringify(payload("fc-1"))}`);
    const first = await http.response();
    const waited = performance.now() - t0;
    expect(first.status).toBe(200);
    expect(first.body).not.toContain("closed for test");
    expect(waited).toBeGreaterThan(500);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
  });

  test("m6, fail closed: a refresh that outlasts the hook timeout ends in the deny answer", async () => {
    const r = await rig({ env: { HOOK_SHIM_FAIL: "closed", HOOK_SHIM_DENY_REASON: "closed for test", HOOK_SHIM_TIMEOUT_MS: "900" } });
    r.fake.refreshDelayMs = 4000;
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    const http = await eventually(async () => Http.open(r.port).catch(() => undefined));
    const t0 = performance.now();
    http.send(`POST /hook/claude HTTP/1.1\r\nhost: 127.0.0.1:${r.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-length: ${JSON.stringify(payload("fc-2")).length}\r\n\r\n${JSON.stringify(payload("fc-2"))}`);
    const first = await http.response();
    const waited = performance.now() - t0;
    expect(first.status).toBe(200);
    expect(first.body).toContain("closed for test");
    expect(waited).toBeGreaterThan(800);
    expect(waited).toBeLessThan(2500);
    expect(seen).toHaveLength(0);
  });

  test("the refresh token is refused: the state is written (0600), the answer is definitive, the notice shows once per session, a login removes it", async () => {
    const r = await rig();
    r.fake.killRefreshTokens();
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => ((await stateFile(r)) === undefined ? undefined : true));
    expect(await stateFile(r)).toEqual({ reason: "refresh_refused", mode: 0o600 });
    expect(await r.box.ask({ op: "hook", harness: "claude", body: JSON.stringify(payload("ref-0")) })).toEqual({ ok: false, reason: "refresh_failed", definitive: true });
    const call = async (session: string) => (await (await relayPost(r, session)).json()) as Record<string, unknown>;
    expect(await call("ref-1")).toEqual({ systemMessage: NOTICE });
    expect(await call("ref-1")).toEqual({});
    expect(await call("ref-2")).toEqual({ systemMessage: NOTICE });
    expect(seen).toHaveLength(0);
    const status = await r.box.cli(["status"]);
    expect(status.code).toBe(1);
    expect(status.stderr).toMatch(/login needed: refresh_refused since \S+; run 'harness-hooks login'/);

    expect((await r.box.cli(["login", "--no-browser"])).code).toBe(0);
    expect(await stateFile(r)).toBeUndefined();
    expect((await r.box.cli(["status"])).stderr).not.toContain("login needed");
    expect((await relayPost(r, "ref-3")).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("no stored login: not_logged_in with definitive, the state says so, and a login removes it", async () => {
    const r = await rig({ login: false });
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    // nothing is recorded by the start-up; the first ask for a login does
    await eventually(async () => ((await r.box.ask({ op: "status" }).catch(() => undefined)) === undefined ? undefined : true));
    await eventually(async () => ((await stateFile(r)) === undefined ? undefined : true));
    expect(await stateFile(r)).toEqual({ reason: "not_logged_in", mode: 0o600 });
    expect(await r.box.ask({ op: "hook", harness: "claude", body: JSON.stringify(payload("nl-1")) })).toEqual({ ok: false, reason: "not_logged_in", definitive: true });
    expect((await r.box.cli(["login", "--no-browser"])).code).toBe(0);
    expect(await stateFile(r)).toBeUndefined();
  });

  test("a keyring that cannot be read and no file: keyring_unavailable (status says so); with the file the login works", async () => {
    const r = await rig({ login: false });
    const stub = await installSecretToolStub(r.box.root);
    const env = { ...stub.env, HOOK_TOKEN_STORE: undefined, FAKE_KEYRING_BROKEN: "all" };
    const agent = await r.box.startCli(["agent"], { env });
    void agent.result();
    // the state is written when something asks for a login (the start-up refresh alone says nothing)
    await eventually(async () => ((await r.box.ask({ op: "status" }).catch(() => undefined)) === undefined ? undefined : true));
    await eventually(async () => ((await stateFile(r)) === undefined ? undefined : true));
    expect(await stateFile(r)).toEqual({ reason: "keyring_unavailable", mode: 0o600 });
    expect(await r.box.ask({ op: "hook", harness: "claude", body: JSON.stringify(payload("kr-1")) })).toEqual({ ok: false, reason: "not_logged_in", definitive: true });
    expect((await r.box.cli(["status"], { env })).stderr).toContain("login needed: keyring_unavailable");
    await stopAgent(r.box);

    // The same broken keyring with a 0600 file: the file is used.
    expect((await r.box.cli(["login", "--no-browser"], { env: { ...stub.env, HOOK_TOKEN_STORE: "file" } })).code).toBe(0);
    await stopAgent(r.box);
    const again = await r.box.startCli(["agent"], { env });
    void again.result();
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    expect((await r.box.ask({ op: "token" })).ok).toBe(true);
    expect(await stateFile(r)).toBeUndefined();
  });

  test("the binary at SessionStart shows the notice once per session when the agent needs a login", async () => {
    const r = await rig();
    r.fake.killRefreshTokens();
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => ((await stateFile(r)) === undefined ? undefined : true));
    const run = async (session: string): Promise<Record<string, unknown>> => {
      const proc = Bun.spawn([binary, "hook", "claude", "SessionStart"], { env: r.box.env, stdin: new TextEncoder().encode(JSON.stringify(variant(fixture("claude", "SessionStart"), {}, session))), stdout: "pipe", stderr: "ignore" });
      return JSON.parse(await new Response(proc.stdout).text()) as Record<string, unknown>;
    };
    expect(await run("bin-1")).toEqual({ systemMessage: NOTICE });
    expect(await run("bin-1")).toEqual({});
    expect(await run("bin-2")).toEqual({ systemMessage: NOTICE });
  });
});

// G13 review M1: under socket activation a connect always succeeds (and starts the service again), so stopping the agent must wait for
// the process to exit, not for the socket to stop answering. Before the fix `logout` and `agent-stop` waited the full 30 s per round.
describe("stopping the agent under socket activation (M1)", () => {
  const STOP_BUDGET_MS = 8_000;
  /** The socket stays open after the agent exits, as a socket unit keeps it: a background `sleep` inherits the listening fds and outlives the agent. */
  const holder = (): string[] => ["sh", "-c", 'sleep 25 & exec "$@"', "sh", binary, "agent"];

  const timed = async <T>(work: Promise<T>): Promise<{ value: T; ms: number }> => {
    const t0 = performance.now();
    const value = await work;
    return { value, ms: performance.now() - t0 };
  };
  const pidOf = async (r: Rig): Promise<number> => {
    const reply = await r.box.ask({ op: "stop" });
    expect(typeof reply.pid).toBe("number");
    return reply.pid as number;
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("the stop reply names the agent's pid, and that process exits", async () => {
    const r = await rig();
    await activator(r, holder());
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    const pid = await pidOf(r);
    await eventually(async () => (alive(pid) ? undefined : true));
  }, 60_000);

  test("harness-hooks logout returns in seconds while the socket still accepts connections", async () => {
    const r = await rig();
    await activator(r, holder());
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    const { value, ms } = await timed(r.box.cli(["logout"]));
    expect(value.code).toBe(0);
    expect(ms).toBeLessThan(STOP_BUDGET_MS);
    // The login is gone from the store.
    expect(await readFile(join(r.box.configDir, "refresh-token"), "utf8").catch(() => "")).toBe("");
  }, 90_000);

  test("install-helper agent-stop (what install.sh runs after a swap) returns in seconds and the agent has exited", async () => {
    const r = await rig();
    await activator(r, holder());
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    const proc = Bun.spawn([binary, "install-helper", "agent-stop", r.box.socketDir], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const { ms } = await timed(proc.exited);
    expect(ms).toBeLessThan(STOP_BUDGET_MS);
    // The holder still accepts connections, but nothing serves them: the agent process is gone.
    await expect(r.box.ask({ op: "status" })).rejects.toBeDefined();
  }, 90_000);
});

// The same with a real `systemd --user` socket unit (transient, unique name): the next connection after a stop starts a new agent, and after
// a logout that agent has no refresh token, so it records login-needed and does not resurrect the old login. Skipped where no user manager runs.
const userManager = Bun.spawnSync(["systemctl", "--user", "show-environment"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (!userManager) console.log("skipped: the real systemd --user checks of agent-activation.test.ts need a running user manager");

describe.skipIf(!userManager)("stopping the agent under a real systemd --user socket unit (M1)", () => {
  const unit = `hh-m1-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const ctl = (...args: string[]): { code: number; out: string } => {
    const p = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode ?? 1, out: p.stdout.toString().trim() };
  };
  afterEach(() => {
    if (!unit.startsWith("hh-m1-")) return;
    ctl("stop", `${unit}.socket`, `${unit}.service`);
    ctl("reset-failed", `${unit}.socket`, `${unit}.service`);
  });

  test("logout and the stop op return in seconds; the next connection starts an agent with no login and records login-needed", async () => {
    const r = await rig();
    mkdirSync(r.box.socketDir, { recursive: true, mode: 0o700 });
    const env = Object.entries(r.box.env).flatMap(([k, v]) => [`--setenv=${k}=${v}`]);
    const run = Bun.spawnSync(
      ["systemd-run", "--user", `--unit=${unit}`, `--socket-property=ListenStream=${r.box.socket}`, "--socket-property=SocketMode=0600", "--socket-property=DirectoryMode=0700", "--socket-property=FileDescriptorName=agent", ...env, binary, "agent"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect({ code: run.exitCode, err: run.stderr.toString() }).toMatchObject({ code: 0 });
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    expect(ctl("is-active", `${unit}.service`).out).toBe("active");

    const t0 = performance.now();
    const out = await r.box.cli(["logout"]);
    const ms = performance.now() - t0;
    expect(out.code).toBe(0);
    expect(ms).toBeLessThan(STOP_BUDGET);

    expect(await readFile(join(r.box.configDir, "refresh-token"), "utf8").catch(() => "")).toBe("");
    // The socket is still there: the next connection starts a fresh agent, which finds no refresh token.
    const status = await r.box.ask({ op: "status" });
    expect(status).toMatchObject({ ok: false, reason: "not_logged_in" });
    await eventually(async () => ((await readFile(loginNeededPath(r), "utf8").catch(() => "")).startsWith("not_logged_in ") ? true : undefined));
    expect(seen).toHaveLength(0);

    const stopped = await timedStop(r);
    expect(stopped).toBeLessThan(STOP_BUDGET);
    await eventually(async () => (ctl("is-active", `${unit}.service`).out === "active" ? undefined : true));
  }, 120_000);
});

const STOP_BUDGET = 8_000;
async function timedStop(r: Rig): Promise<number> {
  const t0 = performance.now();
  const reply = await r.box.ask({ op: "stop" });
  const pid = reply.pid as number;
  for (let i = 0; i < 2000; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    await Bun.sleep(25);
  }
  return performance.now() - t0;
}

// Warming (C9 as built): every hook that arrives while the start-up refresh runs waits for it within its own budget. SessionStart is the binary
// (a command hook: process start included in its time), the tool events are Claude http hooks to the relay. All times are end to end, from
// before the connect or the spawn.
describe("warming: hooks during the start-up refresh, by token endpoint delay", () => {
  // margins to the 110 ms edge are at least 30 ms on both sides (the token is ready at about delay + 40 ms of agent start)
  const DELAYS = [0, 30, 130, 150, 306, 341, 570, 634];
  const END_TO_END_MS = 250; // the cold target is 150 ms (measured 110-135); the bound leaves room for a loaded host and still tells a hook that waited for the 570 ms token
  const rows: string[] = [];
  afterAll(() => console.log(`WARMING TABLE (delay ms | scenario | hook: end-to-end ms, answer)\n${rows.join("\n")}`));

  interface Outcome {
    name: string;
    ms: number;
    endAt: number;
    real: boolean;
  }
  const sessionStartBody = (session: string): string => JSON.stringify(variant(fixture("claude", "SessionStart"), {}, session));
  async function aotSessionStart(r: Rig, session: string, t0: number): Promise<Outcome> {
    const start = performance.now();
    const proc = Bun.spawn([binary, "hook", "claude", "SessionStart"], { env: r.box.env, stdin: new Blob([sessionStartBody(session)]), stdout: "pipe", stderr: "pipe" });
    await new Response(proc.stdout).text();
    await proc.exited;
    const end = performance.now();
    return { name: "SessionStart(aot)", ms: end - start, endAt: end - t0, real: seen.some((x) => x.session === session) };
  }
  async function httpTool(r: Rig, session: string, t0: number, name: string): Promise<Outcome> {
    const start = performance.now();
    const res = await relayPost(r, session);
    await res.text();
    const end = performance.now();
    return { name, ms: end - start, endAt: end - t0, real: seen.some((x) => x.session === session) };
  }
  /** When no hook of the scenario got the real answer: one probe hook every 40 ms until one does (each waits at most its own budget). */
  async function firstRealAt(r: Rig, outcomes: Outcome[], t0: number, tag: string): Promise<number> {
    const done = outcomes.filter((o) => o.real).map((o) => o.endAt);
    if (done.length > 0) return Math.min(...done);
    for (let i = 0; i < 60; i++) {
      // a probe that meets a reset keep-alive connection (the host is busy) is sent again: only its answer matters here
      const probe = await httpTool(r, `${tag}-probe-${i}`, t0, "probe").catch(() => httpTool(r, `${tag}-probe-${i}r`, t0, "probe"));
      if (probe.real) return probe.endAt;
      await Bun.sleep(40);
    }
    return Number.POSITIVE_INFINITY;
  }
  const line = (delay: number, scenario: string, outcomes: Outcome[], firstReal: number): string =>
    `${delay} | ${scenario} | ${outcomes.map((o) => `${o.name}: ${o.ms.toFixed(0)} ms ${o.real ? "real" : "{}"}`).join("; ")} | ${outcomes.filter((o) => !o.real).length} of ${outcomes.length} answered {} | first real answer ${firstReal.toFixed(0)} ms after activation`;

  for (const delay of DELAYS) {
    test(`token endpoint ${delay} ms, (a) SessionStart alone: end to end <= ${END_TO_END_MS} ms`, async () => {
      const r = await rig();
      r.fake.refreshDelayMs = delay;
      await activator(r, [binary, "agent"]);
      const t0 = performance.now();
      const out = [await aotSessionStart(r, `wa-${delay}`, t0)];
      rows.push(line(delay, "a", out, await firstRealAt(r, out, t0, `wa-${delay}`)));
      for (const o of out) expect(o.ms).toBeLessThan(END_TO_END_MS);
      // the activating hook counts from the process start: 110 ms. Real when the refresh ends inside it (0 and 30 ms), {} when it ends after it (130 ms: the answer comes at about 180 ms).
      expect(out[0]!.real).toBe(delay <= 30);
    });

    test(`token endpoint ${delay} ms, (b) SessionStart plus 3 parallel PreToolUse 0-50 ms after it: every hook end to end <= ${END_TO_END_MS} ms`, async () => {
      const r = await rig();
      r.fake.refreshDelayMs = delay;
      await activator(r, [binary, "agent"]);
      const t0 = performance.now();
      const all: Promise<Outcome>[] = [aotSessionStart(r, `wb-${delay}`, t0)];
      for (const [i, offset] of [0, 25, 50].entries()) {
        all.push(Bun.sleep(offset).then(() => httpTool(r, `wb-${delay}-${i}`, t0, `PreToolUse#${i}(+${offset})`)));
      }
      const out = await Promise.all(all);
      rows.push(line(delay, "b", out, await firstRealAt(r, out, t0, `wb-${delay}`)));
      for (const o of out) expect(o.ms).toBeLessThan(END_TO_END_MS);
      // SessionStart is the activating hook (see (a)); the tool hooks come 0-50 ms later and are answered {} when the refresh takes 306 ms or more
      expect(out[0]!.real).toBe(delay <= 30);
      if (delay <= 30) for (const o of out) expect(o.real).toBe(true);
      if (delay >= 306) for (const o of out) expect(o.real).toBe(false);
      // a hook that was answered {} does not poison the next one: once the refresh is done every hook gets the token
      await eventually(async () => (r.fake.grants("refresh_token").length >= 1 && (await r.box.ask({ op: "token" })).ok === true ? true : undefined));
      const after = await relayPost(r, `wb-${delay}-after`);
      await after.text();
      expect(seen.some((x) => x.session === `wb-${delay}-after`)).toBe(true);
    });
  }

  test("a 40 ms token endpoint: the activating hook gets the real answer (a fixed 30 ms wait from the refresh start answered {} although the token was on its way)", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 40;
    await activator(r, [binary, "agent"]);
    const t0 = performance.now();
    const o = await aotSessionStart(r, "w60", t0);
    expect(o.real).toBe(true);
    expect(o.ms).toBeLessThan(END_TO_END_MS);
  });
});

// m3: a hook that arrives once the agent is serving counts its budget from its own arrival, not from the process start.
describe("warming: a hook that was not queued", () => {
  test("arriving 40 ms after the agent is ready, with a 100 ms token endpoint: the real answer (a budget anchored at the process start ended before the token)", async () => {
    const r = await rig({ env: { HOOK_TEST_SEAMS: "1" } });
    r.fake.refreshDelayMs = 100;
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => ((await r.box.ask({ op: "relay" }).catch(() => undefined))?.ok === true ? true : undefined), 10_000);
    await Bun.sleep(40);
    const res = await relayPost(r, "late-1");
    await res.text();
    expect(seen.some((x) => x.session === "late-1")).toBe(true);
  });
});

// A queued hook that is read after the start window has no wait left: it began before the agent existed.
describe("warming: a queued hook read after the 110 ms start window", () => {
  const SEAMS = { HOOK_TEST_SEAMS: "1" };

  test("the agent boots for 500 ms before it listens: the hook that activated it is answered {} at once when it is read (it does not wait 110 ms more), not before", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_PRE_LISTEN_DELAY_MS: "500" } });
    r.fake.refreshDelayMs = 3000;
    await activator(r, [binary, "agent"]);
    const t0 = performance.now();
    const res = await relayPost(r, "late-q-1");
    expect(await res.json()).toEqual({});
    const ms = performance.now() - t0;
    expect(ms).toBeGreaterThan(450);
    expect(ms).toBeLessThan(610);
    expect(seen).toHaveLength(0);
  });

  test("the agent never marks itself ready (a pause there): a hook that arrives at 250 ms is answered {} at once, not after another 110 ms", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_PRE_READY_DELAY_MS: "3000" } });
    r.fake.refreshDelayMs = 4000;
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => ((await r.box.ask({ op: "relay" }).catch(() => undefined))?.ok === true ? true : undefined), 10_000);
    await Bun.sleep(250);
    const t0 = performance.now();
    const res = await relayPost(r, "late-q-2");
    expect(await res.json()).toEqual({});
    expect(performance.now() - t0).toBeLessThan(80);
  });
});

// N8: an agent whose `stop` reply comes late (busy with a refresh) is still waited for, and logout does not clear the store while that agent runs.
describe("stopping an agent whose stop reply is late (N8)", () => {
  /** Stands in for the agent: answers `stop` after `replyMs` with the pid of a process that lives for `liveS` seconds. */
  async function slowAgent(r: Rig, replyMs: number, liveS: number): Promise<void> {
    mkdirSync(r.box.socketDir, { recursive: true, mode: 0o700 });
    chmodSync(r.box.socketDir, 0o700);
    const child = Bun.spawn(["sleep", String(liveS)], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    procs.push(child);
    const listener = Bun.listen({
      unix: r.box.socket,
      socket: {
        data(socket) {
          setTimeout(() => {
            socket.write(`${JSON.stringify({ ok: true, pid: child.pid })}\n`);
            socket.end();
          }, replyMs);
        },
        open() {},
      },
    });
    procs.push({ kill: () => listener.stop(true) });
  }
  const tokenFile = (r: Rig): string => join(r.box.configDir, "refresh-token");

  test("a reply after 6.5 s (the old bound was 5 s) and an agent that lives 2 s more: logout waits, and the store is cleared only after that process is gone", async () => {
    const r = await rig();
    expect((await readFile(tokenFile(r), "utf8")).length).toBeGreaterThan(0);
    await slowAgent(r, 6500, 9);
    const t0 = performance.now();
    const logout = r.box.cli(["logout"]);
    await Bun.sleep(3000);
    expect((await readFile(tokenFile(r), "utf8")).length).toBeGreaterThan(0);
    const out = await logout;
    const ms = performance.now() - t0;
    expect(out.code).toBe(0);
    expect(ms).toBeGreaterThan(8500);
    expect(await readFile(tokenFile(r), "utf8").catch(() => "")).toBe("");
  }, 60_000);

  test("an agent that never exits: logout gives up after the bound, says so, and keeps the login", async () => {
    const r = await rig();
    await slowAgent(r, 100, 120);
    const out = await r.box.cli(["logout"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("the agent is still running");
    expect((await readFile(tokenFile(r), "utf8")).length).toBeGreaterThan(0);
  }, 90_000);
});

// R1: the agent renews the access token in the background before it ends, so no hook waits on the token endpoint while the old token is valid.
describe("refresh ahead (R1)", () => {
  const SEAMS = { HOOK_TEST_SEAMS: "1", HOOK_AGENT_AHEAD_JITTER_S: "0" };
  const WARM_BUDGET_MS = 110;
  async function firstToken(r: Rig): Promise<string> {
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    // No request to the agent here: with a token under 120 s every request would start a renewal of its own.
    await eventually(async () => (r.fake.grants("refresh_token").length >= 1 ? true : undefined));
    await Bun.sleep(300);
    return r.fake.issued.access.at(-1)!;
  }
  const timedHook = async (r: Rig, session: string): Promise<number> => {
    const t0 = performance.now();
    const res = await relayPost(r, session);
    await res.text();
    return performance.now() - t0;
  };

  test("a hook that finds less than 120 s left is answered at once with the valid token while the renewal (340 ms endpoint) runs in the background", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "0" } });
    r.fake.accessTtlS = 100;
    const token = await firstToken(r);
    r.fake.refreshDelayMs = 340;
    const ms = await timedHook(r, "ahead-1");
    expect(ms).toBeLessThan(WARM_BUDGET_MS);
    expect(seen.at(-1)!.authorization).toBe(`Bearer ${token}`);
    // the renewal ran meanwhile
    await eventually(async () => (r.fake.grants("refresh_token").length === 2 ? true : undefined));
    // the answer of the renewal is stored: the next hook is forwarded at once, again with no wait
    const before = seen.length;
    expect(await timedHook(r, "ahead-2")).toBeLessThan(WARM_BUDGET_MS);
    expect(seen.length).toBe(before + 1);
  }, 60_000);

  test("the timer renews before the token ends with no hook at all", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "4" } });
    r.fake.accessTtlS = 8;
    await firstToken(r);
    r.fake.refreshDelayMs = 340;
    const t0 = performance.now();
    await eventually(async () => (r.fake.grants("refresh_token").length === 2 ? true : undefined), 12_000);
    const at = performance.now() - t0;
    // about 4 s after the token (half of its 8 s life is the margin); then it plans the next one for 4 s later, not at once
    expect(at).toBeGreaterThan(3000);
    expect(at).toBeLessThan(5500);
    await Bun.sleep(2000);
    expect(r.fake.grants("refresh_token")).toHaveLength(2);
  }, 60_000);

  test("a token without an iat claim is planned from its exp: no loop", async () => {
    const r = await rig({ env: { ...SEAMS } });
    r.fake.omitIat = true;
    r.fake.accessTtlS = 120;
    await firstToken(r);
    const base = r.fake.grants("refresh_token").length;
    await Bun.sleep(8000);
    expect(r.fake.grants("refresh_token").length - base).toBeLessThanOrEqual(1);
  }, 60_000);

  test("a provider that issues tokens that are already over: the renewal backs off (5 s, 10 s), it does not run every few seconds", async () => {
    const r = await rig({ env: { ...SEAMS } });
    r.fake.accessTtlS = -30;
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => (r.fake.grants("refresh_token").length >= 1 ? true : undefined));
    await Bun.sleep(12_000);
    // the start-up try, then the timer at 5 s and at 15 s: at most 3 in 12 s (a 5 s floor alone would give 3, a 0.5 s one gives 20)
    expect(r.fake.grants("refresh_token").length).toBeLessThanOrEqual(3);
  }, 60_000);

  test("a hook that arrives while the timer's renewal is in flight shares it: one grant, and the next one is planned from the new token", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "6" } });
    r.fake.accessTtlS = 12;
    await firstToken(r);
    r.fake.refreshDelayMs = 1500;
    // the timer fires at about 6 s; a hook comes in 400 ms after it
    await eventually(async () => (r.fake.grants("refresh_token").length === 2 ? true : undefined), 12_000);
    expect((await relayPost(r, "share-1")).status).toBe(200);
    await Bun.sleep(3500);
    expect(r.fake.grants("refresh_token")).toHaveLength(2);
  }, 60_000);

  test("a failed background refresh is retried with backoff, and a hook meanwhile still gets the valid token", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "8", HOOK_AGENT_AHEAD_BACKOFF_MS: "400" } });
    r.fake.accessTtlS = 14;
    const token = await firstToken(r);
    r.fake.refreshFailures = 2;
    // the timer fires after about 6 s: two 503 answers, then the third try succeeds (after 400 and 800 ms)
    await eventually(async () => (r.fake.grants("refresh_token").length === 2 ? true : undefined), 12_000);
    const ms = await timedHook(r, "retry-1");
    expect(ms).toBeLessThan(WARM_BUDGET_MS);
    expect(seen.at(-1)!.authorization).toBe(`Bearer ${token}`);
    await eventually(async () => (r.fake.grants("refresh_token").length === 4 ? true : undefined), 10_000);
  }, 60_000);

  // B1: with a margin as long as the token's life (or longer) the timer used to fire at once, again and again, and lose its handle each time.
  test.each([
    { ttl: 200, max: 1, why: "a lifetime under the 300 s margin" },
    { ttl: 120, max: 1, why: "a lifetime of 120 s with the default margin" },
    { ttl: 12, max: 4, why: "a very short lifetime (half of it is the margin, 5 s the least delay)" },
  ])("refresh ahead does not loop: $why gives at most $max renewals in 12 s", async ({ ttl, max }) => {
    const r = await rig();
    r.fake.accessTtlS = ttl;
    await firstToken(r);
    const base = r.fake.grants("refresh_token").length;
    await Bun.sleep(12_000);
    expect(r.fake.grants("refresh_token").length - base).toBeLessThanOrEqual(max);
  }, 60_000);

  test("after the token ended during a long gap the on-demand path applies as before: the hook waits for the renewal (measured)", async () => {
    // the token is handed out until 5 s before its end: 8 s of life, the timer at 2 s, failures until 3 s
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "6", HOOK_AGENT_AHEAD_BACKOFF_MS: "300" } });
    r.fake.accessTtlS = 8;
    await firstToken(r);
    r.fake.refreshFailures = 1000;
    await Bun.sleep(10_000);
    r.fake.refreshFailures = 0;
    r.fake.refreshDelayMs = 340;
    const ms = await timedHook(r, "gap-1");
    console.log(`R1 hook after the token ended: ${ms.toFixed(0)} ms`);
    expect(ms).toBeGreaterThan(300);
    expect(seen.at(-1)!.session).toBe("gap-1");
    expect(seen.at(-1)!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
  }, 60_000);
});

// R2: a unit that starts with the user manager runs `harness-hooks warm`: it wakes the agent through its socket only when a hook came in during the last 7 days.
describe("start-up of the user manager (R2): harness-hooks warm", () => {
  const lastHook = (r: Rig): string => join(r.box.root, "state", "harness-hooks", "last-hook");
  const setLastHook = (r: Rig, ageS: number): void => {
    mkdirSync(join(r.box.root, "state", "harness-hooks"), { recursive: true, mode: 0o700 });
    writeFileSync(lastHook(r), `${Math.floor(Date.now() / 1000) - ageS}\n`, { mode: 0o600 });
  };
  const warm = async (r: Rig): Promise<{ code: number; ms: number }> => {
    const t0 = performance.now();
    const proc = Bun.spawn([binary, "warm"], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    await new Response(proc.stdout).text();
    return { code: await proc.exited, ms: performance.now() - t0 };
  };

  test("a hook yesterday: warm wakes the activated agent, which refreshes the login at once", async () => {
    const r = await rig();
    await activator(r, [binary, "agent"]);
    setLastHook(r, 86_400);
    expect((await warm(r)).code).toBe(0);
    await eventually(async () => (r.fake.grants("refresh_token").length === 1 ? true : undefined));
  });

  test("no hook for 8 days, or none ever: warm starts nothing and the login is left alone", async () => {
    const r = await rig();
    await activator(r, [binary, "agent"]);
    expect((await warm(r)).code).toBe(0);
    setLastHook(r, 8 * 86_400);
    expect((await warm(r)).code).toBe(0);
    await Bun.sleep(1500);
    expect(r.fake.grants("refresh_token")).toHaveLength(0);
    // a hook then still starts the agent and refreshes, as before
    expect((await relayPost(r, "late-1")).status).toBe(200);
    expect(r.fake.grants("refresh_token")).toHaveLength(1);
  });

  test("no login yet: the agent is stopped again, the sockets stay, and a start-up wake-up leaves no login-needed record", async () => {
    const r = await rig({ login: false });
    await activator(r, [binary, "agent"]);
    setLastHook(r, 60);
    expect((await warm(r)).code).toBe(0);
    await Bun.sleep(800);
    expect(await readFile(loginNeededPath(r), "utf8").catch(() => "")).toBe("");
    expect(r.fake.grants("refresh_token")).toHaveLength(0);
  });

  /** The agent processes that run under this rig's runtime directory. */
  const agentPids = (r: Rig): number[] => {
    const out: number[] = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
        if (cmd[0] === binary && cmd[1] === "agent" && readFileSync(`/proc/${name}/environ`, "utf8").includes(`XDG_RUNTIME_DIR=${dirname(r.box.socketDir)}\0`)) out.push(Number(name));
      } catch {}
    }
    return out;
  };

  test("a keyring that cannot be read and no file: warm stops the agent too and leaves no record", async () => {
    const r = await rig({ login: false });
    const stub = await installSecretToolStub(r.box.root);
    Object.assign(r.box.env, stub.env, { FAKE_KEYRING_BROKEN: "all" });
    delete r.box.env.HOOK_TOKEN_STORE;
    await activator(r, [binary, "agent"]);
    setLastHook(r, 60);
    expect((await warm(r)).code).toBe(0);
    await eventually(async () => (agentPids(r).length === 0 ? true : undefined), 10_000);
    expect(await readFile(loginNeededPath(r), "utf8").catch(() => "")).toBe("");
  });

  test("a record that a real hook wrote is not erased by a later start-up wake-up", async () => {
    const r = await rig({ login: false });
    await activator(r, [binary, "agent"]);
    expect((await relayPost(r, "rec-1")).status).toBe(200);
    await eventually(async () => ((await readFile(loginNeededPath(r), "utf8").catch(() => "")).startsWith("not_logged_in ") ? true : undefined));
    const record = await readFile(loginNeededPath(r), "utf8");
    setLastHook(r, 60);
    expect((await warm(r)).code).toBe(0);
    await Bun.sleep(800);
    expect(await readFile(loginNeededPath(r), "utf8")).toBe(record);
  });

  test("a real hook records the time, mode 0600, at most once a minute", async () => {
    const r = await rig();
    await activator(r, [binary, "agent"]);
    expect((await relayPost(r, "lh-1")).status).toBe(200);
    await eventually(async () => ((await stat(lastHook(r)).catch(() => undefined)) === undefined ? undefined : true));
    expect((await stat(lastHook(r))).mode & 0o777).toBe(0o600);
    const first = await readFile(lastHook(r), "utf8");
    expect(first).toMatch(/^\d{10}\n$/);
    await Bun.sleep(1200);
    expect((await relayPost(r, "lh-2")).status).toBe(200);
    await Bun.sleep(300);
    expect(await readFile(lastHook(r), "utf8")).toBe(first);
  });
});

// Memory of an idle agent (the compiled binary running `agent`): input to the owner's choice of starting it at user-manager start.
describe("memory of an idle agent", () => {
  const smaps = (pid: number): { rssKb: number; pssKb: number } => {
    const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const field = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? Number.NaN);
    return { rssKb: field("Rss"), pssKb: field("Pss") };
  };
  test("RSS and PSS at start, after one refresh and after 50 hooks", async () => {
    const r = await rig();
    const proc = Bun.spawn([binary, "agent"], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    procs.push(proc);
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    await Bun.sleep(300);
    const start = smaps(proc.pid);
    await eventually(async () => (r.fake.grants("refresh_token").length === 1 && (await r.box.ask({ op: "token" })).ok === true ? true : undefined));
    await Bun.sleep(300);
    const refreshed = smaps(proc.pid);
    for (let i = 0; i < 50; i++) expect((await relayPost(r, `mem-${i}`)).status).toBe(200);
    await Bun.sleep(300);
    const hooks = smaps(proc.pid);
    const mb = (kb: number): string => (kb / 1024).toFixed(1);
    console.log(`AGENT MEMORY (MB) rss/pss: start ${mb(start.rssKb)}/${mb(start.pssKb)}; after one refresh ${mb(refreshed.rssKb)}/${mb(refreshed.pssKb)}; after 50 hooks ${mb(hooks.rssKb)}/${mb(hooks.pssKb)}`);
    expect(hooks.pssKb).toBeLessThan(200 * 1024);
  }, 60_000);
});
