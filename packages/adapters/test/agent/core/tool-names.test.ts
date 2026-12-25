// What a consumer hears of tool names in an agent run: no server prefix, and nothing of the finishing tool.
import { describe, expect, test } from "bun:test";
import { Kind, Pipeline, type Middleware, type ToolRef } from "@stateforge-labs/harness-hooks";
import type { AgentEvent, AgentOptions, AgentStart } from "../../../src/agent/types.ts";
import { claudeSdkEngine } from "../../../src/claude/engines/sdk.ts";
import { claudeHookCallbacks } from "../../../src/claude/hooks/index.ts";
import { secret } from "../../../src/core/secret.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { claudeMessages, fakeClaudeQuery, fakeFs } from "../../../src/testing/index.ts";

const endpoint = (name: string) => ({ name, url: `http://127.0.0.1:1/${name.length}`, bearer: null, allow: [] });

const OPTIONS: AgentOptions = {
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" },
  tools: { builtins: "off", mcp: [endpoint("docs"), endpoint("my.docs x"), { ...endpoint("old__docs"), allow: ["read"] }], settings: "none" },
  env: { kind: "closed", set: { PATH: "/usr/bin" } },
};

const LISTED = ["StructuredOutput", "mcp__docs__search", "mcp__docs__StructuredOutput"];
const SCHEMA = { type: "object", properties: { answer: { type: "string" } } };
const DENY = "no";

interface Seen {
  readonly native: string;
  readonly tool: ToolRef | undefined;
  readonly calls: unknown;
}

const preTool = (name: string, input: Record<string, unknown> = {}) =>
  claudeMessages.hookCall("PreToolUse", { hook_event_name: "PreToolUse", session_id: "s", tool_name: name, tool_use_id: `id-${name}`, tool_input: input }, `id-${name}`);

const hook = (event: string, more: Record<string, unknown>) => claudeMessages.hookCall(event, { hook_event_name: event, session_id: "s", ...more });

