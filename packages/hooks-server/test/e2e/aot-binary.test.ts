import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AntigravityHook, encodeAntigravityOutput, packageVersion, shimPath } from "@stateforge-labs/harness-hooks";
import { makeSandbox, type Sandbox } from "./agent-kit.ts";
import { startFakeAuthentik, type FakeAuthentik } from "./fake-authentik.ts";
import { startFakeHookAgent, type FakeHookAgent } from "./fake-hook-agent.ts";
import { startServer, type RunningServer } from "./harness.ts";
import { buildBundle, installKit, type InstallKit } from "./install-kit.ts";
import { fixture, fixtures, variant } from "./kit.ts";
import { BINARY_ENTRY, compileBinary } from "../../scripts/lib/compile-binary.ts";
import { rcodesignPath, verifyAdHoc } from "../../scripts/lib/sign-darwin.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// The compiled `harness-hooks` binary (contract C3 of docs/plans/g13-fast-hook-client/contract.md), built once with the contract's flags
// for this machine's platform and run as the harness runs it: stdin payload in, answer on stdout, exit 0. The server is the real one.

const NOTICE = "harness-hooks: not logged in; run 'harness-hooks login'";
const REFRESH_GRANT = "refresh_token";
const KILL_DEADLINE_MS = 25_000;
const REPO = join(import.meta.dir, "..", "..", "..", "..");
const FAKE_AGENT_PROGRAM = join(import.meta.dir, "fake-hook-agent.ts");
const TARGET = `bun-${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
const CLAIMS = "ENG_PROJECT=project,ENG_AGENT_ROLE=role";

const root = mkdtempSync(join(tmpdir(), "hh-aot-"));
const binary = join(root, "harness-hooks");
let server: RunningServer;
let front: ReturnType<typeof Bun.serve>;
const seen: Array<{ authorization: string | null; headers: Record<string, string>; path: string }> = [];
let frontDelayMs = 0;
const boxes: Sandbox[] = [];
const fakes: FakeAuthentik[] = [];
const agents: FakeHookAgent[] = [];

beforeAll(async () => {
  await compileBinary(TARGET, binary, `${packageVersion()}+dev`);
  server = await startServer();
  front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push({ authorization: req.headers.get("authorization"), headers: Object.fromEntries(req.headers), path: url.pathname });
      if (frontDelayMs) await Bun.sleep(frontDelayMs);
      return await fetch(`${server.base}${url.pathname}`, { method: req.method, headers: { "content-type": "application/json" }, body: await req.text() });
    },
  });
}, 120_000);
afterAll(async () => {
  await server.stop();
  await front.stop(true);
  rmSync(root, { recursive: true, force: true });
});
afterEach(async () => {
  seen.length = 0;
  frontDelayMs = 0;
  for (const a of agents.splice(0)) a.stop();
  for (const f of fakes.splice(0)) await f.stop();
  for (const b of boxes.splice(0)) await b.cleanup();
});

async function machine(): Promise<{ fake: FakeAuthentik; box: Sandbox; env: Record<string, string> }> {
  const fake = startFakeAuthentik();
  fakes.push(fake);
  const box = await makeSandbox(fake);
  boxes.push(box);
  return { fake, box, env: { ...box.env, HOOK_URL: front.url.origin } };
}

const fakeAgent = (box: Sandbox, options: Omit<Parameters<typeof startFakeHookAgent>[0], "dir"> = { upstream: front.url.origin }): FakeHookAgent => {
  const agent = startFakeHookAgent({ dir: box.socketDir, ...options });
  agents.push(agent);
  return agent;
};

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

async function run(args: string[], env: Record<string, string | undefined>, stdin: string, program: string[] = [binary]): Promise<Ran> {
  const clean = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
  const started = performance.now();
  const proc = Bun.spawn([...program, ...args], { env: clean, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), KILL_DEADLINE_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code: proc.signalCode ? null : code, stdout: await new Response(proc.stdout).text(), stderr: await new Response(proc.stderr).text(), ms: performance.now() - started };
}

const hook = (env: Record<string, string | undefined>, payload: unknown, harness = "claude"): Promise<Ran> => run(["hook", harness], env, typeof payload === "string" ? payload : JSON.stringify(payload));
const sessionStart = (name: string) => variant(fixture("claude", "SessionStart"), {}, `${name}-${crypto.randomUUID()}`);
const answered = (r: Ran) => JSON.parse(r.stdout) as { systemMessage?: string; hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string } };
const closedUrl = (): string => {
  const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() {}, data() {}, close() {}, error() {} } });
  const port = l.port;
  l.stop(true);
  return `http://127.0.0.1:${port}`;
};

