// The real SDK with a real Claude Code program. The model is a local stand-in and the tool server is local: no key, no login and no
// model call. The program is AGENT_TEST_CLAUDE_BINARY, or the one the SDK brings as an optional package; with neither, the tests skip.
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kind, Pipeline, type Middleware } from "@stateforge-labs/harness-hooks";
import type { AgentEvent, AgentOptions } from "../../../src/agent/types.ts";
import { secret } from "../../../src/core/secret.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { messagesTextStream, messagesToolUseStream, scriptedMessagesApi } from "../../../src/testing/index.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";
import { COUNT_TOOL, countingMcpServer } from "./counting-mcp-server.ts";
import { PROGRAM } from "./program.ts";

const TOKEN = `test-bearer-${randomUUID()}`;
const SERVER_NAME = "counter";
const TOOL = `mcp__${SERVER_NAME}__${COUNT_TOOL}`;
const DENY_REASON = "counting is not allowed here";
const NO_PROXY_TARGET = "http://127.0.0.1:9";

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

const DOTTED_SERVER = "count.er x";
const DOTTED_WORD = "count_er_x";
const FINISHING_TOOL = "StructuredOutput";
const ANSWER = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };

/** One run whose model calls a server tool named like the finishing tool, then finishes with the finishing tool itself. */
async function runNamesakes() {
  const root = await mkdtemp(join(tmpdir(), "hook-names-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const api = await recordingMessagesApi([
    messagesToolUseStream(`mcp__${DOTTED_WORD}__${FINISHING_TOOL}`, {}),
    messagesToolUseStream(FINISHING_TOOL, { answer: "yes" }),
    messagesTextStream("done"),
  ]);
  const server = await countingMcpServer(FINISHING_TOOL);
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret("sk-ant-not-a-real-key"), baseUrl: api.baseUrl },
    dirs,
    tools: { builtins: "off", mcp: [{ name: DOTTED_SERVER, url: server.url, bearer: null, allow: [] }], settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin", HTTP_PROXY: NO_PROXY_TARGET, HTTPS_PROXY: NO_PROXY_TARGET, NO_PROXY: "127.0.0.1" }, quiet: true },
    binary: { path: PROGRAM, runtime: null },
  };
  const seen: unknown[] = [];
  const listening: Middleware = (ctx, next) => {
    if (ctx.event.tool !== undefined) seen.push([ctx.event.native, ctx.event.tool.name, ctx.event.tool.server]);
    return next();
  };
  await using runtime = createRuntime();
  const agent = runtime.agent("claude", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const started = agent.value.start({ instructions: "You count.", prompt: "Count once.", maxTurns: 6, outputSchema: ANSWER, hooks: { pipeline: new Pipeline().use(listening) } });
  const events: AgentEvent[] = [];
  for await (const event of started.events) events.push(event);
  const result = await started.settled;
  await server.close();
  await api.close();
  await rm(root, { recursive: true, force: true });
  const tools = events.flatMap((event) => (event.kind === "tool" || event.kind === "refused" ? [[event.kind, event.kind === "tool" ? event.name : event.tool, event.server]] : []));
  return { calls: server.calls(), seen, tools, result };
}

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
    expect(out.refusals).toEqual([[COUNT_TOOL, "hook", "hook-broken"]]);
  });

  test.skipIf(PROGRAM === null)("a callback that throws because nothing can be encoded: the server sees no call", async () => {
    const out = await run(poisoningPayload);
    expect(out.server.methods).toContain("tools/list");
    expect(out.server.calls()).toBe(0);
    expect(out.refusals).toEqual([[COUNT_TOOL, "hook", "hook-broken"]]);
  });

  test.skipIf(PROGRAM === null)("a hook that denies: the server sees no call", async () => {
    const out = await run(denyingTools);
    expect(out.server.methods).toContain("tools/list");
    expect(out.server.calls()).toBe(0);
    expect(out.refusals).toEqual([[COUNT_TOOL, "hook", DENY_REASON]]);
  });

  test.skipIf(PROGRAM === null)("a server tool named like the finishing tool is heard under its own name; the finishing tool is not heard", async () => {
    const out = await runNamesakes();
    expect(out.result).toMatchObject({ ok: true, value: { output: { answer: "yes" } } });
    expect(out.calls).toBe(1);
    expect(out.seen).toEqual([
      ["PreToolUse", FINISHING_TOOL, DOTTED_SERVER],
      ["PostToolUse", FINISHING_TOOL, DOTTED_SERVER],
    ]);
    expect(out.tools).toEqual([["tool", FINISHING_TOOL, DOTTED_SERVER]]);
  });

  test.skipIf(PROGRAM === null)("a Stop check that throws: the run that looked fine ends as hook-broken", async () => {
    const out = await run(throwingOn(Kind.Stop));
    expect(out.server.calls()).toBe(1);
    expect(out.result).toMatchObject({ ok: false, failure: { kind: "hook-broken", point: "stop" } });
  });
});
