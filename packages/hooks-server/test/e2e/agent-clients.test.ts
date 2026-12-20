import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "@stateforge-labs/harness-hooks/opencode-plugin";
import { EnvVar, processEnv, setEnv as setKnownEnv, shimPath, type EnvVarName } from "@stateforge-labs/harness-hooks";
import { startFakeAgent, type FakeAgent } from "./fake-agent.ts";
import { hookEnvNames, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// The shim and the OpenCode plugin get their token from the login agent. The agent is a stand-in that speaks the socket
// protocol (fake-agent.ts); the server is the real one, behind a recorder that sees what the client sent.

const NOTICE = "harness-hooks: not logged in; run 'harness-hooks login'";
const UNAVAILABLE = "harness-hooks: login unavailable (agent_unreachable)";
const ISSUER = "https://auth.example.test/application/o/mcp-gateway/";
const FAKE_AGENT_ENTRY = join(import.meta.dir, "fake-agent.ts");
const KILL_DEADLINE_MS = 25_000;
const jwt = (tag: string) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, tag })).toString("base64url")}.s`;
const TOKEN = jwt("agent");
// One token for every use: `jwt()` embeds the clock, so two calls a second apart differ.
const HELPER_TOKEN = jwt("helper");

const root = mkdtempSync(join(tmpdir(), "hh-ac-"));
let server: RunningServer;
let front: ReturnType<typeof Bun.serve>;
const seen: Array<{ authorization: string | null; path: string }> = [];
let forcedStatus = 0;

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

const agents: FakeAgent[] = [];
afterEach(async () => {
  seen.length = 0;
  forcedStatus = 0;
  for (const a of agents.splice(0)) await a.stop();
});

interface Home {
  runtime: string;
  data: string;
  log: string;
  env: Record<string, string>;
}

/** A private machine: its own runtime dir (short path, for the socket), data dir and agent log. */
function machine(extra: Record<string, string> = {}): Home {
  const runtime = mkdtempSync(join(tmpdir(), "hh-rt-"));
  chmodSync(runtime, 0o700);
  const data = mkdtempSync(join(root, "data-"));
  const log = join(root, `agent-${crypto.randomUUID()}.log`);
  const env = {
    HOOK_URL: front.url.origin,
    HOOK_AUTH_ISSUER: ISSUER,
    HOOK_CLIENT_ENV: join(data, "none.env"),
    XDG_RUNTIME_DIR: runtime,
    XDG_DATA_HOME: data,
    HOOK_TEST_SEAMS: "1",
    HOOK_AGENT_ENTRY: FAKE_AGENT_ENTRY,
    FAKE_AGENT_JWT: TOKEN,
    FAKE_AGENT_LOG: log,
    ...extra,
  };
  return { runtime, data, log, env };
}

/** Stops an agent the shim started (the fake one exits on `stop`), so no process is left behind. */
async function stopAgent(h: Home): Promise<void> {
  await new Promise<void>((done) => {
    const timer = setTimeout(done, 2000);
    const c = createConnection(join(dirOf(h), "agent.sock"), () => c.write('{"op":"stop"}\n'));
    c.on("close", () => (clearTimeout(timer), done()));
    c.on("error", () => (clearTimeout(timer), done()));
  });
}

const dirOf = (h: Home) => join(h.runtime, "harness-hooks");
const ops = (h: Home): string[] => (existsSync(h.log) ? readFileSync(h.log, "utf8").split("\n").filter(Boolean) : []);

async function runningAgent(h: Home, token: string | null): Promise<FakeAgent> {
  const agent = await startFakeAgent({ dir: dirOf(h), jwt: token, log: h.log });
  agents.push(agent);
  return agent;
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

async function runShim(harness: string, stdin: unknown, env: Record<string, string>): Promise<Ran> {
  const base: Record<string, string | undefined> = { ...processEnv() };
  for (const k of Object.keys(base)) if (hookEnvNames.has(k) || k.startsWith("HOOK_AUTH") || k.startsWith("FAKE_AGENT")) delete base[k];
  const started = performance.now();
  const proc = Bun.spawn([process.execPath, shimPath, "--harness", harness], { env: { ...base, ...env }, stdin: new TextEncoder().encode(JSON.stringify(stdin)), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), KILL_DEADLINE_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code: proc.signalCode ? null : code, stdout: (await new Response(proc.stdout).text()).trim(), stderr: await new Response(proc.stderr).text(), ms: performance.now() - started };
}

const claudeStart = (session: string) => variant(fixture("claude", "SessionStart"), {}, session);
const claudePre = (session: string) => variant(fixture("claude", "PreToolUse"), {}, session);
const codexStart = (session: string) => variant(fixture("codex", "SessionStart"), {}, session);
const sid = (name: string) => `${name}-${crypto.randomUUID()}`;
const answered = (r: Ran) => JSON.parse(r.stdout) as { systemMessage?: string; hookSpecificOutput?: { hookEventName?: string } };

describe("e2e: the shim takes its token from the login agent", () => {
  test("a running agent: the server receives the bearer, the answer is the server's, the token is never printed", async () => {
    const h = machine();
    const agent = await runningAgent(h, TOKEN);
    const r = await runShim("claude", claudeStart(sid("ac-run")), h.env);
    expect(r.code).toBe(0);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(answered(r).systemMessage).toBeUndefined();
    expect(seen).toEqual([{ authorization: `Bearer ${TOKEN}`, path: "/hook/claude" }]);
    expect(agent.ops).toEqual(["token"]);
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
  });

  test("no agent: the shim starts it detached and the call succeeds within the deadline, once for two calls", async () => {
    const h = machine({ FAKE_AGENT_START_MS: "400" });
    const first = await runShim("claude", claudeStart(sid("ac-start")), h.env);
    expect(first.code).toBe(0);
    expect(answered(first).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(seen[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(first.ms).toBeLessThan(5000);
    expect(existsSync(join(dirOf(h), "start.lock"))).toBe(false);
    const second = await runShim("claude", claudeStart(sid("ac-start2")), h.env);
    expect(answered(second).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(ops(h).filter((o) => o === "started")).toHaveLength(1);
    expect(ops(h).filter((o) => o === "token")).toHaveLength(2);
    // the agent outlives the shim: stop it so no process is left behind
    await stopAgent(h);
  });

  test("two shims at once start one agent (the start lock)", async () => {
    const h = machine({ FAKE_AGENT_START_MS: "300" });
    const [a, b] = await Promise.all([runShim("claude", claudeStart(sid("ac-lock-a")), h.env), runShim("claude", claudeStart(sid("ac-lock-b")), h.env)]);
    expect(answered(a).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(answered(b).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(ops(h).filter((o) => o === "started")).toHaveLength(1);
    await stopAgent(h);
  });

  test("not logged in: the fallback answer carries one notice per session, and nothing reaches the server", async () => {
    const h = machine();
    await runningAgent(h, null);
    const session = sid("ac-nologin");
    const first = await runShim("claude", claudeStart(session), h.env);
    expect(first.code).toBe(0);
    expect(answered(first)).toEqual({ systemMessage: NOTICE });
    const again = await runShim("claude", claudePre(session), h.env);
    expect(JSON.parse(again.stdout)).toEqual({});
    const other = await runShim("claude", claudeStart(sid("ac-nologin-other")), h.env);
    expect(answered(other)).toEqual({ systemMessage: NOTICE });
    expect(seen).toHaveLength(0);
  });

  test("no agent can be started (no install): the fallback answer and one notice come at once, not after the deadline", async () => {
    const h = machine({ HOOK_AGENT_ENTRY: join(root, "does-not-exist.ts"), HOOK_SHIM_TIMEOUT_MS: "4000" });
    const session = sid("ac-noagent");
    const first = await runShim("claude", claudeStart(session), h.env);
    // The agent cannot be reached: "log in" would not help, so the notice says the login is unavailable.
    expect(answered(first)).toEqual({ systemMessage: UNAVAILABLE });
    expect(first.ms).toBeLessThan(3000);
    expect(JSON.parse((await runShim("claude", claudePre(session), h.env)).stdout)).toEqual({});
    expect(seen).toHaveLength(0);
  });

  test("a failing agent start gives the fallback within the deadline", async () => {
    const broken = join(root, `broken-${crypto.randomUUID()}.ts`);
    writeFileSync(broken, "process.exit(3);\n");
    const h = machine({ HOOK_AGENT_ENTRY: broken, HOOK_SHIM_TIMEOUT_MS: "4000" });
    const r = await runShim("claude", claudeStart(sid("ac-broken")), h.env);
    expect(answered(r)).toEqual({ systemMessage: UNAVAILABLE });
    expect(r.ms).toBeLessThan(3500);
  });

  test("Codex: the notice is one stderr line on SessionStart, and the answer stays {}", async () => {
    const h = machine();
    await runningAgent(h, null);
    const session = sid("ac-codex");
    const first = await runShim("codex", codexStart(session), h.env);
    expect(JSON.parse(first.stdout)).toEqual({});
    expect(first.stderr.trim()).toBe(NOTICE);
    const again = await runShim("codex", codexStart(session), h.env);
    expect(again.stderr).toBe("");
    const pre = await runShim("codex", variant(fixture("codex", "PreToolUse"), {}, sid("ac-codex-pre")), h.env);
    expect(JSON.parse(pre.stdout)).toEqual({});
    expect(pre.stderr).toBe("");
  });

  test("a 401 sends forget to the agent and the shim answers {} without a second try", async () => {
    const h = machine();
    const agent = await runningAgent(h, TOKEN);
    forcedStatus = 401;
    const r = await runShim("claude", claudeStart(sid("ac-401")), h.env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({});
    expect(seen).toHaveLength(1);
    expect(agent.ops).toEqual(["token", "forget"]);
    forcedStatus = 403;
    await runShim("claude", claudeStart(sid("ac-403")), h.env);
    expect(agent.ops.filter((o) => o === "forget")).toHaveLength(2);
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
  });

  test("HOOK_HEADERS_HELPER from the process environment wins: the agent is never asked", async () => {
    const h = machine({ HOOK_HEADERS_HELPER: `printf '%s' '{"authorization":"Bearer ${HELPER_TOKEN}"}'` });
    const agent = await runningAgent(h, TOKEN);
    const r = await runShim("claude", claudeStart(sid("ac-helper")), h.env);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(seen[0]?.authorization).toBe(`Bearer ${HELPER_TOKEN}`);
    expect(agent.ops).toEqual([]);
  });

  test("HOOK_HEADERS_HELPER in client.env is ignored: the agent is used", async () => {
    const h = machine();
    const file = join(h.data, "client.env");
    writeFileSync(file, `HOOK_URL=${front.url.origin}\nHOOK_AUTH_ISSUER=${ISSUER}\nHOOK_HEADERS_HELPER=printf '%s' '{"authorization":"Bearer from-file-helper"}'\n`, { mode: 0o600 });
    chmodSync(h.data, 0o700);
    const agent = await runningAgent(h, TOKEN);
    const env = { ...h.env, HOOK_CLIENT_ENV: file };
    delete (env as Record<string, string | undefined>).HOOK_URL;
    delete (env as Record<string, string | undefined>).HOOK_AUTH_ISSUER;
    const r = await runShim("claude", claudeStart(sid("ac-file-helper")), env);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(seen[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(agent.ops).toEqual(["token"]);
  });

  test("a socket directory that others can enter is not used: {} and no request", async () => {
    const h = machine();
    mkdirSync(dirOf(h), { mode: 0o755 });
    chmodSync(dirOf(h), 0o755);
    const r = await runShim("claude", claudeStart(sid("ac-unsafe")), h.env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({});
    expect(seen).toHaveLength(0);
  });

  test("without HOOK_AUTH_ISSUER the agent is not used (a loopback developer server needs no login)", async () => {
    const h = machine();
    const env = { ...h.env };
    delete (env as Record<string, string | undefined>).HOOK_AUTH_ISSUER;
    const agent = await runningAgent(h, TOKEN);
    const r = await runShim("claude", claudeStart(sid("ac-noissuer")), env);
    expect(answered(r).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(seen[0]?.authorization).toBeNull();
    expect(agent.ops).toEqual([]);
  });
});


describe("e2e: what the shim sends the agent token to, and what it shows", () => {
  test("a HOOK_URL that is neither https nor loopback gets no token: the agent is not asked, nothing is sent, the notice says why", async () => {
    const h = machine({ HOOK_URL: "http://gateway.example.test/hooks" });
    const agent = await runningAgent(h, TOKEN);
    const r = await runShim("claude", claudeStart(sid("ac-insecure")), h.env);
    expect(r.code).toBe(0);
    expect(answered(r)).toEqual({ systemMessage: "harness-hooks: login unavailable (insecure_url)" });
    expect(agent.ops).toEqual([]);
    expect(seen).toHaveLength(0);
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
  });

  test("an https HOOK_URL is accepted as a place for the token (the check is the scheme, not the host)", async () => {
    // Nothing listens there: the call fails after the agent was asked, which shows the token was meant to be sent.
    const h = machine({ HOOK_URL: "https://127.0.0.1:9/hooks", HOOK_SHIM_TIMEOUT_MS: "3000" });
    const agent = await runningAgent(h, TOKEN);
    const r = await runShim("claude", claudeStart(sid("ac-https")), h.env);
    expect(JSON.parse(r.stdout)).toEqual({});
    expect(agent.ops).toEqual(["token"]);
  });

  test("HOOK_AGENT_ENTRY is ignored unless HOOK_TEST_SEAMS=1: no program is started from it", async () => {
    const h = machine({ HOOK_TEST_SEAMS: "" });
    const r = await runShim("claude", claudeStart(sid("ac-seams-off")), h.env);
    expect(answered(r)).toEqual({ systemMessage: UNAVAILABLE });
    expect(ops(h)).toEqual([]);
    expect(existsSync(join(dirOf(h), "agent.sock"))).toBe(false);
  });

  test("a stale start lock is taken over and the agent starts once", async () => {
    const h = machine({ FAKE_AGENT_START_MS: "200" });
    mkdirSync(dirOf(h), { mode: 0o700 });
    chmodSync(dirOf(h), 0o700);
    const lock = join(dirOf(h), "start.lock");
    mkdirSync(lock, { mode: 0o700 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const [a, b] = await Promise.all([runShim("claude", claudeStart(sid("ac-stale-a")), h.env), runShim("claude", claudeStart(sid("ac-stale-b")), h.env)]);
    expect(answered(a).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(answered(b).hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(ops(h).filter((o) => o === "started")).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
    await stopAgent(h);
  });

  test("Codex: a first hook that is not SessionStart does not spend the notice; the next SessionStart shows it once", async () => {
    const h = machine();
    await runningAgent(h, null);
    const session = sid("ac-codex-order");
    const pre = await runShim("codex", variant(fixture("codex", "PreToolUse"), {}, session), h.env);
    expect(pre.stderr).toBe("");
    const start = await runShim("codex", codexStart(session), h.env);
    expect(start.stderr.trim()).toBe(NOTICE);
    const again = await runShim("codex", codexStart(session), h.env);
    expect(again.stderr).toBe("");
  });
});

type Hook = (input: unknown) => Promise<void>;
const setEnv = (values: Record<string, string | undefined>): (() => void) => setKnownEnv(values as Partial<Record<EnvVarName, string | undefined>>);

function fakeCtx(client?: Record<string, unknown>) {
  const hooks = new Map<string, Hook>();
  const area = (name: string) => ({ hook: (hookName: string, fn: Hook) => void hooks.set(`${name}.${hookName}`, fn) });
  const ctx = {
    tool: area("tool"),
    permission: area("permission"),
    session: area("session"),
    event: { subscribe: async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); } }) },
    ...(client ? { client } : {}),
  };
  return { ctx, hooks };
}

const toolCall = (hooks: Map<string, Hook>, sessionID: string) =>
  hooks.get("tool.execute.before")!({ tool: "shell", sessionID, agent: "build", messageID: "m", id: "c", input: { command: "echo hi" } });

describe("e2e: the OpenCode plugin takes its token from the login agent", () => {
  const restores: Array<() => void> = [];
  afterEach(() => {
    while (restores.length) restores.pop()!();
  });
  const use = (h: Home) =>
    restores.push(
      setEnv({
        [EnvVar.HookUrl]: h.env.HOOK_URL,
        [EnvVar.AuthIssuer]: ISSUER,
        [EnvVar.ClientEnvFile]: h.env.HOOK_CLIENT_ENV,
        [EnvVar.XdgRuntimeDir]: h.runtime,
        [EnvVar.XdgDataHome]: h.data,
        [EnvVar.TestSeams]: "1",
        [EnvVar.AgentEntry]: FAKE_AGENT_ENTRY,
        [EnvVar.HookToken]: undefined,
        [EnvVar.HeadersHelper]: undefined,
        [EnvVar.RefreshIntervalS]: undefined,
        [EnvVar.PluginTimeoutMs]: undefined,
        FAKE_AGENT_JWT: TOKEN,
        FAKE_AGENT_LOG: h.log,
        FAKE_AGENT_START_MS: undefined,
      } as Record<string, string | undefined>),
    );

  test("a running agent: the server receives the bearer", async () => {
    const h = machine();
    use(h);
    const agent = await runningAgent(h, TOKEN);
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    await toolCall(hooks, sid("ac-oc-run"));
    expect(seen).toEqual([{ authorization: `Bearer ${TOKEN}`, path: "/hook/opencode" }]);
    expect(agent.ops).toEqual(["token"]);
  });

  test("no agent: it is started and the call reaches the server", async () => {
    const h = machine();
    use(h);
    restores.push(setEnv({ FAKE_AGENT_START_MS: "300" } as Record<string, string | undefined>));
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    await toolCall(hooks, sid("ac-oc-start"));
    expect(seen[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(ops(h)).toContain("started");
    await stopAgent(h);
  });

  test("not logged in: the call is not sent, and the notice is shown once per session (a toast)", async () => {
    const h = machine();
    use(h);
    await runningAgent(h, null);
    const toasts: string[] = [];
    const { ctx, hooks } = fakeCtx({ tui: { showToast: (i: { body: { message: string } }) => void toasts.push(i.body.message) } });
    await plugin.setup(ctx as never);
    const session = sid("ac-oc-nologin");
    await toolCall(hooks, session);
    await toolCall(hooks, session);
    expect(toasts).toEqual([NOTICE]);
    await toolCall(hooks, sid("ac-oc-nologin-2"));
    expect(toasts).toEqual([NOTICE, NOTICE]);
    expect(seen).toHaveLength(0);
  });

  test("not logged in with no client: one stderr line per session", async () => {
    const h = machine();
    use(h);
    await runningAgent(h, null);
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
    try {
      const { ctx, hooks } = fakeCtx();
      await plugin.setup(ctx as never);
      const session = sid("ac-oc-stderr");
      await toolCall(hooks, session);
      await toolCall(hooks, session);
    } finally {
      process.stderr.write = write;
    }
    expect(lines.filter((l) => l.includes(NOTICE))).toHaveLength(1);
  });

  test("a HOOK_URL that is neither https nor loopback gets no token: the agent is not asked, nothing is sent, the toast says why", async () => {
    const h = machine();
    use(h);
    restores.push(setEnv({ [EnvVar.HookUrl]: "http://gateway.example.test/hooks" }));
    const agent = await runningAgent(h, TOKEN);
    const toasts: string[] = [];
    const { ctx, hooks } = fakeCtx({ tui: { showToast: (i: { body: { message: string } }) => void toasts.push(i.body.message) } });
    await plugin.setup(ctx as never);
    const session = sid("ac-oc-insecure");
    await toolCall(hooks, session);
    await toolCall(hooks, session);
    expect(toasts).toEqual(["harness-hooks: login unavailable (insecure_url)"]);
    expect(agent.ops).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  test("a 401 sends forget to the agent", async () => {
    const h = machine();
    use(h);
    const agent = await runningAgent(h, TOKEN);
    forcedStatus = 401;
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    await toolCall(hooks, sid("ac-oc-401"));
    expect(seen).toHaveLength(1);
    expect(agent.ops).toEqual(["token", "forget"]);
  });

  test("HOOK_HEADERS_HELPER from the process environment wins", async () => {
    const h = machine();
    use(h);
    restores.push(setEnv({ [EnvVar.HeadersHelper]: `printf '%s' '{"authorization":"Bearer ${HELPER_TOKEN}"}'`, [EnvVar.HeadersCacheDir]: mkdtempSync(join(root, "cache-")) }));
    chmodSync(process.env[EnvVar.HeadersCacheDir]!, 0o700);
    const agent = await runningAgent(h, TOKEN);
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    await toolCall(hooks, sid("ac-oc-helper"));
    expect(seen[0]?.authorization).toBe(`Bearer ${HELPER_TOKEN}`);
    expect(agent.ops).toEqual([]);
  });
});
