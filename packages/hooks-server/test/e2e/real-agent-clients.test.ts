import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "@stateforge-labs/harness-hooks/opencode-plugin";
import { processEnv, setEnv as setKnownEnv, shimPath, type EnvVarName } from "@stateforge-labs/harness-hooks";
import { buildCli, installSecretToolStub, makeSandbox, type Sandbox } from "./agent-kit.ts";
import { startFakeAuthentik, type FakeAuthentik } from "./fake-authentik.ts";
import { hookEnvNames, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// The shim and the OpenCode plugin with the real login agent (the built harness-hooks.mjs) and the fake Authentik. The agent is
// started by the client on demand, logs in from the stored refresh token, and the real hook server answers behind a recorder.

const NOTICE = "harness-hooks: not logged in; run 'harness-hooks login'";
const REFRESH_GRANT = "refresh_token";
const KILL_DEADLINE_MS = 25_000;

const root = mkdtempSync(join(tmpdir(), "hh-rac-"));
let server: RunningServer;
let front: ReturnType<typeof Bun.serve>;
const seen: Array<{ authorization: string | null; path: string }> = [];
let forcedStatus = 0;
const boxes: Sandbox[] = [];
const fakes: FakeAuthentik[] = [];

beforeAll(async () => {
  server = await startServer();
  front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push({ authorization: req.headers.get("authorization"), path: url.pathname });
      if (forcedStatus) return new Response("refused", { status: forcedStatus });
      return await fetch(`${server.base}${url.pathname}`, { method: req.method, headers: { "content-type": "application/json" }, body: await req.text() });
    },
  });
});
afterAll(async () => {
  await server.stop();
  await front.stop(true);
  rmSync(root, { recursive: true, force: true });
});
afterEach(async () => {
  seen.length = 0;
  forcedStatus = 0;
  for (const f of fakes.splice(0)) await f.stop();
  for (const b of boxes.splice(0)) await b.cleanup();
});

async function machine(): Promise<{ fake: FakeAuthentik; box: Sandbox; env: Record<string, string> }> {
  const fake = startFakeAuthentik();
  fakes.push(fake);
  const box = await makeSandbox(fake);
  boxes.push(box);
  const env = { ...box.env, HOOK_URL: front.url.origin, HOOK_AGENT_ENTRY: await buildCli() };
  return { fake, box, env };
}

