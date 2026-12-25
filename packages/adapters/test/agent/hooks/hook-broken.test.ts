import { describe, expect, test } from "bun:test";
import { ClaudeHook, FaultSkip, Kind, Pipeline, type Middleware, type NeutralKind, type NeutralReply } from "@stateforge-labs/harness-hooks";
import { claudeHookCallbacks } from "../../../src/claude/hooks/index.ts";
import type { AgentEvent, AgentOptions } from "../../../src/agent/types.ts";
import { claudeSdkEngine, type ClaudeQueryOptions } from "../../../src/claude/engines/sdk.ts";
import { RUN_FAILURE_KINDS } from "../../../src/core/failure.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { claudeMessages, fakeClaudeQuery, fakeClock, fakeFs, type FakeClaudeQueryBehaviour } from "../../../src/testing/index.ts";
import { INIT, RESULT, agentOptions, collect, fakeQuery, memoryStore, runInput } from "../../claude/sdk/support.ts";
import { fixture, observer, type Payload } from "./support.ts";

const LAYER_ERROR = "layer failure with a private detail";
const BROKEN = "hook-broken";
const BROKEN_STOP = { kind: "hook-broken", point: "stop", message: expect.any(String) };

const preTool = (): Payload => fixture("p1-PreToolUse-1.json");
const permission = (): Payload => ({ ...preTool(), hook_event_name: "PermissionRequest" });
const stop = (): Payload => fixture("p1-Stop-1.json");
const subagentStop = (): Payload => ({ ...stop(), hook_event_name: "SubagentStop", agent_id: "a1", agent_type: "general-purpose", agent_transcript_path: "/t.jsonl" });
const without = (payload: Payload, field: string): Payload => Object.fromEntries(Object.entries(payload).filter(([key]) => key !== field));

const throwing: Middleware = () => {
  throw new Error(LAYER_ERROR);
};

/** Throws on the listed calls of one kind, counted from 1, and passes everything else on. */
function throwingOn(kind: NeutralKind, calls: readonly number[]): Middleware {
  let seen = 0;
  return (ctx, next) => {
    if (ctx.event.kind !== kind) return next();
    seen += 1;
    if (calls.includes(seen)) throw new Error(LAYER_ERROR);
    return next();
  };
}

const unreadableDeny = (): NeutralReply => ({
  deny: {
    get reason(): string {
      throw new Error(LAYER_ERROR);
    },
    hint: "hint",
  },
});

/** Makes the payload unreadable to every encoder, so that not even the strict deny can be written. */
const poisoningPayload: Middleware = (ctx) => {
  Object.defineProperty(ctx.raw, "hook_event_name", {
    get() {
      throw new Error(LAYER_ERROR);
    },
  });
  return {};
};

const call = (event: string, input: Payload): Record<string, unknown> => claudeMessages.hookCall(event, input, "toolu-1");

const fires = (...calls: readonly Record<string, unknown>[]): readonly unknown[] => [claudeMessages.init(), ...calls, claudeMessages.assistantText("done"), claudeMessages.resultSuccess("done")];

async function ran(pipeline: Pipeline, messages: readonly unknown[]) {
  const query = fakeClaudeQuery(messages);
  const engine = claudeSdkEngine({ query, hooks: claudeHookCallbacks });
  const out = await collect(engine.start(runInput({ start: { hooks: { pipeline } } })));
  return { ...out, replies: query.hookReplies };
}

const refusals = (events: readonly AgentEvent[]) => events.filter((event) => event.kind === "refused");

const failureOf = (end: { readonly ok: boolean; readonly failure?: unknown }): unknown => (end.ok ? null : end.failure);

const denied = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

