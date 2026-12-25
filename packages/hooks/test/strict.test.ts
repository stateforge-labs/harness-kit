import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixturesDir } from "./fixtures-dir.ts";
import {
  FaultSkip,
  Pipeline,
  UnansweredReason,
  adapters,
  handle,
  type Deny,
  type HandleOptions,
  type HarnessAdapter,
  type Middleware,
  type NeutralReply,
} from "../src/index.ts";

const STRICT: Deny = { reason: "STRICT-DENY" };
const LAYER_DENY: Deny = { reason: "LAYER-DENY" };
const LAYER_CONTEXT = "context from the layer below";
const LAYER_ERROR = "layer broke";
const SHORT_MS = 1;
const LONG_MS = 600_000;

const claude = adapters.get("claude")!;

const load = (event: string, name: string): Record<string, unknown> => JSON.parse(readFileSync(join(fixturesDir, "claude", event, `${name}.json`), "utf8"));

const preTool = () => load("PreToolUse", "01-write");
const permission = () => load("PermissionRequest", "01-bash");
const postTool = () => load("PostToolUse", "01-write");
const stop = () => load("Stop", "01-base");
const subagentStop = () => load("SubagentStop", "01-base");
const withoutTool = () => {
  const { tool_name: _dropped, ...rest } = preTool();
  return rest;
};

const GATES = [
  ["PreToolUse", preTool],
  ["PermissionRequest", permission],
] as const;

const strict: HandleOptions = { strict: { deny: STRICT } };

const throwing: Middleware = () => {
  throw new Error(LAYER_ERROR);
};

const allowing: Middleware = () => ({ allow: true });
const contextBelow: Middleware = () => ({ context: LAYER_CONTEXT });
const denying: Middleware = () => ({ deny: LAYER_DENY });
const answering =
  (reply: NeutralReply): Middleware =>
  () =>
    reply;

interface Held {
  readonly layer: Middleware;
  release(): void;
}

function held(): Held {
  let release: () => void = () => undefined;
  const pending = new Promise<NeutralReply>((resolve) => {
    release = () => resolve({});
  });
  return { layer: () => pending, release };
}

class Rejecting extends Pipeline {
  override run(): Promise<NeutralReply> {
    return Promise.reject(new Error("pipeline broke"));
  }
}

const decodeThrows: HarnessAdapter = {
  ...claude,
  decode: () => {
    throw new Error("decode broke");
  },
};

const encodeThrows: HarnessAdapter = {
  ...claude,
  encode: () => {
    throw new Error("encode broke");
  },
};

const encodeRefusesLayerDeny: HarnessAdapter = {
  ...claude,
  encode: (reply, raw) => {
    if (reply.deny !== STRICT) throw new Error("encode broke");
    return claude.encode(reply, raw);
  },
};

const denyBody = (raw: Record<string, unknown>, deny: Deny): unknown => claude.encode({ deny }, raw);

