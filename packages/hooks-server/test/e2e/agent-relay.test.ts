import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { makeSandbox, type Sandbox } from "./agent-kit.ts";
import { startFakeAuthentik, type FakeAuthentik } from "./fake-authentik.ts";
import { eventually, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";

// The agent's socket op `hook` and its loopback listener (G13 contract C1, C2): the real CLI and agent (as built for the bundle), a fake
// Authentik, the real hooks-server behind a recorder that sees what the agent sent.

const NOTICE = "harness-hooks: not logged in; run 'harness-hooks login'";
const KEY = randomBytes(32).toString("hex");
const MIB = 1024 * 1024;
const CPU_BOUND_MS = 500;

interface Seen {
  path: string;
  headers: Record<string, string>;
  bytes: number;
}

let server: RunningServer;
let front: ReturnType<typeof Bun.serve>;
const seen: Seen[] = [];
let forcedStatus = 0;
let upstreamDelayMs = 0;

beforeAll(async () => {
  server = await startServer();
  front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      seen.push({ path: url.pathname, headers: Object.fromEntries(req.headers.entries()), bytes: Buffer.byteLength(text) });
      if (upstreamDelayMs) await Bun.sleep(upstreamDelayMs);
      if (forcedStatus) return new Response("refused", { status: forcedStatus });
      return await fetch(`${server.base}${url.pathname}`, { method: req.method, headers: { "content-type": "application/json" }, body: text });
    },
  });
});
afterAll(async () => {
  await server.stop();
  await front.stop(true);
});

const live: Array<{ box: Sandbox; fake: FakeAuthentik; occupied: Array<ReturnType<typeof Bun.serve>> }> = [];
afterEach(async () => {
  seen.length = 0;
  forcedStatus = 0;
  upstreamDelayMs = 0;
  for (const l of live.splice(0)) {
    await l.box.cleanup();
    await l.fake.stop();
    for (const s of l.occupied) await s.stop(true);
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

interface Setup {
  url?: string;
  loggedIn?: boolean;
  /** HOOK_RELAY_PORT is set (default true). */
  relay?: boolean;
  key?: "ok" | "none" | "open";
  env?: Record<string, string>;
}

interface Machine {
  box: Sandbox;
  fake: FakeAuthentik;
  port: number;
  base: string;
  occupied: Array<ReturnType<typeof Bun.serve>>;
}

async function machine(options: Setup = {}): Promise<Machine> {
  const fake = startFakeAuthentik();
  const port = await freePort();
  const extra: Record<string, string> = { HOOK_URL: options.url ?? front.url.origin, ...(options.relay === false ? {} : { HOOK_RELAY_PORT: String(port) }), ...options.env };
  const box = await makeSandbox(fake, extra);
  const m: Machine = { box, fake, port, base: `http://127.0.0.1:${port}`, occupied: [] };
  live.push(m);
  if (options.key !== "none") {
    await mkdir(box.configDir, { recursive: true, mode: 0o700 });
    const file = join(box.configDir, "relay.key");
    await writeFile(file, `${KEY}\n`, { mode: 0o600 });
    if (options.key === "open") await chmod(file, 0o644);
  }
  if (options.loggedIn === false) {
    const agent = await box.startCli(["agent"]);
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    // The foreground agent stops with the sandbox (op stop in cleanup).
    void agent.result();
  } else {
    expect((await box.cli(["login", "--no-browser"])).code).toBe(0);
  }
  // The control socket answers before the relay listens (agent.ts: the relay starts after the socket is up): a test that connects at once
  // would meet a refused port. Wait until the agent reports the relay as listening, when this machine is set up to have one.
  const relayExpected = options.relay !== false && options.key !== "none" && options.key !== "open" && !options.env?.HOOK_RELAY_PORT && !options.env?.HOOK_RELAY_KEY_FILE;
  if (relayExpected) {
    await eventually(async () => ((await box.ask({ op: "relay" })) as { relay?: { state?: string } }).relay?.state === "listening" ? true : undefined).catch(() => {
      throw new Error(`the relay did not report listening on port ${port} within 15 s`);
    });
  }
  return m;
}

const payload = (session: string, event = "PreToolUse") => variant(fixture("claude", event), {}, session);
const hookRequest = (body: unknown, headers: Record<string, unknown> = {}, harness = "claude") => ({ op: "hook", harness, body: JSON.stringify(body), headers });

/** One raw HTTP request on a new connection (full control of Host and Origin). Resolves with the head and body of the answer. */
function raw(port: number, lines: string[], body = ""): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(port, "127.0.0.1");
    let text = "";
    conn.setEncoding("utf8");
    conn.setTimeout(10_000, () => conn.destroy(new Error("no answer")));
    conn.on("error", reject);
    conn.on("connect", () => conn.write(`${lines.join("\r\n")}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`));
    conn.on("data", (chunk: string) => (text += chunk));
    conn.on("close", () => {
      const at = text.indexOf("\r\n\r\n");
      const head = at < 0 ? text : text.slice(0, at);
      resolve({ status: Number(/^HTTP\/1\.\d (\d+)/.exec(head)?.[1] ?? 0), head, body: at < 0 ? "" : text.slice(at + 4) });
    });
  });
}