/** Logs in with the binary itself (`login --import`), which starts `<self> agent`. */
async function loginByBinary(fake: FakeAuthentik, box: Sandbox, env: Record<string, string>): Promise<void> {
  const file = join(root, `login-${crypto.randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(fake.mint()), { mode: 0o600 });
  const r = await run(["login", "--import", file], env, "");
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("logged in as alice");
  expect(await box.agentUp()).toBe(true);
}

async function stopAgent(box: Sandbox): Promise<void> {
  await box.ask({ op: "stop" }).catch(() => undefined);
  for (let i = 0; i < 200 && (await box.agentUp()); i++) await Bun.sleep(25);
  expect(await box.agentUp()).toBe(false);
}

// Without code splitting the bundler hoists the node: imports of every dynamically imported command (agent, login, status) to the
// top of the one bundle, and each hook start pays for node:net, node:http and node:child_process (~10 ms, study F3).
test("the hook path's entry chunk loads no network, process or crypto module", async () => {
  const out = await Bun.build({ entrypoints: [BINARY_ENTRY], target: "bun", format: "esm", splitting: true, conditions: ["stateforge-source"] });
  expect(out.success).toBe(true);
  const entry = out.outputs.find((o) => o.kind === "entry-point");
  const text = await entry!.text();
  const imported = [...text.matchAll(/^import[^;]*?from\s*"(?:node:)?([a-z_/]+)"/gm)].map((m) => m[1]);
  expect(imported.filter((name) => ["net", "http", "https", "child_process", "crypto", "stream", "tls"].includes(name!))).toEqual([]);
});

describe("e2e: the AOT binary, hook through the agent socket", () => {
  test("a hook goes through op hook with the claim headers and the real server's answer comes back, exit 0", async () => {
    const { box, env } = await machine();
    const agent = fakeAgent(box);
    const payload = sessionStart("aot-agent");
    const r = await hook({ ...env, HOOK_SHIM_ENV_HEADERS: CLAIMS, ENG_PROJECT: "demo", ENG_AGENT_ROLE: "dev" }, payload);
    expect(r.code).toBe(0);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(r.stdout.endsWith("\n")).toBe(true);
    expect(agent.requests).toHaveLength(1);
    expect(agent.requests[0]).toEqual({ op: "hook", harness: "claude", body: JSON.stringify(payload), headers: { "x-hook-project": "demo", "x-hook-role": "dev" } });
    expect(seen[0]!.headers["x-hook-project"]).toBe("demo");
  });

  test("the claim headers are the shim's: same environment and client.env, same x-hook-* headers at the server", async () => {
    const { box, env } = await machine();
    // No issuer: both clients take the static token, so both talk to the server themselves.
    const configDir = join(box.root, "config", "harness-hooks");
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(configDir, "client.env"), `HOOK_SHIM_ENV_HEADERS=${CLAIMS},ENG_DOMAIN=domain\n`, { mode: 0o600 });
    const base = { ...env, HOOK_AUTH_ISSUER: undefined, HOOK_TOKEN: "static-token", ENG_PROJECT: "demo", ENG_AGENT_ROLE: "bad value!", ENG_DOMAIN: "eng.example.test" };
    const payload = sessionStart("aot-claims");
    const viaShim = await run(["--harness", "claude"], base, JSON.stringify(payload), [process.execPath, shimPath]);
    const viaBinary = await hook(base, payload);
    expect(JSON.parse(viaBinary.stdout)).toEqual(JSON.parse(viaShim.stdout));
    expect(seen).toHaveLength(2);
    const claims = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith("x-hook-")));
    expect(claims(seen[1]!.headers)).toEqual(claims(seen[0]!.headers));
    expect(claims(seen[1]!.headers)).toMatchObject({ "x-hook-project": "demo", "x-hook-domain": "eng.example.test" });
    expect(claims(seen[1]!.headers)["x-hook-role"]).toBeUndefined();
    expect(seen[1]!.authorization).toBe("Bearer static-token");
  });
});

describe("e2e: Antigravity command hooks through the compiled binary and packaged shim", () => {
  let kit: InstallKit;
  let shim: string[];
  beforeAll(async () => {
    kit = await installKit();
    shim = ["sh", join(kit.dir, "shim", "run-shim.sh")];
  }, 60_000);
  afterAll(() => kit?.cleanup());

  const compiled = [binary, "hook"];

  test("all six native events reach /hook/antigravity through the login agent and return the server's answer", async () => {
    const { fake, box, env } = await machine();
    await loginByBinary(fake, box, env);
    const cases = fixtures("antigravity");
    for (const f of cases) {
      for (const program of [compiled, shim]) {
        const r = await run(["antigravity", f.event], { ...env, HOOK_RUNTIME: process.execPath }, JSON.stringify(variant(f)), program);
        expect(r.code).toBe(0);
        expect(JSON.parse(r.stdout)).toEqual(f.expected.body);
      }
    }
    expect(seen).toHaveLength(cases.length * 2);
    for (const request of seen) {
      expect(request.path).toBe("/hook/antigravity");
      expect(fake.issued.access).toContain(request.authorization!.slice("Bearer ".length));
    }
  }, 30_000);

  test("closed clients deny only the three blocking events, even without a runtime or before reading stdin", async () => {
    const { env } = await machine();
    const reason = 'offline "test" \\ retry';
    const down = { ...env, HOOK_AUTH_ISSUER: undefined, HOOK_URL: closedUrl(), HOOK_SHIM_FAIL: "closed", HOOK_SHIM_DENY_REASON: reason };
    for (const event of Object.values(AntigravityHook)) {
      const input = JSON.stringify(fixture("antigravity", event).payload);
      const expected = encodeAntigravityOutput({ deny: { reason } }, event);
      for (const program of [compiled, shim]) {
        const r = await run(["antigravity", event], { ...down, HOOK_RUNTIME: process.execPath }, input, program);
        expect(r.code).toBe(0);
        expect(JSON.parse(r.stdout)).toEqual(expected);
      }
      const missing = await run(["antigravity", event], down, input, shim);
      expect(missing.code).toBe(0);
      expect(JSON.parse(missing.stdout)).toEqual(expected);
    }
    for (const program of [compiled, shim]) {
      const early = await run(["antigravity", "PreToolUse"], { ...down, HOOK_RUNTIME: process.execPath, HOOK_TEST_AGENT_SETTINGS_THROW: "1" }, "", program);
      expect(early.code).toBe(0);
      expect(JSON.parse(early.stdout)).toEqual({ decision: "deny", reason });
    }
  }, 30_000);
});

/** The p-th percentile of the samples (nearest rank), in ms. */
const pct = (xs: number[], f: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * f))]!;
const WAIT_LINE = /harness-hooks hook: login wait (\d+) ms/;
/** How long the agent made the hook wait for the login (the binary prints it with HOOK_TEST_SEAMS=1; contract C9). */
const waitOf = (r: Ran): number => Number(WAIT_LINE.exec(r.stderr)?.[1] ?? Number.NaN);
const WARM_RUNS = 200;
const WARM_P50_MS = 30;
const WARM_P95_MS = 50;
const COLD_OUTSIDE_WAIT_MS = 150;
const START_WINDOW_MS = 1000;
const WAIT_SLACK_MS = 40;
const COLD_REFRESH_MS = 300;

/** One harness of the latency targets: the payload of its first event and the binary's command line. */
const HARNESSES = [
  { name: "claude SessionStart", harness: "claude", payload: (n: string) => sessionStart(n) },
  // PreToolUse is the hook that runs most often, and it does not do the once-a-day refresh check that SessionStart does
  { name: "claude PreToolUse", harness: "claude", payload: (n: string) => variant(fixture("claude", "PreToolUse"), {}, `${n}-${crypto.randomUUID()}`) },
  { name: "codex SessionStart", harness: "codex", payload: (n: string) => variant(fixture("codex", "SessionStart"), {}, `${n}-${crypto.randomUUID()}`) },
] as const;

describe("e2e: the latency targets of ADR 0008, through the real hooks-server and the compiled binary", () => {
  for (const harness of HARNESSES) {
    test(`${harness.name}: warm, p50 <= ${WARM_P50_MS} ms and p95 <= ${WARM_P95_MS} ms per hook through the real agent`, async () => {
      const { fake, box, env } = await machine();
      await loginByBinary(fake, box, env);
      const body = JSON.stringify(harness.payload("latency-warm"));
      for (let i = 0; i < 3; i++) await hook(env, body, harness.harness);
      const times: number[] = [];
      const before = seen.length;
      for (let i = 0; i < WARM_RUNS; i++) {
        const r = await hook(env, body, harness.harness);
        expect(r.code).toBe(0);
        times.push(r.ms);
      }
      expect(seen.length - before).toBe(WARM_RUNS);
      const p50 = pct(times, 0.5);
      const p95 = pct(times, 0.95);
      const max = Math.max(...times);
      console.log(`LATENCY ${harness.name} warm, n=${WARM_RUNS}: p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${max.toFixed(1)} ms (targets ${WARM_P50_MS} / ${WARM_P95_MS}); payload ${body.length} bytes`);
      if (process.env.LATENCY_DUMP) writeFileSync(`${process.env.LATENCY_DUMP}.${harness.name.replaceAll(" ", "-")}.json`, JSON.stringify({ times, bytes: body.length }));
      expect(p50).toBeLessThanOrEqual(WARM_P50_MS);
      expect(p95).toBeLessThanOrEqual(WARM_P95_MS);
    }, 120_000);

    test(`${harness.name}: cold, the first hook after the agent was stopped takes <= ${COLD_OUTSIDE_WAIT_MS} ms outside the login wait, and the server answers it`, async () => {
      const { fake, box, env } = await machine();
      await loginByBinary(fake, box, env);
      await stopAgent(box);
      // a token endpoint as slow as the real one at its median: the first hook waits for the refresh, then the server answers
      fake.refreshDelayMs = COLD_REFRESH_MS;
      const r = await hook({ ...env, HOOK_TEST_SEAMS: "1", HOOK_REPORT_LOGIN_WAIT: "1" }, JSON.stringify(harness.payload("latency-cold")), harness.harness);
      expect(r.code).toBe(0);
      const waited = waitOf(r);
      expect(waited).toBeGreaterThan(0);
      // `waited` is the agent's own `waited_ms`: it covers everything the agent does before it can use the login, the store or keyring load included (the ADR's definition of the login wait)
      const outside = r.ms - waited;
      console.log(`LATENCY ${harness.name} cold: ${r.ms.toFixed(0)} ms with the login wait, ${outside.toFixed(0)} ms without it (the wait was ${waited} ms; target <= ${COLD_OUTSIDE_WAIT_MS} outside)`);
      expect(seen).toHaveLength(1);
      // SessionStart answers with context; an allowed PreToolUse is `{}` too, so for it the call that reached the server is the proof
      if (harness.name.endsWith("SessionStart")) expect(r.stdout.trim()).not.toBe("{}");
      expect(outside).toBeLessThanOrEqual(COLD_OUTSIDE_WAIT_MS);
    }, 60_000);

    test(`${harness.name}: cold with a token endpoint slower than 1 s, the wait is at most ${START_WINDOW_MS} ms and the hook answers {}; the next hook is answered by the server`, async () => {
      const { fake, box, env } = await machine();
      await loginByBinary(fake, box, env);
      await stopAgent(box);
      fake.refreshDelayMs = 1500;
      const r = await hook({ ...env, HOOK_TEST_SEAMS: "1", HOOK_REPORT_LOGIN_WAIT: "1" }, JSON.stringify(harness.payload("latency-slow")), harness.harness);
      expect(r.code).toBe(0);
      const waited = waitOf(r);
      console.log(`LATENCY ${harness.name} cold, slow token endpoint (1500 ms): the hook waited ${waited} ms (limit ${START_WINDOW_MS}), ${r.ms.toFixed(0)} ms in all, answer ${r.stdout.trim()}`);
      expect(r.stdout.trim()).toBe("{}");
      expect(seen).toHaveLength(0);
      expect(waited).toBeLessThanOrEqual(START_WINDOW_MS + WAIT_SLACK_MS);
      expect(waited).toBeGreaterThan(START_WINDOW_MS / 2);
      expect(r.ms).toBeLessThan(START_WINDOW_MS + 500);
      // the refresh ends in the background: the next hook finds the token and the server answers it
      fake.refreshDelayMs = 0;
      for (let i = 0; i < 60 && seen.length === 0; i++) {
        const next = await hook({ ...env, HOOK_TEST_SEAMS: "1", HOOK_REPORT_LOGIN_WAIT: "1" }, JSON.stringify(harness.payload("latency-slow-next")), harness.harness);
        if (next.stdout.trim() !== "{}") break;
        await Bun.sleep(100);
      }
      expect(seen.length).toBeGreaterThan(0);
    }, 60_000);
  }
});

describe("e2e: the AOT binary, agent down", () => {
  test("it starts the agent detached under the start lock and retries; the agent outlives the hook", async () => {
    const { box, env } = await machine();
    const log = join(box.root, "agent.log");
    const r = await hook({ ...env, HOOK_AGENT_ENTRY: FAKE_AGENT_PROGRAM, HOOK_RUNTIME: process.execPath, FAKE_AGENT_UPSTREAM: front.url.origin, FAKE_AGENT_LOG: log }, sessionStart("aot-start"));
    expect(r.code).toBe(0);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["started", "hook"]);
    expect(existsSync(join(box.socketDir, "start.lock"))).toBe(false);
    expect(await box.agentUp()).toBe(true);
  });

  test("with no seam the binary starts itself (`<self> agent`) and the hook is answered", async () => {
    const { fake, box, env } = await machine();
    await loginByBinary(fake, box, env);
    await stopAgent(box);
    const r = await hook(env, sessionStart("aot-self"));
    expect(r.code).toBe(0);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(seen).toHaveLength(1);
    expect(fake.issued.access).toContain(seen[0]!.authorization!.slice("Bearer ".length));
    expect(await box.agentUp()).toBe(true);
  });

  test("the real agent relays op hook: the hook process renews nothing itself", async () => {
    const { fake, box, env } = await machine();
    await loginByBinary(fake, box, env);
    const before = fake.grants(REFRESH_GRANT).length;
    const r = await hook(env, sessionStart("aot-real-agent"));
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(fake.grants(REFRESH_GRANT).length).toBe(before);
    expect(fake.issued.access).toContain(seen[0]!.authorization!.slice("Bearer ".length));
  });

  test("an event left on the shim (or the OpenCode plugin) on a binary install starts the binary itself as the agent", async () => {
    const { fake, box, env } = await machine();
    await loginByBinary(fake, box, env);
    await stopAgent(box);
    // The installer's layout: $XDG_DATA_HOME/harness-hooks/current/bin/harness-hooks.
    const dataHome = env.XDG_DATA_HOME;
    expect(dataHome).toBeTruthy();
    const installed = join(dataHome!, "harness-hooks", "current", "bin", "harness-hooks");
    await mkdir(join(installed, ".."), { recursive: true });
    writeFileSync(installed, readFileSync(binary), { mode: 0o755 });
    const r = await run(["--harness", "claude"], env, JSON.stringify(sessionStart("shim-on-binary")), [process.execPath, shimPath]);
    expect(r.code).toBe(0);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(fake.issued.access).toContain(seen[0]!.authorization!.slice("Bearer ".length));
    expect(await box.agentUp()).toBe(true);
  });

  test("the agent cannot start: one direct call with the stored login (renew, save the rotated token, post)", async () => {
    const { fake, box, env } = await machine();
    await loginByBinary(fake, box, env);
    await stopAgent(box);
    const noStart = { ...env, HOOK_AGENT_ENTRY: join(box.root, "missing-agent.js") };
    const before = fake.grants(REFRESH_GRANT).length;
    const r = await hook(noStart, sessionStart("aot-direct"));
    expect(r.code).toBe(0);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(fake.grants(REFRESH_GRANT).length).toBe(before + 1);
    expect(fake.issued.access).toContain(seen[0]!.authorization!.slice("Bearer ".length));
    expect(await box.agentUp()).toBe(false);
    // The rotated refresh token is stored: the next direct call renews with it, not with the spent one.
    expect((JSON.parse(await readFile(box.refreshFile, "utf8")) as { refresh_token: string }).refresh_token).toBe(fake.issued.refresh.at(-1)!);
    expect(answered(await hook(noStart, sessionStart("aot-direct-2"))).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(seen).toHaveLength(2);
  });

  test("the agent cannot start and nobody is logged in: {} with the notice once per session, and the server is not called", async () => {
    const { box, env } = await machine();
    const noStart = { ...env, HOOK_AGENT_ENTRY: join(box.root, "missing-agent.js") };
    const session = sessionStart("aot-nologin");
    expect(answered(await hook(noStart, session))).toEqual({ systemMessage: NOTICE });
    expect(JSON.parse((await hook(noStart, session)).stdout)).toEqual({});
    expect(seen).toHaveLength(0);
  });
});

describe("e2e: the AOT binary, failures answer {} within the deadline", () => {
  test("the server is down: {} fast, through the agent and through the direct call", async () => {
    const { box, env } = await machine();
    const down = { ...env, HOOK_URL: closedUrl() };
    const agent = fakeAgent(box, { upstream: down.HOOK_URL });
    const viaAgent = await hook(down, sessionStart("aot-down"));
    expect(viaAgent.code).toBe(0);
    expect(JSON.parse(viaAgent.stdout)).toEqual({});
    expect(viaAgent.ms).toBeLessThan(1500);
    expect(agent.requests).toHaveLength(1);
    const direct = await hook({ ...down, HOOK_AUTH_ISSUER: undefined, HOOK_TOKEN: "static-token" }, sessionStart("aot-down-direct"));
    expect(direct.code).toBe(0);
    expect(JSON.parse(direct.stdout)).toEqual({});
    expect(direct.ms).toBeLessThan(1500);
  });

  test("the agent never answers: {} at the deadline, not later", async () => {
    const { box, env } = await machine();
    fakeAgent(box, { delayMs: Infinity });
    const r = await hook({ ...env, HOOK_SHIM_TIMEOUT_MS: "700" }, sessionStart("aot-timeout"));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({});
    expect(r.ms).toBeGreaterThanOrEqual(650);
    expect(r.ms).toBeLessThan(2500);
  });

  test("F5: the direct call does not follow a redirect with the bearer token; a 3xx is a failure that answers {}", async () => {
    const { env } = await machine();
    const hits: Array<{ path: string; authorization: string | null }> = [];
    const redirecting = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        hits.push({ path: url.pathname, authorization: req.headers.get("authorization") });
        return url.pathname.startsWith("/hook/") ? new Response(null, { status: 307, headers: { location: "/elsewhere" } }) : new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    try {
      const r = await hook({ ...env, HOOK_URL: redirecting.url.origin, HOOK_AUTH_ISSUER: undefined, HOOK_TOKEN: "static-token" }, sessionStart("aot-redirect"));
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({});
      expect(hits.map((h) => h.path)).toEqual(["/hook/claude"]);
    } finally {
      await redirecting.stop(true);
    }
  });

  test("the server answers too late for the direct call: {} at the deadline", async () => {
    const { env } = await machine();
    frontDelayMs = 5000;
    const r = await hook({ ...env, HOOK_AUTH_ISSUER: undefined, HOOK_TOKEN: "static-token", HOOK_SHIM_TIMEOUT_MS: "700" }, sessionStart("aot-late"));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({});
    expect(r.ms).toBeLessThan(2500);
  });

  test("the exit code is 0 for an empty, a broken and a valid payload, with the server down", async () => {
    const { env } = await machine();
    const down = { ...env, HOOK_URL: closedUrl(), HOOK_AUTH_ISSUER: undefined, HOOK_TOKEN: "static-token" };
    for (const input of ["", "not json", JSON.stringify(sessionStart("aot-exit"))]) {
      const r = await hook(down, input);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({});
    }
  });

  test("m8: a bad harness name gets the usage line on stderr and still exit 0 with {}", async () => {
    const r = await run(["hook", "Bad Name"], {}, "{}");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({});
    expect(r.stderr).toContain("usage:");
  });

  test("m8: a closed stdout (EPIPE) does not change the exit code", async () => {
    const { box, env } = await machine();
    fakeAgent(box, { reply: { ok: true, status: 200, body: "{}" } });
    writeFileSync(join(root, "stdin.json"), JSON.stringify(sessionStart("aot-epipe")));
    const proc = Bun.spawn(["sh", "-c", '"$0" hook claude SessionStart <"$1" >&-; echo "exit=$?"', binary, join(root, "stdin.json")], {
      env: { ...env, HOOK_SHIM_TIMEOUT_MS: "3000" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out.trim()).toBe("exit=0");
  });

  test("m1: a harness that never closes stdin gets {} at the deadline, not a hang", async () => {
    const { env } = await machine();
    const proc = Bun.spawn([binary, "hook", "claude", "SessionStart"], { env: { ...env, HOOK_SHIM_TIMEOUT_MS: "700" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const started = performance.now();
    const timer = setTimeout(() => proc.kill(), KILL_DEADLINE_MS);
    const code = await proc.exited;
    clearTimeout(timer);
    expect(proc.signalCode).toBeNull();
    expect(code).toBe(0);
    expect(JSON.parse(await new Response(proc.stdout).text())).toEqual({});
    expect(performance.now() - started).toBeLessThan(2500);
  });

  test("m2: when the deadline wins, the agent start lock is removed at once", async () => {
    const { box, env } = await machine();
    const r = await hook({ ...env, HOOK_AGENT_ENTRY: FAKE_AGENT_PROGRAM, HOOK_RUNTIME: process.execPath, FAKE_AGENT_NEVER: "1", HOOK_SHIM_TIMEOUT_MS: "1200" }, sessionStart("aot-lock"));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({});
    expect(existsSync(join(box.socketDir, "start.lock"))).toBe(false);
    await box.ask({ op: "stop" }).catch(() => undefined);
  });

  test("m2: when the deadline wins during the direct call, direct.lock is removed at once", async () => {
    const { fake, box, env } = await machine();
    await loginByBinary(fake, box, env);
    await stopAgent(box);
    fake.refreshDelayMs = 4000;
    const r = await hook({ ...env, HOOK_AGENT_ENTRY: join(root, "no-such-agent"), HOOK_RUNTIME: process.execPath, HOOK_SHIM_TIMEOUT_MS: "900" }, sessionStart("aot-direct-lock"));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({});
    expect(existsSync(join(box.socketDir, "direct.lock"))).toBe(false);
  });

  test("HOOK_SHIM_FAIL=closed gives the shim's refusal for claude and codex", async () => {
    const { env } = await machine();
    const down = { ...env, HOOK_URL: closedUrl(), HOOK_AUTH_ISSUER: undefined, HOOK_TOKEN: "static-token", HOOK_SHIM_FAIL: "closed" };
    for (const harness of ["claude", "codex"]) {
      const input = JSON.stringify({ hook_event_name: "PreToolUse", session_id: `aot-closed-${harness}`, tool_name: "Bash", tool_input: { command: "ls" } });
      const viaShim = await run(["--harness", harness], down, input, [process.execPath, shimPath]);
      const viaBinary = await hook(down, input, harness);
      expect(viaBinary.code).toBe(0);
      expect(JSON.parse(viaBinary.stdout)).toEqual(JSON.parse(viaShim.stdout));
      expect(answered(viaBinary).hookSpecificOutput?.permissionDecision).toBe("deny");
    }
  });
});

describe("e2e: the AOT binary, notices and secrets", () => {
  test("not logged in: one notice per session for Claude (systemMessage), a new session gets its own", async () => {
    const { box, env } = await machine();
    fakeAgent(box, { notLoggedIn: true });
    const session = sessionStart("aot-notice");
    expect(answered(await hook(env, session))).toEqual({ systemMessage: NOTICE });
    expect(JSON.parse((await hook(env, session)).stdout)).toEqual({});
    expect(answered(await hook(env, sessionStart("aot-notice-other")))).toEqual({ systemMessage: NOTICE });
  });

  test("not logged in: Codex gets the notice on stderr at SessionStart only, once", async () => {
    const { box, env } = await machine();
    fakeAgent(box, { notLoggedIn: true });
    const session = variant(fixture("codex", "SessionStart"), {}, `aot-notice-codex-${crypto.randomUUID()}`);
    const first = await hook(env, session, "codex");
    expect(first.stderr).toBe(`${NOTICE}\n`);
    expect(JSON.parse(first.stdout)).toEqual({});
    expect((await hook(env, session, "codex")).stderr).toBe("");
  });

  test("no token or login secret is in argv, environment or files of the hook, the agent it started, or the sandbox", async () => {
    const { fake, box, env } = await machine();
    await loginByBinary(fake, box, env);
    await stopAgent(box);
    const noStart = { ...env, HOOK_AGENT_ENTRY: join(box.root, "missing-agent.js") };
    frontDelayMs = 2500;
    const proc = Bun.spawn([binary, "hook", "claude"], { env: noStart, stdin: new TextEncoder().encode(JSON.stringify(sessionStart("aot-secrets"))), stdout: "pipe", stderr: "pipe" });
    // Wait until the hook holds its token and the request is in flight at the server.
    for (let i = 0; i < 400 && seen.length === 0; i++) await Bun.sleep(10);
    expect(seen).toHaveLength(1);
    const secrets = [...fake.issued.access, ...fake.issued.refresh];
    const holders = processesWithEnv(box.runtimeDir);
    expect(holders).toContain(proc.pid);
    for (const pid of holders) {
      const text = `${readFileSync(`/proc/${pid}/cmdline`, "latin1")}${readFileSync(`/proc/${pid}/environ`, "latin1")}`;
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
    const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    await proc.exited;
    for (const secret of secrets) expect(out).not.toContain(secret);
    // The access token is nowhere on disk; the refresh token only in the 0600 store.
    for (const file of await box.allFiles()) {
      for (const access of fake.issued.access) expect(file.text).not.toContain(access);
      if (file.path !== box.refreshFile) for (const refresh of fake.issued.refresh) expect(file.text).not.toContain(refresh);
    }
  });
});

/** The pids of processes whose environment holds this value (the hook, and an agent it started, share the sandbox's runtime dir). */
function processesWithEnv(value: string): number[] {
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${name}/environ`, "latin1").includes(`XDG_RUNTIME_DIR=${value}`)) pids.push(Number(name));
    } catch {
      continue;
    }
  }
  return pids;
}

