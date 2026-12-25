import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Kind, Pipeline, type Middleware } from "@stateforge-labs/harness-hooks";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import type { ChildMessage, ParentMessage } from "../../../src/opencode/engines/sdk/protocol.ts";
import type { AgentStart } from "../../../src/agent/types.ts";
import { fakeClock } from "../../../src/testing/fake-clock.ts";
import { fakeChild, type FakeChild } from "./fake-child.ts";
import { collected, countingTools, runInput, TOOL, type CountingTools } from "./run-input.ts";

const FINISH = "StructuredOutput";
const SCHEMA = { type: "object", properties: { total: { type: "integer" } }, required: ["total"], additionalProperties: false };
const COUNTS = { input: 10, output: 2, reasoning: 1, cache: { read: 0, write: 0 } };
const NOTHING = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

const event = (id: string, name: string, data: Record<string, unknown>): ChildMessage => ({ type: "event", event: name, data: { assistantMessageID: id, ...data } as never });
const words = (id: string, text: string): ChildMessage[] => [event(id, "session.step.started", { model: { id: "stand-in-model" } }), event(id, "session.text.ended", { text }), event(id, "session.step.ended", { tokens: COUNTS })];
/** What the library reports for the answer the child made itself: an empty text and no token. */
const localAnswer = (id: string): ChildMessage[] => [event(id, "session.step.started", { model: { id: "stand-in-model" } }), event(id, "session.text.ended", { text: "" }), event(id, "session.step.ended", { tokens: NOTHING })];

interface Call {
  readonly name: string;
  readonly input?: unknown;
}

/** One turn of the model: the calls it asks for, or the words it says. */
type Turn = readonly Call[] | string;

/** A child that asks before every model request, as the real one does, and plays `turns`. */
function modelChild(turns: readonly Turn[]) {
  let turn = 0;
  let asks = 0;
  let open = 0;
  const request = (child: FakeChild): void => child.say({ type: "request", ask: (asks += 1), retry: false });
  const play = (child: FakeChild, send: boolean): void => {
    turn += 1;
    const id = `msg_${turn}`;
    const played = turns[turn - 1] ?? "done";
    if (!send) {
      localAnswer(id).forEach(child.say);
      child.say({ type: "ended" });
    } else if (typeof played === "string") {
      words(id, played).forEach(child.say);
      child.say({ type: "ended" });
    } else {
      open = played.length;
      played.forEach((call, index) => {
        child.say(event(id, "session.tool.input.started", { id: `c${turn}-${index}`, name: call.name }));
        child.say(event(id, "session.tool.called", { id: `c${turn}-${index}`, input: {} }));
      });
      played.forEach((call, index) => child.say({ type: "tool_call", ask: turn * 100 + index, name: call.name, callId: `c${turn}-${index}`, input: (call.input ?? {}) as never }));
    }
  };
  return fakeChild((message: ParentMessage, child) => {
    if (message.type === "init") child.say({ type: "ready", tools: message.tools.map((tool) => tool.name), session: "ses_1" });
    if (message.type === "prompt") request(child);
    if (message.type === "go") play(child, message.send);
    if (message.type === "answer" && (open -= 1) === 0) {
      words(`msg_${turn}`, "").slice(2).forEach(child.say);
      request(child);
    }
    if (message.type === "close") child.exit(0);
  });
}

const sends = (child: FakeChild) => child.heard.flatMap((message) => (message.type === "go" ? [message.send] : []));
const answers = (child: FakeChild) => child.heard.flatMap((message) => (message.type === "answer" ? [message] : []));
const prompts = (child: FakeChild) => child.heard.flatMap((message) => (message.type === "prompt" ? [message.text] : []));

async function finished(child: FakeChild, start: Partial<AgentStart> = {}, tools: CountingTools = countingTools()) {
  const run = openCodeSdkEngine({ launch: child.launch, tools: tools.open }).start(runInput({ start, clock: fakeClock(1_000_000) }));
  const events = collected(run.events);
  const result = await run.done;
  return { result, events: await events, tools };
}

const outputOf = (result: Awaited<ReturnType<typeof finished>>["result"]) => (result.ok ? result.value.output : null);
const failureOf = (result: Awaited<ReturnType<typeof finished>>["result"]) => (result.ok ? null : result.failure);
const stopping = (layer: Middleware) => ({ pipeline: new Pipeline().use(layer) });