describe("strict: a gate event whose pipeline gave no sound answer is denied", () => {
  for (const [name, raw] of GATES) {
    test(`${name}: the pipeline throws`, async () => {
      const out = await handle(claude, raw(), new Rejecting(), strict);
      expect(out.reply).toEqual({ deny: STRICT });
      expect(out.body).toEqual(denyBody(raw(), STRICT));
      expect(out.unanswered).toBeNull();
    });

    test(`${name}: the budget ends`, async () => {
      const gate = held();
      const out = await handle(claude, raw(), new Pipeline().use(gate.layer, { timeoutMs: LONG_MS }), { ...strict, budgetMs: SHORT_MS });
      gate.release();
      expect(out.budgetExhausted).toBe(true);
      expect(out.reply).toEqual({ deny: STRICT });
      expect(out.body).toEqual(denyBody(raw(), STRICT));
      expect(out.unanswered).toBeNull();
    });

    test(`${name}: a layer without its own onFault throws`, async () => {
      const faults: string[] = [];
      const pipeline = new Pipeline({ onFault: (message) => void faults.push(message) }).use(throwing, contextBelow);
      const out = await handle(claude, raw(), pipeline, strict);
      expect(out.reply).toEqual({ deny: STRICT });
      expect(out.body).toEqual(denyBody(raw(), STRICT));
      expect(out.unanswered).toBeNull();
      expect(faults).toEqual([`middleware throwing failed: ${LAYER_ERROR}; denied`]);
    });
  }

  test("a layer given other options but no onFault is denied when it times out", async () => {
    const gate = held();
    const out = await handle(claude, preTool(), new Pipeline().use(gate.layer, { timeoutMs: SHORT_MS }), strict);
    gate.release();
    expect(out.reply).toEqual({ deny: STRICT });
  });

  test("an event with no tool is denied, also when a layer allows it", async () => {
    const out = await handle(claude, withoutTool(), new Pipeline().use(allowing), strict);
    expect(out.reply).toEqual({ deny: STRICT });
    expect(out.body).toEqual(denyBody(withoutTool(), STRICT));
  });

  test("an event with no tool keeps the deny a layer gave", async () => {
    const out = await handle(claude, withoutTool(), new Pipeline().use(denying), strict);
    expect(out.reply).toEqual({ deny: LAYER_DENY });
  });

  test("a deny from a layer below wins over the strict deny of a fault above it", async () => {
    const failsAfterNext: Middleware = async (_ctx, next) => {
      await next();
      throw new Error(LAYER_ERROR);
    };
    const out = await handle(claude, preTool(), new Pipeline().use(failsAfterNext, denying), strict);
    expect(out.reply).toEqual({ deny: LAYER_DENY });
  });

  test("a layer whose author chose skip is still skipped", async () => {
    const pipeline = new Pipeline().use(throwing, { onFault: FaultSkip }).use(contextBelow);
    const out = await handle(claude, preTool(), pipeline, strict);
    expect(out.reply).toEqual({ context: LAYER_CONTEXT });
    expect(out.unanswered).toBeNull();
  });

  test("a layer whose author chose a deny keeps that deny", async () => {
    const out = await handle(claude, preTool(), new Pipeline().use(throwing, { onFault: { deny: LAYER_DENY } }), strict);
    expect(out.reply).toEqual({ deny: LAYER_DENY });
  });

  test("an event that is not a gate skips a faulting layer as before", async () => {
    const out = await handle(claude, postTool(), new Pipeline().use(throwing, contextBelow), strict);
    expect(out.reply).toEqual({ context: LAYER_CONTEXT });
    expect(out.unanswered).toBeNull();
  });

  test("a healthy allow stays an allow", async () => {
    const out = await handle(claude, preTool(), new Pipeline(), strict);
    expect(out.reply).toEqual({});
    expect(out.body).toEqual({});
    expect(out.unanswered).toBeNull();
  });
});

describe("strict: unanswered", () => {
  test("a decode that throws is reported as not decoded", async () => {
    const out = await handle(decodeThrows, preTool(), new Pipeline(), strict);
    expect(out.unanswered).toBe(UnansweredReason.NotDecoded);
  });

  test("an event the decoder does not know is reported as not decoded", async () => {
    const out = await handle(claude, { ...preTool(), hook_event_name: "NoSuchEvent" }, new Pipeline(), strict);
    expect(out.unanswered).toBe(UnansweredReason.NotDecoded);
  });

  test("a reply that cannot be encoded on a gate is answered with the strict deny", async () => {
    const out = await handle(encodeRefusesLayerDeny, preTool(), new Pipeline().use(denying), strict);
    expect(out.reply).toEqual({ deny: STRICT });
    expect(out.body).toEqual(denyBody(preTool(), STRICT));
    expect(out.unanswered).toBeNull();
  });

  test("when the strict deny cannot be encoded either, it is reported as not encoded", async () => {
    const errors: string[] = [];
    const out = await handle(encodeThrows, preTool(), new Pipeline(), { ...strict, onError: (message) => void errors.push(message) });
    expect(out.unanswered).toBe(UnansweredReason.NotEncoded);
    expect(out.body).toEqual({});
    expect(errors).toEqual(["encode failed (claude)", "encode failed (claude)"]);
  });
});