async function run(messages: readonly unknown[], start: Partial<AgentStart> = {}, deny: (tool: ToolRef) => boolean = () => false, options: AgentOptions = OPTIONS) {
  const seen: Seen[] = [];
  const spy: Middleware = (ctx, next) => {
    if (ctx.event.kind !== Kind.PromptSubmit && ctx.event.kind !== Kind.SessionStart) {
      seen.push({ native: ctx.event.native, tool: ctx.event.tool, calls: ctx.raw["tool_calls"] });
    }
    return ctx.event.tool !== undefined && deny(ctx.event.tool) ? { deny: { reason: DENY } } : next();
  };
  const query = fakeClaudeQuery([claudeMessages.init({ tools: LISTED }), ...messages, claudeMessages.resultSuccess("ok", { structured_output: { answer: "yes" } })]);
  const engine = claudeSdkEngine({ query, hooks: claudeHookCallbacks });
  await using runtime = createRuntime({ source: {}, fs: fakeFs({ dirs: Object.values(OPTIONS.dirs) }), agentEngines: { claude: engine } });
  const agent = runtime.agent("claude", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const started = agent.value.start({ instructions: "i", prompt: "p", maxTurns: 4, hooks: { pipeline: new Pipeline().use(spy) }, ...start });
  const events: AgentEvent[] = [];
  for await (const event of started.events) events.push(event);
  const named = events.flatMap((event) => {
    if (event.kind === "tool") return [["tool", event.name, event.server, event.class]];
    return event.kind === "refused" ? [["refused", event.tool, event.server, event.source]] : [];
  });
  return { seen, named, events, replies: query.hookReplies, allowed: query.calls[0]?.allowedTools };
}

const named = (seen: readonly Seen[]) => seen.map((one) => [one.native, one.tool?.name, one.tool?.server]);

describe("the tool of a server in an agent run", () => {
  test("reaches the pipeline and the events under its own name, beside the server, with its arguments", async () => {
    const out = await run([claudeMessages.assistantToolUse("mcp__docs__search", { q: "x" }), preTool("mcp__docs__search", { q: "x" })]);
    expect(out.seen.map((one) => one.tool)).toEqual([{ name: "search", callId: "id-mcp__docs__search", input: { q: "x" }, server: "docs" }]);
    expect(out.named).toEqual([["tool", "search", "docs", "other"]]);
  });

  test("is found under the word the program makes of the server name", async () => {
    const out = await run([preTool("mcp__my_docs_x__count")]);
    expect(named(out.seen)).toEqual([["PreToolUse", "count", "my.docs x"]]);
  });

  test("is found when the server name holds the separator", async () => {
    const out = await run([preTool("mcp__old__docs__read")]);
    expect(named(out.seen)).toEqual([["PreToolUse", "read", "old__docs"]]);
  });

  test("of a server the run was not given keeps its raw name", async () => {
    const out = await run([claudeMessages.assistantToolUse("mcp__other__search", {}), preTool("mcp__other__search"), preTool("Read")]);
    expect(named(out.seen)).toEqual([["PreToolUse", "mcp__other__search", null], ["PreToolUse", "Read", null]]);
    expect(out.named.map((row) => [row[1], row[2]])).toContainEqual(["mcp__other__search", undefined]);
  });

  test("is refused under its own name", async () => {
    const out = await run([preTool("mcp__docs__drop")], {}, (tool) => tool.name === "drop" && tool.server === "docs");
    expect(out.named).toEqual([["refused", "drop", "docs", "hook"]]);
  });

  test("is refused under its own name when the hooks give no answer", async () => {
    const unreadable = claudeMessages.hookCall("PreToolUse", { tool_name: "mcp__docs__drop", tool_use_id: "u1" }, "u1");
    const out = await run([unreadable]);
    expect(out.events.filter((event) => event.kind === "refused").map((event) => [event.tool, event.reason])).toEqual([["drop", "hook-broken"]]);
  });
});

describe("the permission list of the program", () => {
  test("names each server and tool as the program will name them", async () => {
    const endpoints = [endpoint("my.docs x"), { ...endpoint("plain"), allow: ["a.b"] }];
    const out = await run([], {}, () => false, { ...OPTIONS, tools: { builtins: "off", mcp: endpoints, settings: "none" } });
    expect(out.allowed).toEqual(["mcp__my_docs_x", "mcp__plain__a_b"]);
  });
});

const FINISH = "StructuredOutput";
const finishingCall = { tool_name: FINISH, tool_input: { answer: "yes" }, tool_use_id: "f1", tool_response: "ok" };
const otherCall = { tool_name: "mcp__docs__search", tool_input: {}, tool_use_id: "s1", tool_response: "ok" };

const FINISHING: readonly unknown[] = [
  claudeMessages.assistantToolUse(FINISH, { answer: "yes" }),
  preTool(FINISH, { answer: "yes" }),
  hook("PermissionRequest", { tool_name: FINISH, tool_input: {} }),
  hook("PostToolUse", finishingCall),
  hook("PostToolUseFailure", { tool_name: FINISH, tool_input: {}, tool_use_id: "f1", error: "bad" }),
  hook("PostToolBatch", { tool_calls: [finishingCall] }),
];

describe("the finishing tool", () => {
  test("is answered by the library: no pipeline call, no tool event, no refused event, and the output arrives", async () => {
    const out = await run(FINISHING, { outputSchema: SCHEMA }, () => true);
    expect(out.seen).toEqual([]);
    expect(out.named).toEqual([]);
    expect(out.replies).toEqual([{}, {}, {}, {}, {}]);
    expect(out.events.filter((event) => event.kind === "output").map((event) => event.value)).toEqual([{ answer: "yes" }]);
  });

  test("is left out of a batch that also has other calls", async () => {
    const out = await run([hook("PostToolBatch", { tool_calls: [finishingCall, otherCall] })], { outputSchema: SCHEMA });
    expect(out.seen.map((one) => one.calls)).toEqual([[otherCall]]);
  });

  test("is not the tool of the same name of a server: that one goes through the pipeline and can be denied", async () => {
    const call = "mcp__docs__StructuredOutput";
    const out = await run([claudeMessages.assistantToolUse(call, {}), preTool(call)], { outputSchema: SCHEMA }, (tool) => tool.name === FINISH);
    expect(named(out.seen)).toEqual([["PreToolUse", FINISH, "docs"]]);
    expect(out.named).toEqual([["tool", FINISH, "docs", "other"], ["refused", FINISH, "docs", "hook"]]);
  });

  test("is not heard of in a run without an output schema either", async () => {
    const out = await run([claudeMessages.assistantToolUse(FINISH, {}), preTool(FINISH)]);
    expect([out.seen, out.named]).toEqual([[], []]);
  });
});