describe("e2e: the bundle carries the binaries", () => {
  test("the build gzips reproducibly, records platform and unpacked sha256/size, and the unpacked file runs", async () => {
    const a = await buildBundle({ serial: 5, platforms: "linux-x64" });
    const b = await buildBundle({ serial: 5, platforms: "linux-x64" });
    try {
      const path = join("bin", "linux-x64", "harness-hooks.gz");
      const gz = await readFile(join(a.out, path));
      expect(Buffer.compare(gz, await readFile(join(b.out, path)))).toBe(0);
      expect(gz.subarray(0, 3)).toEqual(Buffer.from([0x1f, 0x8b, 0x08]));
      expect(gz.readUInt32LE(4)).toBe(0);
      const manifest = JSON.parse(await readFile(join(a.out, "manifest.json"), "utf8")) as { files: Record<string, unknown>[] };
      const entry = manifest.files.find((f) => f.path === path)!;
      const unpacked = Bun.gunzipSync(gz);
      expect(entry).toMatchObject({ platform: "linux-x64", size: gz.length, unpacked_size: unpacked.length, unpacked_sha256: new Bun.CryptoHasher("sha256").update(unpacked).digest("hex") });
      expect(manifest.files.filter((f) => "platform" in f)).toHaveLength(1);
      const exe = join(a.root, "unpacked");
      await Bun.write(exe, unpacked);
      chmodSync(exe, 0o755);
      const version = await run(["version"], {}, "", [exe]);
      expect(version.stdout).toBe(`harness-hooks ${packageVersion()}+5\n`);
    } finally {
      rmSync(a.root, { recursive: true, force: true });
      rmSync(b.root, { recursive: true, force: true });
    }
  }, 120_000);
});