describe("turns", () => {
  test("the model message after maxTurns is not sent, and the run ends as max-turns", async () => {
    const child = modelChild([[{ name: TOOL }], "never sent"]);
    let stops = 0;
    const counting: Middleware = (ctx, next) => (ctx.event.kind === Kind.Stop && (stops += 1), next());
    const { result, events, tools } = await finished(child, { maxTurns: 1, hooks: stopping(counting) });
    expect(failureOf(result)).toEqual({ kind: "max-turns", message: expect.any(String) as never, turns: 1 });
    expect(sends(child)).toEqual([true, false]);
    expect(tools.calls).toHaveLength(1);
    expect(events.map((one) => one.kind)).toEqual(["started", "turn", "tool", "usage"]);
    expect(stops).toBe(0);
  });

  test("a run that ends by itself at its last turn is no failure", async () => {
    const { result } = await finished(modelChild(["done"]), { maxTurns: 1 });
    expect(outputOf(result)).toMatchObject({ turns: 1, text: "done" });
  });

  test("a request tried again is no new turn", async () => {
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say({ type: "ready", tools: [TOOL], session: "s" });
      if (message.type === "prompt") {
        fake.say({ type: "request", ask: 1, retry: false });
        fake.say({ type: "request", ask: 2, retry: true });
        fake.say({ type: "request", ask: 3, retry: true });
        words("msg_1", "done").forEach(fake.say);
        fake.say({ type: "ended" });
      }
      if (message.type === "close") fake.exit(0);
    });
    const { result } = await finished(child, { maxTurns: 1 });
    expect(sends(child)).toEqual([true, true, true]);
    expect(outputOf(result)).toMatchObject({ turns: 1 });
  });

  test("a continue of the stop check when maxTurns is used up ends the run as max-turns, with no further message", async () => {
    const again: Middleware = (ctx, next) => (ctx.event.kind === Kind.Stop ? { continue: { reason: "again" } } : next());
    const child = modelChild(["one", "two", "three"]);
    const { result } = await finished(child, { maxTurns: 2, hooks: stopping(again) });
    expect(failureOf(result)).toMatchObject({ kind: "max-turns", turns: 2 });
    expect(prompts(child)).toEqual(["count", "again"]);
    expect(sends(child)).toEqual([true, true]);
  });

  test("a compaction is no turn, and its usage is told", async () => {
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say({ type: "ready", tools: [TOOL], session: "s" });
      if (message.type === "prompt") {
        fake.say({ type: "request", ask: 1, retry: false });
        words("msg_1", "one").forEach(fake.say);
        fake.say(event("x", "session.compaction.ended", { model: { id: "stand-in-model" }, tokens: { input: 50, output: 5 } }));
        fake.say({ type: "ended" });
      }
      if (message.type === "close") fake.exit(0);
    });
    const { result, events } = await finished(child, { maxTurns: 1 });
    expect(outputOf(result)).toMatchObject({ turns: 1, usage: [{ turn: 1, input: 10, output: 3 }, { turn: 1, input: 50, output: 5, model: "stand-in-model" }] });
    expect(events.map((one) => one.kind)).toEqual(["started", "turn", "text", "usage", "compacted", "usage"]);
  });
});