describe("strict: a stop check that broke is reported, and no deny is made", () => {
  test("the pipeline throws", async () => {
    const out = await handle(claude, stop(), new Rejecting(), strict);
    expect(out.unanswered).toBe(UnansweredReason.PipelineFailed);
    expect(out.reply).toEqual({});
    expect(out.body).toEqual({});
  });

  test("the budget ends", async () => {
    const gate = held();
    const out = await handle(claude, stop(), new Pipeline().use(gate.layer, { timeoutMs: LONG_MS }), { ...strict, budgetMs: SHORT_MS });
    gate.release();
    expect(out.unanswered).toBe(UnansweredReason.BudgetExhausted);
    expect(out.reply).toEqual({});
  });

  test("the event is not decoded", async () => {
    const out = await handle(decodeThrows, stop(), new Pipeline(), strict);
    expect(out.unanswered).toBe(UnansweredReason.NotDecoded);
  });

  test("a layer without its own onFault throws", async () => {
    const out = await handle(claude, stop(), new Pipeline().use(throwing), strict);
    expect(out.unanswered).toBe(UnansweredReason.LayerFault);
    expect(out.reply).toEqual({});
    expect(out.body).toEqual({});
  });

  test("a layer whose author chose a deny throws: a deny means nothing on a stop, so it is reported", async () => {
    const out = await handle(claude, stop(), new Pipeline().use(throwing, { onFault: { deny: LAYER_DENY } }), strict);
    expect(out.unanswered).toBe(UnansweredReason.LayerFault);
  });

  test("a layer whose author chose skip is skipped and the stop is answered", async () => {
    const out = await handle(claude, stop(), new Pipeline().use(throwing, { onFault: FaultSkip }), strict);
    expect(out.unanswered).toBeNull();
  });

  test("the reply cannot be encoded", async () => {
    const out = await handle(encodeThrows, stop(), new Pipeline(), strict);
    expect(out.unanswered).toBe(UnansweredReason.NotEncoded);
  });

  test("a healthy stop check is answered", async () => {
    const out = await handle(claude, stop(), new Pipeline().use(answering({ continue: { reason: "go on" } })), strict);
    expect(out.unanswered).toBeNull();
    expect(out.body).toEqual({ decision: "block", reason: "go on" });
  });

  test("a subagent stop is not covered", async () => {
    const out = await handle(claude, subagentStop(), new Pipeline().use(throwing), strict);
    expect(out.unanswered).toBeNull();
  });
});

