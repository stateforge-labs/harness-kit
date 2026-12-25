import { describe, expect, test } from "bun:test";
import { Kind, Pipeline, type Middleware, type NeutralKind, type NeutralReply } from "@stateforge-labs/harness-hooks";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import type { ChildMessage, ParentMessage } from "../../../src/opencode/engines/sdk/protocol.ts";
import { fakeChild, type FakeChild } from "./fake-child.ts";
import { collected, countingTools, runInput, TOOL, type CountingTools } from "./run-input.ts";

const READY: ChildMessage = { type: "ready", tools: [TOOL], session: "ses_1" };
const NEVER_LIMIT = { timeoutMs: 2_000_000_000 };

const on =
  (kind: NeutralKind, reply: (callId: string) => NeutralReply | Promise<NeutralReply>): Middleware =>
  (ctx, next) =>
    ctx.event.kind === kind ? reply(ctx.event.tool?.callId ?? "") : next();

const pipelineOf = (...layers: readonly Middleware[]): Pipeline => layers.reduce((pipeline, layer) => pipeline.use(layer, NEVER_LIMIT), new Pipeline());

function deferred<T = void>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const step = (id: string, name: string, data: Record<string, unknown> = {}): ChildMessage => ({ type: "event", event: name, data: { assistantMessageID: id, ...data } as never });
const ended = (id: string): ChildMessage[] => [step(id, "session.text.ended", { text: "done" }), step(id, "session.step.ended", { tokens: { input: 10, output: 1 } }), { type: "ended" }];
const callOf = (ask: number): ChildMessage => ({ type: "tool_call", ask, name: TOOL, callId: `c${ask}`, input: { n: ask } });

const answers = (child: FakeChild) => child.heard.flatMap((message) => (message.type === "answer" ? [message] : []));
const prompts = (child: FakeChild) => child.heard.flatMap((message) => (message.type === "prompt" ? [message.text] : []));

/** A child that asks for `calls` tools at once when prompted and ends the turn once all of them are answered. */
function calling(calls = 1) {
  let turns = 0;
  return fakeChild((message: ParentMessage, child) => {
    if (message.type === "init") child.say(READY);
    if (message.type === "prompt" && turns === 0) Array.from({ length: calls }, (_, index) => child.say(callOf(index + 1)));
    if (message.type === "prompt" && turns > 0) ended(`msg_${turns + 1}`).forEach(child.say);
    if (message.type === "answer" && answers(child).length === calls) ended("msg_1").forEach(child.say);
    if (message.type === "answer" || message.type === "prompt") turns = answers(child).length === calls ? turns + 1 : turns;
    if (message.type === "interrupt") child.say({ type: "failed", reason: "interrupted", message: "user", error: null });
    if (message.type === "close") child.exit(0);
  });
}

/** A child that only answers. */
const saying = () =>
  fakeChild((message, child) => {
    if (message.type === "init") child.say(READY);
    if (message.type === "prompt") ended(`msg_${prompts(child).length}`).forEach(child.say);
    if (message.type === "close") child.exit(0);
  });

async function started(child: FakeChild, pipeline: Pipeline, tools: CountingTools = countingTools()) {
  const run = openCodeSdkEngine({ launch: child.launch, tools: tools.open }).start(runInput({ start: { hooks: { pipeline } } }));
  return { run, tools, events: collected(run.events) };
}

async function finished(child: FakeChild, pipeline: Pipeline, tools: CountingTools = countingTools()) {
  const run = await started(child, pipeline, tools);
  const result = await run.run.done;
  return { ...run, result, events: await run.events };
}

const refusal = (reason: string) => ({ kind: "refused", source: "hook", id: "c1", tool: "count", server: "counter", reason });

describe("the hooks before a tool runs, in the parent", () => {
  test("a deny is told to the model and to the consumer, and no server sees the call", async () => {
    const child = calling();
    const seen: unknown[] = [];
    const deny = on(Kind.PreTool, () => ({ deny: { reason: "not today" } }));
    const spy: Middleware = (ctx, next) => (ctx.event.tool && seen.push([ctx.event.kind, ctx.event.tool.name, ctx.event.tool.server]), next());
    const { result, tools, events } = await finished(child, pipelineOf(spy, deny));
    expect(result.ok).toBe(true);
    expect(tools.calls).toEqual([]);
    expect(answers(child)).toEqual([{ type: "answer", ask: 1, ok: false, content: [{ type: "text", text: "not today" }] }]);
    expect(events.filter((event) => event.kind === "refused")).toMatchObject([refusal("not today")]);
    expect(seen).toEqual([["pre-tool", "count", "counter"]]);
  });

  test("an ask is a refusal: nobody is there to answer it", async () => {
    const child = calling();
    const { tools } = await finished(child, pipelineOf(on(Kind.PreTool, () => ({ ask: { reason: "ask first" } }))));
    expect(tools.calls).toEqual([]);
    expect(answers(child)).toMatchObject([{ ok: false }]);
  });

  test("a layer that throws, or gives no sound answer, refuses as hook-broken", async () => {
    const throwing: Middleware = (ctx, next) => {
      if (ctx.event.kind === Kind.PreTool) throw new Error("broken layer");
      return next();
    };
    for (const layer of [throwing, on(Kind.PreTool, () => undefined as never)]) {
      const child = calling();
      const { tools, events } = await finished(child, new Pipeline().use(layer));
      expect(tools.calls).toEqual([]);
      expect(answers(child)).toMatchObject([{ ok: false, content: [{ text: "hook-broken" }] }]);
      expect(events.filter((event) => event.kind === "refused")).toMatchObject([refusal("hook-broken")]);
    }
  });

  test("a layer that never answers holds its call until the run is ended, and no call goes out", async () => {
    const reached = deferred();
    const never = on(Kind.PreTool, () => (reached.resolve(), new Promise<NeutralReply>(() => {})));
    const { run, tools } = await started(calling(), pipelineOf(never));
    await reached.promise;
    run.cancel();
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(tools.calls).toEqual([]);
  });

  test("twelve calls at once each get their own decision, in whatever order the answers come", async () => {
    const child = calling(12);
    const waiting: (() => void)[] = [];
    const gate = on(Kind.PreTool, (callId) => {
      const odd = Number(callId.slice(1)) % 2 === 1;
      return new Promise<NeutralReply>((resolve) => {
        waiting.push(() => resolve(odd ? { deny: { reason: `no ${callId}` } } : {}));
        if (waiting.length === 12) waiting.toReversed().forEach((open) => open());
      });
    });
    const { tools } = await finished(child, pipelineOf(gate));
    expect(tools.calls.map((call) => (call.input as { n: number }).n).sort((a, b) => a - b)).toEqual([2, 4, 6, 8, 10, 12]);
    expect(answers(child)).toHaveLength(12);
    for (const answered of answers(child)) {
      expect(answered.ok).toBe(answered.ask % 2 === 0);
      if (answered.ask % 2 === 1) expect(answered.content).toEqual([{ type: "text", text: `no c${answered.ask}` }]);
    }
  });
});

