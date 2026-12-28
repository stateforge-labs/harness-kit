// A hook that denies after the tool ran undoes nothing: what the consumer hears is how the call really ended, with every engine.
import { describe, expect, test } from "bun:test";
import { Kind, Pipeline, type Middleware, type NeutralKind } from "@stateforge-labs/harness-hooks";
import type { AgentEvent, AgentOptions } from "../../../src/agent/types.ts";
import { claudeSdkEngine } from "../../../src/claude/engines/sdk.ts";
import { claudeHookCallbacks } from "../../../src/claude/hooks/index.ts";
import { secret } from "../../../src/core/secret.ts";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { FakeSdkDefaults } from "../../../src/testing/agent-constants.ts";
import { claudeMessages, fakeClaudeQuery, fakeFs, type AgentRuntime } from "../../../src/testing/index.ts";
import { modelChild } from "../../opencode/sdk/model-child.ts";
import { collected, countingTools, TOOL } from "../../opencode/sdk/run-input.ts";

const ID = FakeSdkDefaults.ToolUseId;
const REASON = "the check after the edit is red";

const OPTIONS: AgentOptions = {
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" },
  tools: { builtins: "off", mcp: [], settings: "none" },
  env: { kind: "closed", set: { PATH: "/usr/bin" } },
};
const NODE = { path: "/opt/node", runtime: "node" } as const;
const FS = fakeFs({ dirs: Object.values(OPTIONS.dirs) });

const denyingAt = (kind: NeutralKind): Pipeline => {
  const layer: Middleware = (ctx, next) => (ctx.event.kind === kind ? { deny: { reason: REASON } } : next());
  return new Pipeline().use(layer);
};

function toldOf(event: AgentEvent): readonly string[] {
  if (event.kind === "refused") {
    return [`refused by ${event.source}`];
  }
  if (event.kind === "tool-end") {
    return [`ended ${event.outcome}`];
  }
  return event.kind === "tool" ? ["called"] : [];
}

/** What the consumer hears of the one tool call of a run whose pipeline denies at `kind`. */
async function told(runtime: AgentRuntime, harness: string, options: AgentOptions, kind: NeutralKind): Promise<readonly string[]> {
  const agent = runtime.agent(harness, options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const run = agent.value.start({ instructions: "i", prompt: "p", model: "stand-in-model", maxTurns: 4, hooks: { pipeline: denyingAt(kind) } });
  const events = await collected(run.events);
  expect((await run.settled).ok).toBe(true);
  return events.flatMap(toldOf);
}

const hook = (event: string, more: Record<string, unknown>) =>
  claudeMessages.hookCall(event, { hook_event_name: event, session_id: "s", tool_name: "Read", tool_use_id: ID, tool_input: {}, ...more }, ID);

const CALLED = claudeMessages.assistantToolUse("Read", {});
const DONE = claudeMessages.toolResult(ID);
const FAILED = claudeMessages.toolResult(ID, "bad", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: ID, content: "bad", is_error: true }] } });
const AFTER = hook("PostToolUse", { tool_response: "ok" });
const AFTER_FAILURE = hook("PostToolUseFailure", { error: "bad" });

async function claudeTold(messages: readonly unknown[], kind: NeutralKind): Promise<readonly string[]> {
  const query = fakeClaudeQuery([claudeMessages.init({ tools: ["Read"] }), CALLED, ...messages, claudeMessages.resultSuccess("ok")]);
  await using runtime = createRuntime({ source: {}, fs: FS, agentEngines: { claude: claudeSdkEngine({ query, hooks: claudeHookCallbacks }) } });
  return await told(runtime, "claude", OPTIONS, kind);
}

async function openCodeTold(ok: boolean, kind: NeutralKind): Promise<readonly string[]> {
  const child = modelChild([[{ name: TOOL }], "done"]);
  const tools = countingTools({ ok, content: [{ type: "text", text: "counted" }] });
  await using runtime = createRuntime({ source: {}, fs: FS, agentEngines: { opencode: openCodeSdkEngine({ launch: child.launch, tools: tools.open }) } });
  return await told(runtime, "opencode", { ...OPTIONS, binary: NODE }, kind);
}

describe("a deny after the tool ran leaves the end of the call as it was", () => {
  test("Claude, the hook before the result", async () => {
    expect(await claudeTold([AFTER, DONE], Kind.PostTool)).toEqual(["called", "ended done", "refused by hook"]);
    expect(await claudeTold([AFTER_FAILURE, FAILED], Kind.PostToolFailure)).toEqual(["called", "ended failed", "refused by hook"]);
  });

  test("Claude, the result before the hook", async () => {
    expect(await claudeTold([DONE, AFTER], Kind.PostTool)).toEqual(["called", "ended done", "refused by hook"]);
    expect(await claudeTold([FAILED, AFTER_FAILURE], Kind.PostToolFailure)).toEqual(["called", "ended failed", "refused by hook"]);
  });

  test("OpenCode", async () => {
    expect(await openCodeTold(true, Kind.PostTool)).toEqual(["called", "ended done", "refused by hook"]);
    expect(await openCodeTold(false, Kind.PostToolFailure)).toEqual(["called", "ended failed", "refused by hook"]);
  });
});

describe("a deny before the tool ran ends the call as refused", () => {
  test("Claude", async () => {
    expect(await claudeTold([hook("PreToolUse", {}), FAILED], Kind.PreTool)).toEqual(["called", "refused by hook", "ended refused"]);
  });

  test("OpenCode", async () => {
    expect(await openCodeTold(true, Kind.PreTool)).toEqual(["called", "refused by hook", "ended refused"]);
  });
});