describe("a broken hook refuses the tool", () => {
  test("a layer that throws answers PreToolUse with a deny and one refused event without the error text", async () => {
    const out = await ran(new Pipeline().use(throwing), fires(call("PreToolUse", preTool())));
    expect(out.replies).toEqual([denied(BROKEN)]);
    expect(refusals(out.events)).toEqual([{ kind: "refused", id: preTool()["tool_use_id"] as string, tool: "Bash", source: "hook", reason: BROKEN, text: BROKEN }]);
    expect(JSON.stringify(out.events)).not.toContain(LAYER_ERROR);
  });

  test("a layer that throws answers PermissionRequest with a deny", async () => {
    const out = await ran(new Pipeline().use(throwing), fires(call("PermissionRequest", permission())));
    expect(out.replies).toEqual([{ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: BROKEN } } }]);
    expect(refusals(out.events)).toHaveLength(1);
  });

  test("an event that cannot be decoded throws out of the callback and is never answered {}", async () => {
    const out = await ran(new Pipeline(), fires(call("PreToolUse", without(preTool(), "hook_event_name"))));
    expect(out.replies).toEqual([]);
    expect(refusals(out.events).map((event) => [event.reason, event.text])).toEqual([[BROKEN, null]]);
    expect(out.end.ok).toBe(false);
  });

  test("a reply that cannot be encoded is answered with the deny", async () => {
    const out = await ran(new Pipeline().use(unreadableDeny), fires(call("PreToolUse", preTool())));
    expect(out.replies).toEqual([denied(BROKEN)]);
    expect(refusals(out.events).map((event) => event.reason)).toEqual([BROKEN]);
    expect(JSON.stringify(out.events)).not.toContain(LAYER_ERROR);
  });

  test("when not even the deny can be encoded the callback throws a HookBrokenError", async () => {
    const callbacks = claudeHookCallbacks({ pipeline: new Pipeline().use(poisoningPayload) }, observer());
    const callback = callbacks["PreToolUse"]![0]!.hooks[0]!;
    const thrown = callback(preTool(), "toolu-1", { signal: new AbortController().signal });
    await expect(thrown).rejects.toMatchObject({ name: "HookBrokenError", message: expect.stringContaining("reply-not-encoded") });
  });

  test("a call without a tool name is denied and reported with an empty tool", async () => {
    const out = await ran(new Pipeline(), fires(call("PreToolUse", without(preTool(), "tool_name"))));
    expect(out.replies).toEqual([denied(BROKEN)]);
    expect(refusals(out.events).map((event) => [event.tool, event.reason])).toEqual([["", BROKEN]]);
  });

  test("a layer whose author chose skip is skipped and nothing is refused", async () => {
    const out = await ran(new Pipeline().use(throwing, { onFault: FaultSkip }), fires(call("PreToolUse", preTool())));
    expect(out.replies).toEqual([{}]);
    expect(refusals(out.events)).toEqual([]);
  });

  test("the SDK is told to block on a failed callback for the events that guard an action, and not for Stop", () => {
    const callbacks = claudeHookCallbacks({ pipeline: new Pipeline() }, observer());
    const blocking = Object.entries(callbacks).filter(([, entries]) => entries[0]!.onFailure === "block");
    expect(blocking.map(([event]) => event).sort()).toEqual([ClaudeHook.PermissionRequest, ClaudeHook.PreToolUse, ClaudeHook.UserPromptSubmit].sort());
    expect(callbacks[ClaudeHook.Stop]![0]!.onFailure).toBeUndefined();
  });
});

describe("a run whose Stop check broke never ends ok", () => {
  test("hook-broken is a run failure kind", () => {
    expect(RUN_FAILURE_KINDS).toContain("hook-broken");
  });

  test("a Stop layer that throws turns a good result into hook-broken", async () => {
    const out = await ran(new Pipeline().use(throwingOn(Kind.Stop, [1])), fires(call("Stop", stop())));
    expect(failureOf(out.end)).toEqual(BROKEN_STOP);
    expect(out.replies).toEqual([{}]);
    expect(JSON.stringify(out.end)).not.toContain(LAYER_ERROR);
  });

  test("a later Stop check that is answered makes the run fine again", async () => {
    const out = await ran(new Pipeline().use(throwingOn(Kind.Stop, [1])), fires(call("Stop", stop()), call("Stop", stop())));
    expect(out.end.ok).toBe(true);
  });

  test("only the last Stop check counts", async () => {
    const out = await ran(new Pipeline().use(throwingOn(Kind.Stop, [2])), fires(call("Stop", stop()), call("Stop", stop())));
    expect(failureOf(out.end)).toEqual(BROKEN_STOP);
  });

  test("a broken SubagentStop check does not change the run", async () => {
    const out = await ran(new Pipeline().use(throwing), fires(call("SubagentStop", subagentStop())));
    expect(out.end.ok).toBe(true);
  });

  test("a result that was already a failure keeps its kind", async () => {
    const messages = [claudeMessages.init(), call("Stop", stop()), claudeMessages.resultMaxTurns()];
    const out = await ran(new Pipeline().use(throwing), messages);
    expect(failureOf(out.end)).toMatchObject({ kind: "max-turns" });
  });

  test("a Stop check still open when the run ends counts as broken", async () => {
    let release: () => void = () => undefined;
    const pending = new Promise<NeutralReply>((resolve) => {
      release = () => resolve({});
    });
    const pipeline = new Pipeline().use(() => pending, { timeoutMs: 600_000 });
    const fake = fakeQuery((options: ClaudeQueryOptions) =>
      (async function* () {
        yield INIT;
        void options.hooks!["Stop"]![0]!.hooks[0]!(stop(), undefined, { signal: options.abortController.signal });
        yield RESULT;
      })(),
    );
    const out = await collect(claudeSdkEngine({ query: fake.query, hooks: claudeHookCallbacks }).start(runInput({ start: { hooks: { pipeline } } })));
    release();
    expect(failureOf(out.end)).toEqual(BROKEN_STOP);
  });

  test("a store failure that came first keeps its own kind", async () => {
    const store = memoryStore();
    store.failure = new Error("disk full");
    const fake = fakeQuery((options: ClaudeQueryOptions) =>
      (async function* () {
        yield INIT;
        await options.sessionStore!.append({ projectKey: "p", sessionId: "s" }, []).then(undefined, () => undefined);
        await options.hooks!["Stop"]![0]!.hooks[0]!(stop(), undefined, { signal: options.abortController.signal });
        yield RESULT;
      })(),
    );
    const pipeline = new Pipeline().use(throwing);
    const out = await collect(claudeSdkEngine({ query: fake.query, hooks: claudeHookCallbacks }).start(runInput({ start: { hooks: { pipeline }, store } })));
    expect(failureOf(out.end)).toMatchObject({ kind: "store-failed" });
  });
});