describe("the other hooks, in the parent", () => {
  const heard: string[] = [];
  const speaking = (kind: NeutralKind, context: string) => on(kind, () => (heard.push(kind), { context }));
  const all = () => pipelineOf(speaking(Kind.SessionStart, "CTX-START"), speaking(Kind.PromptSubmit, "CTX-PROMPT"), speaking(Kind.PreTool, "CTX-PRE"), speaking(Kind.PostTool, "CTX-POST"));

  test("context of session start and prompt stands before the prompt, context of a tool after its result", async () => {
    heard.length = 0;
    const child = calling();
    await finished(child, all());
    expect(prompts(child)).toEqual(["Hook additional context: CTX-START\n\nCTX-PROMPT\n\ncount"]);
    expect(answers(child)).toMatchObject([{ ok: true, content: [{ text: "counted" }, { text: "Hook additional context: CTX-PRE" }, { text: "Hook additional context: CTX-POST" }] }]);
    expect(heard).toEqual(["session-start", "prompt-submit", "pre-tool", "post-tool"]);
  });

  test("a call that failed is heard as a failure with its text, and its context reaches the model", async () => {
    heard.length = 0;
    const errors: unknown[] = [];
    const spy: Middleware = (ctx, next) => (ctx.event.kind === Kind.PostToolFailure && errors.push(ctx.raw["error"]), next());
    const child = calling();
    const failed = [
      { type: "text" as const, text: "failed" },
      { type: "text" as const, text: "twice" },
    ];
    await finished(child, pipelineOf(spy, speaking(Kind.PostTool, "CTX-POST"), speaking(Kind.PostToolFailure, "CTX-FAILED")), countingTools({ ok: false, content: failed }));
    expect(errors).toEqual(["failed\ntwice"]);
    expect(heard).toEqual(["post-tool-failure"]);
    expect(answers(child)).toMatchObject([{ ok: false, content: [{ text: "failed" }, { text: "twice" }, { text: "Hook additional context: CTX-FAILED" }] }]);
  });

  test("a refused call is not a failed one", async () => {
    heard.length = 0;
    const child = calling();
    await finished(child, pipelineOf(on(Kind.PreTool, () => ({ deny: { reason: "no" } })), speaking(Kind.PostToolFailure, "CTX-FAILED")), countingTools({ ok: false, content: [] }));
    expect(heard).toEqual([]);
  });

  test("a deny of the prompt is not enforced, as with Claude", async () => {
    const child = saying();
    const { result } = await finished(child, pipelineOf(on(Kind.PromptSubmit, () => ({ deny: { reason: "no prompts" } }))));
    expect(result.ok).toBe(true);
    expect(prompts(child)).toEqual(["count"]);
  });

  test("a stop check that says continue sends its reason as the next message, then the run ends", async () => {
    let asked = 0;
    const child = saying();
    const stop = on(Kind.Stop, (): NeutralReply => ((asked += 1) === 1 ? { continue: { reason: "not yet", missing: ["a test"] } } : {}));
    const { result, events } = await finished(child, pipelineOf(stop));
    expect(result.ok).toBe(true);
    expect(prompts(child)).toEqual(["count", "not yet\n- a test"]);
    expect([asked, events.filter((event) => event.kind === "turn").length]).toEqual([2, 2]);
  });

  test("a stop check that is broken ends the run as hook-broken", async () => {
    const throwing: Middleware = (ctx, next) => {
      if (ctx.event.kind === Kind.Stop) throw new Error("broken layer");
      return next();
    };
    const child = saying();
    const { result } = await finished(child, new Pipeline().use(throwing));
    expect(result).toMatchObject({ ok: false, failure: { kind: "hook-broken", point: "stop" } });
    expect(prompts(child)).toEqual(["count"]);
  });

  test("a cancel while a hook before the prompt or a stop check still runs ends the run at once", async () => {
    for (const [kind, sent] of [[Kind.PromptSubmit, 0], [Kind.Stop, 1]] as const) {
      const reached = deferred();
      const never = on(kind, () => (reached.resolve(), new Promise<NeutralReply>(() => {})));
      const child = saying();
      const { run } = await started(child, pipelineOf(never));
      await reached.promise;
      run.cancel();
      expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
      expect(prompts(child)).toHaveLength(sent);
    }
  });
});