const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CS_ADHOC = 0x2;

/** Reads the Mach-O's code signature itself (not through rcodesign): the number of code directories, whether it is ad hoc, and the page hashes that do not match the file. */
function readSignature(file: Uint8Array): { directories: number; adhoc: boolean; badPages: number; coveredBytes: number } {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let at = 32;
  let signature: { offset: number; size: number } | undefined;
  for (let i = 0, n = view.getUint32(16, true); i < n; i++) {
    if (view.getUint32(at, true) === LC_CODE_SIGNATURE) signature = { offset: view.getUint32(at + 8, true), size: view.getUint32(at + 12, true) };
    at += view.getUint32(at + 4, true);
  }
  if (!signature || view.getUint32(signature.offset, false) !== CSMAGIC_EMBEDDED_SIGNATURE) throw new Error("no embedded signature");
  const out = { directories: 0, adhoc: false, badPages: 0, coveredBytes: 0 };
  for (let i = 0, n = view.getUint32(signature.offset + 8, false); i < n; i++) {
    const cd = signature.offset + view.getUint32(signature.offset + 12 + 8 * i + 4, false);
    if (view.getUint32(cd, false) !== CSMAGIC_CODEDIRECTORY) continue;
    out.directories++;
    out.adhoc = (view.getUint32(cd + 12, false) & CS_ADHOC) !== 0;
    const hashAt = cd + view.getUint32(cd + 16, false);
    const pages = view.getUint32(cd + 28, false);
    out.coveredBytes = view.getUint32(cd + 32, false);
    const hashSize = view.getUint8(cd + 36);
    const pageSize = 2 ** view.getUint8(cd + 39);
    for (let p = 0; p < pages; p++) {
      const page = file.subarray(p * pageSize, Math.min((p + 1) * pageSize, out.coveredBytes));
      const want = Buffer.from(file.subarray(hashAt + p * hashSize, hashAt + (p + 1) * hashSize)).toString("hex");
      if (new Bun.CryptoHasher("sha256").update(page).digest("hex").slice(0, hashSize * 2) !== want) out.badPages++;
    }
  }
  return out;
}