/** A relay that accepts and never answers fails the call here, not at the end of the test timeout. */
const RELAY_POST_TIMEOUT_MS = 20_000;
const relayPost = (m: Machine, body: unknown, extra: Record<string, string> = {}, key: string | null = KEY) =>
  fetch(`${m.base}/hook/claude`, { method: "POST", headers: { "content-type": "application/json", ...(key === null ? {} : { "x-harness-hooks-key": key }), ...extra }, body: JSON.stringify(body), signal: AbortSignal.timeout(RELAY_POST_TIMEOUT_MS) });

describe("agent socket op hook", () => {
  test("forwards to the real server with a fresh token, the client header and the claim headers", async () => {
    const m = await machine();
    const answer = await m.box.ask(hookRequest(payload("op-1"), { "x-hook-project": "alpha", "x-hook-role": "dev" }));
    expect(answer.ok).toBe(true);
    expect(answer.status).toBe(200);
    expect(typeof JSON.parse(String(answer.body))).toBe("object");
    expect(seen).toHaveLength(1);
    const got = seen[0]!;
    expect(got.path).toBe("/hook/claude");
    expect(got.headers.authorization).toBe(`Bearer ${m.fake.issued.access.at(-1)}`);
    expect(got.headers["x-hook-client"]).toMatch(/^harness-hooks\/\d+\.\d+\.\d+/);
    expect(got.headers["x-hook-project"]).toBe("alpha");
    expect(got.headers["x-hook-role"]).toBe("dev");
    expect(got.headers["content-type"]).toBe("application/json");
  });

  test("keeps only safe claim headers and never takes authorization or the client header from the caller", async () => {
    const m = await machine();
    await m.box.ask(hookRequest(payload("op-2"), { "x-hook-project": "alpha", "x-hook-role": "bad value!", "x-hook-": "x", "x-other": "1", authorization: "Bearer stolen", "x-hook-client": "fake/1.0.0", "x-hook-num": 5 }));
    const got = seen[0]!;
    expect(got.headers["x-hook-project"]).toBe("alpha");
    expect(got.headers["x-hook-role"]).toBeUndefined();
    expect(got.headers["x-hook-num"]).toBeUndefined();
    expect(got.headers["x-other"]).toBeUndefined();
    expect(got.headers.authorization).toBe(`Bearer ${m.fake.issued.access.at(-1)}`);
    expect(got.headers["x-hook-client"]).toMatch(/^harness-hooks\//);
  });

  test("answers not_logged_in when there is no login, and sends nothing upstream", async () => {
    const m = await machine({ loggedIn: false });
    // The agent started with no stored login: only a new login helps (C9), so the answer is definitive.
    expect(await m.box.ask(hookRequest(payload("op-3")))).toEqual({ ok: false, reason: "not_logged_in", definitive: true });
    expect(seen).toHaveLength(0);
  });

  test("a 401 from the server makes the agent drop its token: the next hook refreshes", async () => {
    const m = await machine();
    forcedStatus = 401;
    const first = await m.box.ask(hookRequest(payload("op-4")));
    expect(first).toEqual({ ok: true, status: 401, body: "refused" });
    expect(m.fake.grants("refresh_token")).toHaveLength(0);
    forcedStatus = 0;
    const second = await m.box.ask(hookRequest(payload("op-4")));
    expect(second.status).toBe(200);
    expect(m.fake.grants("refresh_token")).toHaveLength(1);
    expect(seen[1]!.headers.authorization).toBe(`Bearer ${m.fake.issued.access.at(-1)}`);
    expect(seen[1]!.headers.authorization).not.toBe(seen[0]!.headers.authorization);
  });

  test("never sends the token to a URL that is neither https nor loopback", async () => {
    const m = await machine({ url: "http://gateway.example.test:8787" });
    expect(await m.box.ask(hookRequest(payload("op-5")))).toEqual({ ok: false, reason: "insecure_url" });
    expect(seen).toHaveLength(0);
  });

  test("a server that does not answer gives upstream_unreachable", async () => {
    const m = await machine({ url: `http://127.0.0.1:${await freePort()}` });
    expect(await m.box.ask(hookRequest(payload("op-6")))).toEqual({ ok: false, reason: "upstream_unreachable" });
  });

  test("a bad request is bad_request; a line over 8 MiB is cut off, a 5 MiB body goes through", async () => {
    const m = await machine();
    expect(await m.box.ask({ op: "hook", harness: "Claude!", body: "{}" })).toEqual({ ok: false, reason: "bad_request" });
    expect(await m.box.ask({ op: "hook", harness: "claude", body: 5 })).toEqual({ ok: false, reason: "bad_request" });
    expect(seen).toHaveLength(0);
    const big = await m.box.ask({ op: "hook", harness: "claude", body: "x".repeat(5 * MIB) });
    expect(big.ok).toBe(true);
    expect(seen[0]!.bytes).toBe(5 * MIB);
    await expect(m.box.ask({ op: "hook", harness: "claude", body: "x".repeat(8 * MIB + 1) })).rejects.toBeDefined();
    // The agent is still up, and other ops keep their 64 KiB limit.
    expect((await m.box.ask({ op: "status" })).ok).toBe(true);
    await expect(m.box.ask({ op: "status", pad: "x".repeat(100 * 1024) })).rejects.toBeDefined();
  });
});

describe("agent loopback listener", () => {
  test("the right key forwards to the server (the peer-uid check passes for this user) with the agent's token and the claim headers", async () => {
    const m = await machine();
    const res = await relayPost(m, payload("rl-1"), { "x-hook-project": "alpha", "x-hook-role": "", authorization: "Bearer stolen", "x-hook-client": "fake/1.0.0" });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(typeof (await res.json())).toBe("object");
    const got = seen[0]!;
    expect(got.path).toBe("/hook/claude");
    expect(got.headers.authorization).toBe(`Bearer ${m.fake.issued.access.at(-1)}`);
    expect(got.headers["x-hook-project"]).toBe("alpha");
    expect(got.headers["x-hook-role"]).toBeUndefined();
    expect(got.headers["x-hook-client"]).toMatch(/^harness-hooks\//);
    expect(got.headers["x-harness-hooks-key"]).toBeUndefined();
  });

  test("one TCP connection serves several hooks", async () => {
    const m = await machine();
    const body = JSON.stringify(payload("rl-2"));
    const conn = createConnection(m.port, "127.0.0.1");
    conn.setEncoding("utf8");
    let text = "";
    conn.on("data", (c: string) => (text += c));
    await new Promise<void>((r) => conn.on("connect", () => r()));
    const send = () => conn.write(`POST /hook/claude HTTP/1.1\r\nhost: 127.0.0.1:${m.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    send();
    await eventually(async () => (text.split("HTTP/1.1 200").length === 2 ? true : undefined));
    send();
    await eventually(async () => (text.split("HTTP/1.1 200").length === 3 ? true : undefined));
    conn.destroy();
    expect(seen).toHaveLength(2);
  });

  test("a wrong key, no key, a wrong Host or an Origin header is 403 with no body and no CORS headers; nothing reaches the server", async () => {
    const m = await machine();
    const post = (extra: string[]) => raw(m.port, ["POST /hook/claude HTTP/1.1", ...extra], JSON.stringify(payload("rl-3")));
    const host = `host: 127.0.0.1:${m.port}`;
    const key = `x-harness-hooks-key: ${KEY}`;
    const refused = [
      await post([host, `x-harness-hooks-key: ${"f".repeat(64)}`]),
      await post([host, "x-harness-hooks-key: short"]),
      await post([host]),
      await post([`host: localhost:${m.port}`, key]),
      await post([`host: 127.0.0.1:${m.port + 1}`, key]),
      await post([host, key, "origin: http://evil.example.test"]),
    ];
    for (const r of refused) {
      expect(r.status).toBe(403);
      expect(r.body).toBe("");
      expect(r.head.toLowerCase()).not.toContain("access-control");
    }
    expect(seen).toHaveLength(0);
  });

  test("other methods are 405 and other paths 404, with no CORS headers", async () => {
    const m = await machine();
    const host = `host: 127.0.0.1:${m.port}`;
    const key = `x-harness-hooks-key: ${KEY}`;
    const options = await raw(m.port, ["OPTIONS /hook/claude HTTP/1.1", host, "origin: http://evil.example.test", "access-control-request-method: POST"]);
    expect(options.status).toBe(405);
    expect(options.head.toLowerCase()).not.toContain("access-control");
    expect((await raw(m.port, ["GET /hook/claude HTTP/1.1", host, key])).status).toBe(405);
    for (const path of ["/", "/hook", "/hook/", "/hook/Claude", "/hook/claude/x", "/hook/claude?a=1", "/status"]) {
      const r = await raw(m.port, [`POST ${path} HTTP/1.1`, host, key], "{}");
      expect(r.status).toBe(404);
      expect(r.head.toLowerCase()).not.toContain("access-control");
    }
    expect(seen).toHaveLength(0);
  });

  test("an upstream problem is a 200 with the fallback, never an error", async () => {
    const m = await machine();
    forcedStatus = 500;
    const refused = await relayPost(m, payload("rl-4"));
    expect(refused.status).toBe(200);
    expect(await refused.json()).toEqual({});
    const down = await machine({ url: `http://127.0.0.1:${await freePort()}` });
    const res = await relayPost(down, payload("rl-4"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  test("a server that fails closed gets the deny answer when the client is set to fail closed", async () => {
    const m = await machine({ url: `http://127.0.0.1:${await freePort()}`, env: { HOOK_SHIM_FAIL: "closed", HOOK_SHIM_DENY_REASON: "closed for test" } });
    const res = await relayPost(m, payload("rl-5"));
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain("closed for test");
  });

  test("not logged in: the first hook of a session carries the notice as systemMessage, the second does not, another session does again", async () => {
    const m = await machine({ loggedIn: false });
    const call = async (session: string) => (await (await relayPost(m, payload(session))).json()) as Record<string, unknown>;
    expect(await call("rl-6a")).toEqual({ systemMessage: NOTICE });
    expect(await call("rl-6a")).toEqual({});
    expect(await call("rl-6b")).toEqual({ systemMessage: NOTICE });
    expect(seen).toHaveLength(0);
  });

  test("a body over 8 MiB is refused without reaching the server", async () => {
    const m = await machine();
    const res = await fetch(`${m.base}/hook/claude`, { method: "POST", headers: { "x-harness-hooks-key": KEY }, body: "x".repeat(8 * MIB + 1) }).catch(() => undefined);
    if (res !== undefined) expect(res.status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  test("the seams name another key file and switch the peer check off (only with HOOK_TEST_SEAMS=1)", async () => {
    const other = "fedcba9876543210".repeat(4);
    const m0 = await machine({ relay: false });
    const file = join(m0.box.root, "other.key");
    await writeFile(file, `${other}\n`, { mode: 0o600 });
    const m = await machine({ key: "none", env: { HOOK_RELAY_KEY_FILE: file, HOOK_RELAY_PEER_CHECK: "off" } });
    expect((await relayPost(m, payload("rl-7"), {}, KEY)).status).toBe(403);
    expect((await relayPost(m, payload("rl-7"), {}, other)).status).toBe(200);
    // Without the seams flag the same variables are ignored: the default key file does not exist, so nothing listens.
    const off = await machine({ key: "none", env: { HOOK_RELAY_KEY_FILE: file, HOOK_TEST_SEAMS: "0" } });
    await expect(relayPost(off, payload("rl-7"), {}, other)).rejects.toBeDefined();
  });
});

describe("harness-hooks status relay line", () => {
  const line = async (m: Machine): Promise<string> => (await m.box.cli(["status"])).stderr.split("\n").find((l) => l.startsWith("relay:")) ?? "";

  test("listening", async () => {
    const m = await machine();
    const result = await m.box.cli(["status"]);
    expect(result.stderr).toContain(`relay: listening on 127.0.0.1:${m.port}\n`);
    expect(result.stdout).toMatch(/^logged in as alice, token valid for \d+ min\n$/);
  });

  test("not configured", async () => {
    expect(await line(await machine({ relay: false }))).toBe("relay: not configured");
  });

  test("key file missing, or open to others", async () => {
    expect(await line(await machine({ key: "none" }))).toBe("relay: key file missing or unsafe");
    expect(await line(await machine({ key: "open" }))).toBe("relay: key file missing or unsafe");
  });

  test("port in use", async () => {
    const port = await freePort();
    const holder = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("") });
    const m = await machine({ env: { HOOK_RELAY_PORT: String(port) } });
    m.occupied.push(holder);
    expect(await line(m)).toBe(`relay: port ${port} in use`);
  });

  test("no agent running (not logged in, so none is started): the configuration decides", async () => {
    const fake = startFakeAuthentik();
    const port = await freePort();
    const box = await makeSandbox(fake, { HOOK_RELAY_PORT: String(port) });
    live.push({ box, fake, occupied: [] });
    const result = await box.cli(["status"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("not logged in\n");
    expect(result.stderr).toContain("relay: key file missing or unsafe");
  });
});

// G13 review F2, F3, m7: the relay's limits and its shutdown.
describe("relay: connection cap, body deadline, graceful shutdown", () => {
  const open = (port: number): Promise<{ conn: ReturnType<typeof createConnection>; closed: () => boolean }> =>
    new Promise((resolve, reject) => {
      let closed = false;
      const conn = createConnection(port, "127.0.0.1");
      // The connect is bounded; once it is made the connection may idle (the tests hold it open on purpose). An error before the connect rejects.
      conn.setTimeout(5000, () => conn.destroy(new Error(`no connection to the relay port ${port} within 5 s`)));
      // A reset before the connect is how the relay's cap can show to the client (it closes the surplus connection at once): that connection
      // counts as closed. Any other error (a refused port) rejects.
      conn.on("error", (error: NodeJS.ErrnoException) => (error.code === "ECONNRESET" ? resolve({ conn, closed: () => true }) : reject(error)));
      conn.on("close", () => (closed = true));
      conn.on("connect", () => {
        conn.setTimeout(0);
        resolve({ conn, closed: () => closed });
      });
    });

  test("F2: at most 32 connections stay open; the rest are closed at once, and the relay serves again when they go", async () => {
    const m = await machine();
    const opened = [];
    for (let i = 0; i < 40; i++) opened.push(await open(m.port));
    await Bun.sleep(400);
    const stayed = opened.filter((c) => !c.closed()).length;
    expect(stayed).toBe(32);
    for (const c of opened) c.conn.destroy();
    await Bun.sleep(200);
    expect((await relayPost(m, payload("cap-1"))).status).toBe(200);
  }, 90_000);

  test("F3: a body that does not arrive within the deadline closes the connection; a body that does arrive is answered", async () => {
    const m = await machine({ env: { HOOK_RELAY_BODY_DEADLINE_MS: "700" } });
    const slow = await open(m.port);
    slow.conn.write(`POST /hook/claude HTTP/1.1\r\nhost: 127.0.0.1:${m.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-length: 1000\r\n\r\n0123456789`);
    await Bun.sleep(300);
    expect(slow.closed()).toBe(false);
    await eventually(async () => (slow.closed() ? true : undefined), 5000);
    // A body that is complete inside the deadline, sent in pieces, is answered.
    const body = JSON.stringify(payload("body-1"));
    const ok = await open(m.port);
    let answer = "";
    ok.conn.on("data", (d) => (answer += d.toString("latin1")));
    ok.conn.write(`POST /hook/claude HTTP/1.1\r\nhost: 127.0.0.1:${m.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body.slice(0, 20)}`);
    await Bun.sleep(150);
    ok.conn.write(body.slice(20));
    await eventually(async () => (answer.startsWith("HTTP/1.1 200") ? true : undefined), 5000);
  }, 30_000);

  test("F3: a 4 MiB body that arrives in 1 KiB pieces costs the agent little CPU (the chunks are joined once, not at every piece)", async () => {
    const m = await machine();
    const body = JSON.stringify({ ...(payload("big-1") as Record<string, unknown>), pad: "x".repeat(4 * MIB) });
    const cpuMs = (): number => {
      const out = Bun.spawnSync(["ss", "-H", "-lxp"]).stdout.toString();
      const line = out.split("\n").find((l) => l.includes(m.box.socket));
      const pid = /pid=(\d+)/.exec(line ?? "")?.[1];
      if (pid === undefined) throw new Error("agent pid not found");
      const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
      return (Number(fields[11]) + Number(fields[12])) * 10;
    };
    const c = await open(m.port);
    c.conn.setNoDelay(true);
    let answer = "";
    c.conn.on("data", (d) => (answer += d.toString("latin1")));
    const before = cpuMs();
    c.conn.write(`POST /hook/claude HTTP/1.1\r\nhost: 127.0.0.1:${m.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n`);
    const bytes = Buffer.from(body);
    for (let at = 0; at < bytes.length; at += 1024) {
      c.conn.write(bytes.subarray(at, at + 1024));
      // a pause shorter than a timer tick, so the agent reads one piece at a time
      const until = performance.now() + 0.15;
      while (performance.now() < until);
      await new Promise((r) => setImmediate(r));
    }
    await eventually(async () => (answer.startsWith("HTTP/1.1 200") ? true : undefined), 20_000);
    const used = cpuMs() - before;
    console.log(`F3 agent CPU for 4 MiB in 1 KiB pieces: ${used} ms`);
    expect(used).toBeLessThan(CPU_BOUND_MS);
  }, 60_000);

  test("m7: stopping the agent lets the hook that is being answered finish on its keep-alive connection", async () => {
    const m = await machine();
    upstreamDelayMs = 700;
    const body = JSON.stringify(payload("drain-1"));
    const c = await open(m.port);
    let answer = "";
    c.conn.on("data", (d) => (answer += d.toString("latin1")));
    c.conn.write(`POST /hook/claude HTTP/1.1\r\nhost: 127.0.0.1:${m.port}\r\nx-harness-hooks-key: ${KEY}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await Bun.sleep(250);
    expect((await m.box.ask({ op: "stop" })).ok).toBe(true);
    await eventually(async () => (answer.includes("HTTP/1.1 200") ? true : undefined), 5000);
    expect(answer).toContain("HTTP/1.1 200");
    await eventually(async () => ((await m.box.agentUp()) ? undefined : true), 10_000);
  }, 30_000);
});