describe("an output schema", () => {
  test("offers a finishing tool, checks its input here and ends the run with it, with no further model call", async () => {
    const child = modelChild([[{ name: FINISH, input: { total: "three" } }], [{ name: FINISH, input: { total: 3 } }, { name: FINISH, input: { total: 4 } }, { name: TOOL }], "never sent"]);
    const heard: string[] = [];
    const listening: Middleware = (ctx, next) => (ctx.event.tool && heard.push(ctx.event.tool.name), next());
    const { result, events, tools } = await finished(child, { maxTurns: 9, outputSchema: SCHEMA, hooks: stopping(listening) });
    expect(outputOf(result)).toMatchObject({ output: { total: 3 }, turns: 2 });
    expect(sends(child)).toEqual([true, true, false]);
    const [wrong, right, second, other] = answers(child);
    expect(wrong).toMatchObject({ ok: false });
    expect(JSON.stringify(wrong)).toContain("integer");
    expect([right?.ok, second?.ok, other?.ok]).toEqual([true, false, true]);
    expect(tools.calls.map((call) => call.name)).toEqual([TOOL]);
    expect([...new Set(heard)]).toEqual(["count"]);
    expect(events.filter((one) => one.kind === "tool").map((one) => (one.kind === "tool" ? one.name : ""))).not.toContain(FINISH);
    expect(events.filter((one) => one.kind === "output")).toEqual([{ kind: "output", value: { total: 3 } }]);
  });

  test("the schema goes to the child as the input of the finishing tool", async () => {
    const child = modelChild(["no call"]);
    const { result } = await finished(child, { outputSchema: SCHEMA });
    expect(child.heard[0]).toMatchObject({ type: "init", tools: [{ name: TOOL }, { name: FINISH, inputSchema: SCHEMA }] });
    expect(failureOf(result)).toMatchObject({ kind: "no-output" });
  });

  test("a finishing call at the last allowed turn ends the run well", async () => {
    const { result } = await finished(modelChild([[{ name: FINISH, input: { total: 1 } }]]), { maxTurns: 1, outputSchema: SCHEMA });
    expect(outputOf(result)).toMatchObject({ output: { total: 1 }, turns: 1 });
  });

  test("a schema that is none is refused before a child is started", async () => {
    const child = modelChild([]);
    const { result } = await finished(child, { outputSchema: { type: "nonsense" } });
    expect(failureOf(result)).toMatchObject({ kind: "invalid-config", field: "outputSchema" });
    expect(child.requests).toEqual([]);
  });
});

describe("a schema that the check would not carry out as written", () => {
  const unheld: Readonly<Record<string, Record<string, unknown>>> = {
    prefixItems: { type: "array", prefixItems: [{ type: "string" }], items: false },
    unevaluatedProperties: { type: "object", unevaluatedProperties: false },
    unevaluatedItems: { type: "array", unevaluatedItems: false },
    dependentSchemas: { type: "object", dependentSchemas: { a: { required: ["b"] } } },
    dependentRequired: { type: "object", dependentRequired: { a: ["b"] } },
    minContains: { type: "array", contains: { const: 1 }, minContains: 2 },
    maxContains: { type: "array", contains: { const: 1 }, maxContains: 1 },
    $dynamicRef: { $defs: { s: { $dynamicAnchor: "n", type: "string" } }, $dynamicRef: "#n" },
    $recursiveRef: { type: "object", properties: { c: { $recursiveRef: "#" } } },
    $async: { $async: true, type: "object", required: ["a"] },
  };
  const nested = (inner: Record<string, unknown>) => [inner, { type: "object", properties: { a: inner } }, { anyOf: [inner] }, { $defs: { a: inner } }, { "x-parts": { a: inner } }];

  test("is refused before a child is started, with the keyword named, wherever it stands", async () => {
    for (const [keyword, inner] of Object.entries(unheld)) {
      for (const outputSchema of nested(inner)) {
        const child = modelChild([]);
        const { result } = await finished(child, { outputSchema: outputSchema as never });
        expect(failureOf(result)).toMatchObject({ kind: "invalid-config", field: "outputSchema" });
        expect(failureOf(result)?.message).toEndWith(keyword);
        expect(child.requests).toEqual([]);
      }
    }
  });

  test("a property or a definition may have the name of such a keyword, and a value may hold it", async () => {
    const outputSchema = { type: "object", properties: { prefixItems: { type: "integer" }, $async: { const: { minContains: 1 } } }, $defs: { dependentRequired: { enum: [{ $dynamicRef: "#" }] } }, default: { unevaluatedItems: true }, examples: [{ maxContains: 1 }] };
    const child = modelChild([[{ name: FINISH, input: { prefixItems: 1 } }]]);
    const { result } = await finished(child, { outputSchema });
    expect(outputOf(result)).toMatchObject({ output: { prefixItems: 1 } });
  });

  test("an anchor that a reference names is carried out, so it stays", async () => {
    for (const anchor of ["$anchor", "$dynamicAnchor"]) {
      const outputSchema = { type: "object", $defs: { s: { [anchor]: "n", type: "string" } }, properties: { a: { $ref: "#n" } }, required: ["a"] };
      const child = modelChild([[{ name: FINISH, input: { a: 1 } }], [{ name: FINISH, input: { a: "x" } }]]);
      await finished(child, { maxTurns: 3, outputSchema });
      expect(answers(child).map((answer) => answer.ok)).toEqual([false, true]);
    }
  });

  test("a plain zod object of draft 2020-12 passes, and a wrong input is told from a right one", async () => {
    const outputSchema = z.toJSONSchema(z.object({ total: z.number().int(), names: z.array(z.string()) })) as never;
    const child = modelChild([[{ name: FINISH, input: { total: 1, names: [2] } }], [{ name: FINISH, input: { total: 1, names: ["a"] } }]]);
    const { result } = await finished(child, { maxTurns: 3, outputSchema });
    expect(answers(child).map((answer) => answer.ok)).toEqual([false, true]);
    expect(outputOf(result)).toMatchObject({ output: { total: 1, names: ["a"] } });
  });
});