describe("e2e: the darwin binaries in the bundle", () => {
  test("both carry one valid ad-hoc signature over the whole unpacked file, and the build is reproducible with it", async () => {
    const a = await buildBundle({ serial: 6, platforms: "darwin-arm64,darwin-x64" });
    const b = await buildBundle({ serial: 6, platforms: "darwin-arm64,darwin-x64" });
    try {
      const tool = await rcodesignPath();
      for (const platform of ["darwin-arm64", "darwin-x64"]) {
        const path = join("bin", platform, "harness-hooks.gz");
        const gz = await readFile(join(a.out, path));
        expect(Buffer.compare(gz, await readFile(join(b.out, path)))).toBe(0);
        const unpacked = Bun.gunzipSync(gz);
        const signature = readSignature(unpacked);
        expect(signature).toMatchObject({ directories: 1, adhoc: true, badPages: 0 });
        // The signed part ends where the signature starts; the signature ends the file.
        expect(signature.coveredBytes).toBeGreaterThan(unpacked.length - 2_000_000);
        const file = join(a.root, `${platform}-unpacked`);
        await Bun.write(file, unpacked);
        await verifyAdHoc(tool, file);
      }
    } finally {
      rmSync(a.root, { recursive: true, force: true });
      rmSync(b.root, { recursive: true, force: true });
    }
  }, 180_000);
});