/** Plays the bootstrap's end: a login file, then `harness-hooks login --import`. */
async function loginByImport(fake: FakeAuthentik, box: Sandbox): Promise<void> {
  const file = join(root, `login-${crypto.randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(fake.mint()), { mode: 0o600 });
  const r = await box.cli(["login", "--import", file]);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("logged in as alice");
}

async function stopAgent(box: Sandbox): Promise<void> {
  await box.ask({ op: "stop" }).catch(() => undefined);
  for (let i = 0; i < 200 && (await box.agentUp()); i++) await Bun.sleep(25);
  expect(await box.agentUp()).toBe(false);
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

async function runShim(stdin: unknown, env: Record<string, string>): Promise<Ran> {
  const base: Record<string, string | undefined> = { ...processEnv() };
  for (const k of Object.keys(base)) if (hookEnvNames.has(k) || k.startsWith("HOOK_AUTH") || k.startsWith("XDG_")) delete base[k];
  const started = performance.now();
  const proc = Bun.spawn([process.execPath, shimPath, "--harness", "claude"], { env: { ...base, ...env }, stdin: new TextEncoder().encode(JSON.stringify(stdin)), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), KILL_DEADLINE_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code: proc.signalCode ? null : code, stdout: (await new Response(proc.stdout).text()).trim(), stderr: await new Response(proc.stderr).text(), ms: performance.now() - started };
}

const sessionStart = (name: string) => variant(fixture("claude", "SessionStart"), {}, `${name}-${crypto.randomUUID()}`);
const answered = (r: Ran) => JSON.parse(r.stdout) as { systemMessage?: string; hookSpecificOutput?: { hookEventName?: string } };

describe("e2e: the shim with the real login agent and the fake Authentik", () => {
  test("after a login the server receives the access token the fake issued, and nothing prints it", async () => {
    const { fake, box, env } = await machine();
    await loginByImport(fake, box);
    const r = await runShim(sessionStart("rac-run"), env);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(seen).toHaveLength(1);
    expect(fake.issued.access).toContain(seen[0]!.authorization!.slice("Bearer ".length));
    expect(r.stdout + r.stderr).not.toContain(seen[0]!.authorization!.slice(7));
  });

  test("the agent is gone but the refresh token is stored: the shim starts the agent, which refreshes, within the deadline", async () => {
    const { fake, box, env } = await machine();
    await loginByImport(fake, box);
    await stopAgent(box);
    const refreshesBefore = fake.grants(REFRESH_GRANT).length;
    const r = await runShim(sessionStart("rac-start"), env);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(r.ms).toBeLessThan(5000);
    expect(fake.grants(REFRESH_GRANT).length).toBe(refreshesBefore + 1);
    expect(fake.issued.access).toContain(seen[0]!.authorization!.slice(7));
    expect(await box.agentUp()).toBe(true);
  });

  test("not logged in at all: the fallback answer carries exactly one notice per session, and the server is not called", async () => {
    const { box, env } = await machine();
    const session = sessionStart("rac-none");
    const first = await runShim(session, env);
    expect(answered(first)).toEqual({ systemMessage: NOTICE });
    expect(JSON.parse((await runShim(session, env)).stdout)).toEqual({});
    expect(seen).toHaveLength(0);
    expect(await box.agentUp()).toBe(true);
  });

  test("a 401 makes the shim send forget: the next call refreshes and gets a new access token", async () => {
    const { fake, box, env } = await machine();
    await loginByImport(fake, box);
    forcedStatus = 401;
    const refused = await runShim(sessionStart("rac-401"), env);
    expect(JSON.parse(refused.stdout)).toEqual({});
    forcedStatus = 0;
    const refreshesBefore = fake.grants(REFRESH_GRANT).length;
    const again = await runShim(sessionStart("rac-401-next"), env);
    expect(answered(again).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(fake.grants(REFRESH_GRANT).length).toBe(refreshesBefore + 1);
    expect(seen[1]!.authorization).not.toBe(seen[0]!.authorization);
  });

  test("the login was revoked (the refresh token no longer works): the shim answers {} with the notice and no hook is blocked", async () => {
    const { fake, box, env } = await machine();
    await loginByImport(fake, box);
    await stopAgent(box);
    fake.killRefreshTokens();
    const r = await runShim(sessionStart("rac-revoked"), env);
    expect(r.code).toBe(0);
    expect(answered(r).systemMessage).toBe(NOTICE);
    expect(seen).toHaveLength(0);
  });
});


describe("e2e: the shim with the real agent, a slow keyring and an outage", () => {
  test("the agent is gone, the keyring is slow: the first hook after the restart still gets a token, not the notice", async () => {
    const { fake, box, env } = await machine();
    const stub = await installSecretToolStub(box.root);
    const keyring = { ...env, ...stub.env, HOOK_TOKEN_STORE: "" };
    const file = join(root, `login-${crypto.randomUUID()}.json`);
    writeFileSync(file, JSON.stringify(fake.mint()), { mode: 0o600 });
    expect((await box.cli(["login", "--import", file], { env: { ...stub.env, HOOK_TOKEN_STORE: undefined } })).code).toBe(0);
    await stopAgent(box);
    const r = await runShim(sessionStart("rac-slow-keyring"), { ...keyring, FAKE_KEYRING_LOOKUP_SLEEP: "0.5" });
    expect(answered(r).systemMessage).toBeUndefined();
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(seen).toHaveLength(1);
    expect(fake.issued.access).toContain(seen[0]!.authorization!.slice(7));
  });

  test("the identity provider is down and the access token is gone: the notice says the login is unavailable, not that the person must log in", async () => {
    const { fake, box, env } = await machine();
    await loginByImport(fake, box);
    await stopAgent(box);
    await fake.stop();
    const r = await runShim(sessionStart("rac-outage"), env);
    expect(r.code).toBe(0);
    expect(answered(r).systemMessage).toBe("harness-hooks: login unavailable (refresh_failed)");
    expect(seen).toHaveLength(0);
  });
});

type Hook = (input: unknown) => Promise<void>;

describe("e2e: the OpenCode plugin with the real login agent", () => {
  const restores: Array<() => void> = [];
  afterEach(() => {
    while (restores.length) restores.pop()!();
  });

  const ctxFor = () => {
    const hooks = new Map<string, Hook>();
    const area = (name: string) => ({ hook: (hookName: string, fn: Hook) => void hooks.set(`${name}.${hookName}`, fn) });
    return {
      hooks,
      ctx: { tool: area("tool"), permission: area("permission"), session: area("session"), event: { subscribe: async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); } }) } },
    };
  };
  const call = (hooks: Map<string, Hook>, sessionID: string) => hooks.get("tool.execute.before")!({ tool: "shell", sessionID, agent: "build", messageID: "m", id: "c", input: { command: "echo hi" } });

  test("the agent is started on demand from the stored refresh token and the server receives its access token", async () => {
    const { fake, box, env } = await machine();
    await loginByImport(fake, box);
    await stopAgent(box);
    restores.push(setKnownEnv(env as Partial<Record<EnvVarName, string | undefined>>));
    const { ctx, hooks } = ctxFor();
    await plugin.setup(ctx as never);
    await call(hooks, `rac-oc-${crypto.randomUUID()}`);
    expect(seen).toHaveLength(1);
    expect(fake.issued.access).toContain(seen[0]!.authorization!.slice(7));
  });

  test("not logged in: the call is not sent and the notice is shown once per session", async () => {
    const { env } = await machine();
    restores.push(setKnownEnv(env as Partial<Record<EnvVarName, string | undefined>>));
    const toasts: string[] = [];
    const { ctx, hooks } = ctxFor();
    await plugin.setup({ ...ctx, client: { tui: { showToast: (i: { body: { message: string } }) => void toasts.push(i.body.message) } } } as never);
    const session = `rac-oc-${crypto.randomUUID()}`;
    await call(hooks, session);
    await call(hooks, session);
    expect(toasts).toEqual([NOTICE]);
    expect(seen).toHaveLength(0);
  });
});
