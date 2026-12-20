import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { makeSandbox, type Sandbox } from "./agent-kit.ts";
import { startFakeAuthentik, type FakeAuthentik } from "./fake-authentik.ts";
import { eventually, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// The agent's socket op `hook` (contract C1), the only way a Claude or Codex hook reaches the server since ADR 0008: the real CLI and agent
// (as built for the bundle), a fake Authentik, the real hooks-server behind a recorder that sees what the agent sent. These are the negative
// paths of the op that the relay tests used to cover; no relay is involved.

const MIB = 1024 * 1024;

interface Seen {
  path: string;
  headers: Record<string, string>;
  bytes: number;
}

let server: RunningServer;
let front: ReturnType<typeof Bun.serve>;
const seen: Seen[] = [];
let forcedStatus = 0;

beforeAll(async () => {
  server = await startServer();
  front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      seen.push({ path: url.pathname, headers: Object.fromEntries(req.headers.entries()), bytes: Buffer.byteLength(text) });
      if (forcedStatus) return new Response("refused", { status: forcedStatus });
      return await fetch(`${server.base}${url.pathname}`, { method: req.method, headers: { "content-type": "application/json" }, body: text });
    },
  });
});
afterAll(async () => {
  await server.stop();
  await front.stop(true);
});

const live: Array<{ box: Sandbox; fake: FakeAuthentik }> = [];
afterEach(async () => {
  seen.length = 0;
  forcedStatus = 0;
  for (const l of live.splice(0)) {
    await l.box.cleanup();
    await l.fake.stop();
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

async function machine(options: { url?: string; loggedIn?: boolean } = {}): Promise<{ box: Sandbox; fake: FakeAuthentik }> {
  const fake = startFakeAuthentik();
  const box = await makeSandbox(fake, { HOOK_URL: options.url ?? front.url.origin });
  const m = { box, fake };
  live.push(m);
  if (options.loggedIn === false) {
    const agent = await box.startCli(["agent"]);
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    void agent.result();
  } else {
    expect((await box.cli(["login", "--no-browser"])).code).toBe(0);
  }
  return m;
}

const payload = (session: string, event = "PreToolUse") => variant(fixture("claude", event), {}, session);
const hookRequest = (body: unknown, headers: Record<string, unknown> = {}, harness = "claude") => ({ op: "hook", harness, body: JSON.stringify(body), headers });

describe("agent socket op hook, against the real agent and the real server", () => {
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
    expect(await m.box.ask(hookRequest(payload("op-3")))).toEqual({ ok: false, reason: "not_logged_in", definitive: true });
    expect(seen).toHaveLength(0);
  });

  test("a 401 from the server makes the agent drop its token: the next hook refreshes", async () => {
    const m = await machine();
    forcedStatus = 401;
    const first = await m.box.ask(hookRequest(payload("op-4")));
    expect(first).toMatchObject({ ok: true, status: 401, body: "refused" });
    const refreshesBefore = m.fake.grants("refresh_token").length;
    forcedStatus = 0;
    const second = await m.box.ask(hookRequest(payload("op-4")));
    expect(second.status).toBe(200);
    expect(m.fake.grants("refresh_token").length).toBe(refreshesBefore + 1);
    expect(seen[1]!.headers.authorization).toBe(`Bearer ${m.fake.issued.access.at(-1)}`);
    expect(seen[1]!.headers.authorization).not.toBe(seen[0]!.headers.authorization);
  });

  test("a 403 from the server drops the token the same way", async () => {
    const m = await machine();
    forcedStatus = 403;
    expect(await m.box.ask(hookRequest(payload("op-4b")))).toMatchObject({ ok: true, status: 403 });
    const refreshesBefore = m.fake.grants("refresh_token").length;
    forcedStatus = 0;
    expect((await m.box.ask(hookRequest(payload("op-4b")))).status).toBe(200);
    expect(m.fake.grants("refresh_token").length).toBe(refreshesBefore + 1);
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
