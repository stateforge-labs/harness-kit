// The real SDK with a real Claude Code program. The model is a local stand-in and the tool server is local: no key, no login and no
// model call. The program is AGENT_TEST_CLAUDE_BINARY, or the one the SDK brings as an optional package; with neither, the tests skip.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Kind, Pipeline, type Middleware } from "@stateforge-labs/harness-hooks";
import type { AgentEvent, AgentOptions } from "../../../src/agent/types.ts";
import { secret } from "../../../src/core/secret.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { messagesTextStream, messagesToolUseStream, scriptedMessagesApi } from "../../../src/testing/index.ts";
import { COUNT_TOOL, countingMcpServer } from "./counting-mcp-server.ts";

const PROGRAM_VARIABLE = "AGENT_TEST_CLAUDE_BINARY";
const TOKEN = "test-bearer-7c1e9a40";
const SERVER_NAME = "counter";
const TOOL = `mcp__${SERVER_NAME}__${COUNT_TOOL}`;
const DENY_REASON = "counting is not allowed here";
const NO_PROXY_TARGET = "http://127.0.0.1:9";

function bundledProgram(): string | null {
  const sdk = dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
  const names = [`claude-agent-sdk-${process.platform}-${process.arch}`, `claude-agent-sdk-${process.platform}-${process.arch}-musl`];
  return names.map((name) => join(sdk, "..", name, "claude")).find((path) => existsSync(path)) ?? null;
}

const PROGRAM = process.env[PROGRAM_VARIABLE] ?? bundledProgram();

/** The model calls the tool once: as soon as the call is asked about, every later answer of the stand-in is the final text. */
function sayingDoneAfterTheCall(script: unknown[]): Middleware {
  return (ctx, next) => {
    if (ctx.event.kind === Kind.PreTool) script.splice(0, script.length, ...messagesTextStream("done"));
    return next();
  };
}

const LayerError = "a layer failed";

const throwingOn =
  (kind: string): Middleware =>
  (ctx, next) => {
    if (ctx.event.kind === kind) throw new Error(LayerError);
    return next();
  };

/** Makes the payload unreadable to every encoder, so the callback has nothing to answer and throws. */
const poisoningPayload: Middleware = (ctx, next) => {
  if (ctx.event.kind !== Kind.PreTool) return next();
  Object.defineProperty(ctx.raw, "hook_event_name", {
    get() {
      throw new Error(LayerError);
    },
  });
  return {};
};

const denyingTools: Middleware = (ctx, next) => (ctx.event.kind === Kind.PreTool ? { deny: { reason: DENY_REASON } } : next());

async function run(layer: Middleware) {
  const root = await mkdtemp(join(tmpdir(), "hook-refusal-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const script: unknown[] = [...messagesToolUseStream(TOOL, {})];
  const api = await scriptedMessagesApi(script);
  const server = await countingMcpServer();
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret("sk-ant-not-a-real-key"), baseUrl: api.baseUrl },
    dirs,
    tools: { builtins: "off", mcp: [{ name: SERVER_NAME, url: server.url, bearer: secret(TOKEN), allow: [] }], settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin", HTTP_PROXY: NO_PROXY_TARGET, HTTPS_PROXY: NO_PROXY_TARGET, NO_PROXY: "127.0.0.1" }, quiet: true },
    binary: { path: PROGRAM, runtime: null },
  };
  await using runtime = createRuntime();
  const agent = runtime.agent("claude", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const pipeline = new Pipeline().use(sayingDoneAfterTheCall(script), layer);
  const started = agent.value.start({ instructions: "You count.", prompt: "Count once.", maxTurns: 4, hooks: { pipeline } });
  const events: AgentEvent[] = [];
  for await (const event of started.events) events.push(event);
  const result = await started.settled;
  await server.close();
  await api.close();
  await rm(root, { recursive: true, force: true });
  return { server, result, refusals: events.filter((event) => event.kind === "refused").map((event) => [event.tool, event.source, event.reason]) };
}

const passing: Middleware = (_ctx, next) => next();

describe("our hooks in a real Claude Code program, which the SDK brings or AGENT_TEST_CLAUDE_BINARY names", () => {
  test.skipIf(PROGRAM === null)("a healthy hook lets the call through, with the bearer expanded and not on the command line", async () => {
    const out = await run(passing);
    expect(out.server.calls()).toBe(1);
    expect(out.refusals).toEqual([]);
    expect(out.result).toMatchObject({ ok: true });
    expect(new Set(out.server.authorizations)).toEqual(new Set([`Bearer ${TOKEN}`]));
    const lines = [...out.server.commandLines];
    expect(lines.filter((line) => line.startsWith(PROGRAM!))).not.toEqual([]);
    expect(lines.filter((line) => line.includes(TOKEN))).toEqual([]);
  });

  test.skipIf(PROGRAM === null)("a layer that throws: the server sees no call", async () => {
    const out = await run(throwingOn(Kind.PreTool));
    expect(out.server.methods).toContain("tools/list");
    expect(out.server.calls()).toBe(0);
    expect(out.refusals).toEqual([[TOOL, "hook", "hook-broken"]]);
  });

  test.skipIf(PROGRAM === null)("a callback that throws because nothing can be encoded: the server sees no call", async () => {
    const out = await run(poisoningPayload);
    expect(out.server.methods).toContain("tools/list");
    expect(out.server.calls()).toBe(0);
    expect(out.refusals).toEqual([[TOOL, "hook", "hook-broken"]]);
  });

  test.skipIf(PROGRAM === null)("a hook that denies: the server sees no call", async () => {
    const out = await run(denyingTools);
    expect(out.server.methods).toContain("tools/list");
    expect(out.server.calls()).toBe(0);
    expect(out.refusals).toEqual([[TOOL, "hook", DENY_REASON]]);
  });

  test.skipIf(PROGRAM === null)("a Stop check that throws: the run that looked fine ends as hook-broken", async () => {
    const out = await run(throwingOn(Kind.Stop));
    expect(out.server.calls()).toBe(1);
    expect(out.result).toMatchObject({ ok: false, failure: { kind: "hook-broken", point: "stop" } });
  });
});