describe("a pipeline of an older harness-hooks is refused before anything starts", () => {
  const options: AgentOptions = agentOptions({ env: { kind: "closed", set: { PATH: "/usr/bin" } } });
  const older = { run: () => Promise.resolve({}), failClosed: undefined } as unknown as Pipeline;

  test("the run ends invalid-config on hooks and no query is made", async () => {
    const query = fakeClaudeQuery(fires());
    const engine = claudeSdkEngine({ query, hooks: claudeHookCallbacks });
    const runtime = createRuntime({ source: {}, fs: fakeFs({ dirs: Object.values(options.dirs) }), agentEngines: { claude: engine } });
    const built = runtime.agent("claude", options);
    if (!built.ok) throw new Error(built.failure.message);
    const result = await built.value.start({ instructions: "i", prompt: "p", maxTurns: 1, hooks: { pipeline: older } }).settled;
    expect(failureOf(result)).toEqual({ kind: "invalid-config", field: "hooks", message: expect.stringContaining("harness-hooks version that this package pins") });
    expect(query.calls).toHaveLength(0);
  });
});

describe("no hook adapter, no run", () => {
  test("callbacks that cannot be built end the run as unsupported and no query is made", async () => {
    const query = fakeClaudeQuery(fires());
    const engine = claudeSdkEngine({ query, hooks: (target, heard) => claudeHookCallbacks(target, heard, undefined, new Map()) });
    const out = await collect(engine.start(runInput({ start: { hooks: { pipeline: new Pipeline() } } })));
    expect(failureOf(out.end)).toMatchObject({ kind: "unsupported", capability: "hooks", engine: "sdk" });
    expect(query.calls).toHaveLength(0);
  });
});

describe("a cancel and a timeout keep their own kind after a broken Stop check", () => {
  const options: AgentOptions = agentOptions({ env: { kind: "closed", set: { PATH: "/usr/bin" } } });
  const held: FakeClaudeQueryBehaviour = { holdOpen: true };

  function started(extra: Partial<AgentOptions> = {}) {
    const clock = fakeClock();
    const engine = claudeSdkEngine({ query: fakeClaudeQuery([claudeMessages.init(), call("Stop", stop()), claudeMessages.assistantText("done")], held), hooks: claudeHookCallbacks });
    const runtime = createRuntime({ source: {}, clock, fs: fakeFs({ dirs: Object.values(options.dirs) }), agentEngines: { claude: engine } });
    const built = runtime.agent("claude", { ...options, ...extra });
    if (!built.ok) throw new Error(JSON.stringify(built.failure));
    const run = built.value.start({ instructions: "i", prompt: "p", maxTurns: 1, hooks: { pipeline: new Pipeline().use(throwing) } });
    return { run, clock };
  }

  async function untilText(events: AsyncIterable<AgentEvent>): Promise<void> {
    for await (const event of events) {
      if (event.kind === "text") return;
    }
  }

  test("cancel", async () => {
    const { run } = started();
    await untilText(run.events);
    await run.cancel();
    expect(failureOf(await run.settled)).toMatchObject({ kind: "cancelled" });
  });

  test("timeout", async () => {
    const { run, clock } = started({ timeoutMs: 1000 });
    await untilText(run.events);
    clock.advance(1000);
    expect(failureOf(await run.settled)).toMatchObject({ kind: "timeout" });
  });
});