describe("without strict nothing changes", () => {
  for (const [name, raw] of GATES) {
    test(`${name}: a pipeline that throws is answered {}`, async () => {
      const out = await handle(claude, raw(), new Rejecting());
      expect(out.reply).toEqual({});
      expect(out.body).toEqual({});
      expect(out.unanswered).toBeNull();
    });

    test(`${name}: a budget that ends is answered {}`, async () => {
      const gate = held();
      const out = await handle(claude, raw(), new Pipeline().use(gate.layer, { timeoutMs: LONG_MS }), { budgetMs: SHORT_MS });
      gate.release();
      expect(out.budgetExhausted).toBe(true);
      expect(out.body).toEqual({});
      expect(out.unanswered).toBeNull();
    });

    test(`${name}: a layer that throws is skipped`, async () => {
      const faults: string[] = [];
      const pipeline = new Pipeline({ onFault: (message) => void faults.push(message) }).use(throwing, contextBelow);
      const out = await handle(claude, raw(), pipeline);
      expect(out.reply).toEqual({ context: LAYER_CONTEXT });
      expect(faults).toEqual([`middleware throwing failed: ${LAYER_ERROR}; skipped`]);
    });
  }

  test("an event with no tool is answered by the pipeline alone", async () => {
    const out = await handle(claude, withoutTool(), new Pipeline());
    expect(out.reply).toEqual({});
    expect(out.body).toEqual({});
  });

  test("an event that is not decoded is not reported", async () => {
    const out = await handle(decodeThrows, preTool(), new Pipeline());
    expect(out.unanswered).toBeNull();
    expect(out.body).toEqual({});
  });

  test("a reply that cannot be encoded is answered {} and not reported", async () => {
    const out = await handle(encodeThrows, preTool(), new Pipeline().use(denying));
    expect(out.reply).toEqual({ deny: LAYER_DENY });
    expect(out.body).toEqual({});
    expect(out.unanswered).toBeNull();
  });

  test("a stop check that broke is not reported", async () => {
    const thrown = await handle(claude, stop(), new Rejecting());
    const faulted = await handle(claude, stop(), new Pipeline().use(throwing));
    expect(thrown.unanswered).toBeNull();
    expect(faulted.unanswered).toBeNull();
    expect(faulted.body).toEqual({});
  });

  test("the pipeline still reports no fail-closed deny for layers without their own onFault", () => {
    expect(new Pipeline().use(throwing).failClosed).toBeUndefined();
    expect(new Pipeline().use(throwing, { timeoutMs: SHORT_MS }).failClosed).toBeUndefined();
  });

});

const answeringRaw = (answer: unknown): Middleware => (() => answer) as unknown as Middleware;
const forgetsItsReturn = (async (_ctx, next) => {
  await next();
}) as Middleware;

const NO_REPLIES: readonly (readonly [string, unknown])[] = [
  ["nothing", undefined],
  ["null", null],
  ["a boolean", true],
  ["a text", "allow"],
  ["a list", []],
];