describe("the names of the ends", () => {
  const ending = async (error: Record<string, unknown>) => {
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say({ type: "ready", tools: [TOOL], session: "s" });
      if (message.type === "prompt") fake.say({ type: "failed", reason: "execution", message: String(error["message"] ?? "refused"), error: error as never });
      if (message.type === "close") fake.exit(0);
    });
    return failureOf((await finished(child)).result);
  };

  test("by the typed name of the library first, then by the status", async () => {
    expect(await ending({ type: "provider.auth", status: 401 })).toMatchObject({ kind: "auth-rejected" });
    expect(await ending({ type: "provider.quota", status: 402 })).toMatchObject({ kind: "no-credit" });
    expect(await ending({ type: "provider.rate-limit", status: 429 })).toMatchObject({ kind: "limit-reached", opensAt: null });
    expect(await ending({ type: "provider.internal", status: 529 })).toMatchObject({ kind: "overloaded" });
    expect(await ending({ type: "provider.internal", status: 500, message: "server broke" })).toMatchObject({ kind: "exit", stderrTail: "server broke" });
  });

  test("a refused key and an empty account keep their names when the answer asks for a long wait", async () => {
    expect(await ending({ type: "provider.auth", status: 401, retryAfterMs: 3_600_000 })).toMatchObject({ kind: "auth-rejected" });
    expect(await ending({ type: "provider.quota", status: 402, retryAfterMs: 3_600_000 })).toMatchObject({ kind: "no-credit" });
  });

  test("a wait that no date can hold is a limit with no time", async () => {
    expect(await ending({ type: "provider.rate-limit", retryAfterMs: 1e18 })).toMatchObject({ kind: "limit-reached", opensAt: null });
  });

  test("a wait longer than 30 seconds that the answer asks for is a limit, with the time it opens", async () => {
    expect(await ending({ type: "provider.internal", status: 529, retryAfterMs: 3_600_000 })).toEqual({ kind: "limit-reached", message: expect.any(String) as never, opensAt: new Date(4_600_000).toISOString() });
    expect(await ending({ type: "provider.rate-limit", retryAfterMs: 2_000 })).toMatchObject({ kind: "limit-reached", opensAt: new Date(1_002_000).toISOString() });
  });
});

describe("tries of one model message", () => {
  const asking = (retries: readonly boolean[]) => {
    let asked = 0;
    return fakeChild((message, fake) => {
      const next = () => {
        const retry = retries[asked];
        asked += 1;
        if (retry === undefined) fake.say({ type: "ended" });
        else fake.say({ type: "request", ask: asked, retry });
      };
      if (message.type === "init") fake.say({ type: "ready", tools: [TOOL], session: "s" });
      if (message.type === "prompt" || message.type === "go") next();
      if (message.type === "close") fake.exit(0);
    });
  };
  const told = async (retries: readonly boolean[]) => {
    const child = asking(retries);
    const { result } = await finished(child, { maxTurns: 2 });
    return { sent: sends(child).length, result: failureOf(result), child };
  };
  const again = (count: number): boolean[] => Array.from({ length: count }, () => true);

  test("are six at most, counted anew for the next message", async () => {
    expect((await told([false, ...again(5), false, ...again(5)])).sent).toBe(12);
  });

  test("one more ends the run and kills the child, whatever the child says of turns", async () => {
    for (const retries of [[false, ...again(6)], again(20)]) {
      const run = await told(retries);
      expect(run.result).toMatchObject({ kind: "unparsable" });
      expect(run.sent).toBeLessThanOrEqual(7);
      expect(run.child.kills).toBeGreaterThan(0);
    }
  });
});