describe("strict: an answer of a layer that is no reply is a fault", () => {
  for (const [name, answer] of NO_REPLIES) {
    test(`a gate layer that answers ${name} is denied`, async () => {
      const faults: string[] = [];
      const pipeline = new Pipeline({ onFault: (message) => void faults.push(message) }).use(answeringRaw(answer), contextBelow);
      const out = await handle(claude, preTool(), pipeline, strict);
      expect(out.reply).toEqual({ deny: STRICT });
      expect(faults).toEqual(["middleware layer 0 returned no reply; denied"]);
    });
  }

  test("PermissionRequest is denied too", async () => {
    const out = await handle(claude, permission(), new Pipeline().use(answeringRaw(undefined)), strict);
    expect(out.reply).toEqual({ deny: STRICT });
  });

  test("a layer that called next and returned nothing is denied", async () => {
    const out = await handle(claude, preTool(), new Pipeline().use(forgetsItsReturn, contextBelow), strict);
    expect(out.reply).toEqual({ deny: STRICT });
  });

  test("a deny from below wins over a layer that returned nothing", async () => {
    const out = await handle(claude, preTool(), new Pipeline().use(forgetsItsReturn, denying), strict);
    expect(out.reply).toEqual({ deny: LAYER_DENY });
  });

  test("the chosen mode of the layer decides: a deny", async () => {
    const out = await handle(claude, preTool(), new Pipeline().use(answeringRaw(undefined), { onFault: { deny: LAYER_DENY } }), strict);
    expect(out.reply).toEqual({ deny: LAYER_DENY });
  });

  test("the chosen mode of the layer decides: skip goes on", async () => {
    const pipeline = new Pipeline().use(answeringRaw(undefined), { onFault: FaultSkip }).use(contextBelow);
    const out = await handle(claude, preTool(), pipeline, strict);
    expect(out.reply).toEqual({ context: LAYER_CONTEXT });
  });

  test("a stop check that returned nothing is reported as a layer fault", async () => {
    const out = await handle(claude, stop(), new Pipeline().use(answeringRaw(undefined)), strict);
    expect(out.unanswered).toBe(UnansweredReason.LayerFault);
    expect(out.body).toEqual({});
  });

  test("a stop check that called next and returned nothing is reported", async () => {
    const out = await handle(claude, stop(), new Pipeline().use(forgetsItsReturn), strict);
    expect(out.unanswered).toBe(UnansweredReason.LayerFault);
  });

  test("an event that is not a gate goes on as before", async () => {
    const out = await handle(claude, postTool(), new Pipeline().use(answeringRaw(undefined), contextBelow), strict);
    expect(out.reply).toEqual({ context: LAYER_CONTEXT });
  });

  test("without strict a layer that answers nothing is passed over", async () => {
    const faults: string[] = [];
    const pipeline = new Pipeline({ onFault: (message) => void faults.push(message) }).use(answeringRaw(undefined), contextBelow);
    const out = await handle(claude, preTool(), pipeline);
    expect(out.reply).toEqual({ context: LAYER_CONTEXT });
    expect(faults).toEqual([]);
  });

  for (const [name, deny] of [["true", true], ["an empty object", {}]] as const) {
    test(`a layer that answers deny as ${name} still gives Claude a deny`, async () => {
      const out = await handle(claude, preTool(), new Pipeline().use(answeringRaw({ deny })), strict);
      expect((out.body as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision).toBe("deny");
    });

    for (const [event, raw] of GATES) {
      test(`${event}: a deny written as ${name} carries the reason of the strict deny`, async () => {
        const out = await handle(claude, raw(), new Pipeline().use(answeringRaw({ deny })), strict);
        expect(out.reply.deny).toEqual(STRICT);
        expect(JSON.stringify(out.body)).toContain(STRICT.reason);
      });
    }

    test(`without strict a deny written as ${name} is left as it is`, async () => {
      const out = await handle(claude, preTool(), new Pipeline().use(answeringRaw({ deny })));
      expect(out.reply.deny).toBe(deny as never);
    });
  }

  test("a deny with a hint and no reason keeps its hint", async () => {
    const out = await handle(claude, preTool(), new Pipeline().use(answeringRaw({ deny: { hint: "use Read" } })), strict);
    expect(out.reply.deny).toEqual({ ...STRICT, hint: "use Read" });
  });

  test("a deny with a reason of its own is not changed", async () => {
    const out = await handle(claude, preTool(), new Pipeline().use(denying), strict);
    expect(out.reply.deny).toBe(LAYER_DENY);
  });
});

/** A pipeline of a harness-hooks version that knows nothing of strict: no mark, and its faults are its own. */
function olderPipeline(runs: { count: number }, failClosed?: Deny): Pipeline {
  return {
    failClosed,
    run: () => {
      runs.count += 1;
      return Promise.resolve({ allow: true });
    },
  } as unknown as Pipeline;
}

describe("strict: a pipeline that cannot report layer faults is not trusted", () => {
  test("every pipeline of this version carries the mark", () => {
    expect(new Pipeline().resolvesFaults).toBe(true);
  });

  for (const [name, raw] of GATES) {
    test(`${name}: an older pipeline is not run and the call is denied`, async () => {
      const runs = { count: 0 };
      const out = await handle(claude, raw(), olderPipeline(runs), strict);
      expect(runs.count).toBe(0);
      expect(out.reply).toEqual({ deny: STRICT });
    });
  }

  test("an older pipeline is not run on a stop, which is reported as a failed pipeline", async () => {
    const runs = { count: 0 };
    const errors: string[] = [];
    const out = await handle(claude, stop(), olderPipeline(runs), { ...strict, onError: (message) => void errors.push(message) });
    expect(runs.count).toBe(0);
    expect(out.unanswered).toBe(UnansweredReason.PipelineFailed);
    expect(errors).toEqual(["pipeline cannot report layer faults, so it was not run (claude)"]);
  });

  test("without strict an older pipeline runs as before", async () => {
    const runs = { count: 0 };
    const out = await handle(claude, preTool(), olderPipeline(runs));
    expect(runs.count).toBe(1);
    expect(out.reply).toEqual({ allow: true });
  });
});
