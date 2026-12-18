import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixturesDir } from "./fixtures-dir.ts";
import { AdmissionMode, createHookHandler } from "../src/endpoint/index.ts";
import { adapters, Pipeline, handle, type HarnessAdapter, type Middleware } from "../src/index.ts";

const BUDGET_MS = 50;
const SLOW_MS = 300;
const LATE_LAYER_MS = 20_000;
const LAYER_CEILING_MS = 12_000;
const FAST_MS = 1000;
const BUDGET_DENY = "answered without the pipeline";
const MAX_BODY = 10000;
const SLOW_CONTEXT = "slow layer finished";

const adapter = (id: string): HarnessAdapter => {
  const a = adapters.get(id);
  if (!a) throw new Error(`no adapter ${id}`);
  return a;
};

const load = (harness: string, event: string, name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(fixturesDir, harness, event, `${name}.json`), "utf8"));

const sleeper = (ms: number, context: string): Middleware => async () => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  return { context };
};

const writeRaw = () => load("claude", "PreToolUse", "01-write");
const worktreeRaw = () => load("claude", "WorktreeCreate", "01-base");

describe("the hook time budget", () => {
  test("a pipeline that outlives the budget is answered {} quickly, with budgetExhausted set and one onError", async () => {
    const errors: string[] = [];
    const pipeline = new Pipeline({ onFault: () => {} }).use(sleeper(LATE_LAYER_MS, SLOW_CONTEXT));
    const started = performance.now();
    const out = await handle(adapter("claude"), writeRaw(), pipeline, { budgetMs: BUDGET_MS, onError: (message) => void errors.push(message) });
    expect(performance.now() - started).toBeLessThan(LAYER_CEILING_MS);
    expect(out.body).toEqual({});
    expect(out.budgetExhausted).toBe(true);
    expect(out.reply).toEqual({});
    expect(errors).toEqual([`hook budget of ${BUDGET_MS} ms exhausted (claude)`]);
  });

  test("a fail-closed pipeline answers its deny when the budget runs out", async () => {
    const pipeline = new Pipeline({ onFault: () => {} }).use(sleeper(SLOW_MS, SLOW_CONTEXT), { onFault: { deny: { reason: BUDGET_DENY } } });
    const out = await handle(adapter("claude"), writeRaw(), pipeline, { budgetMs: BUDGET_MS });
    expect(out.budgetExhausted).toBe(true);
    expect(out.reply.deny).toEqual({ reason: BUDGET_DENY });
    expect((out.body as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("a worktree-create event is exempt from the budget", async () => {
    const pipeline = new Pipeline({ onFault: () => {} }).use(sleeper(BUDGET_MS * 2, SLOW_CONTEXT));
    const out = await handle(adapter("claude"), worktreeRaw(), pipeline, { budgetMs: BUDGET_MS });
    expect(out.budgetExhausted).toBe(false);
    expect(out.reply.context).toBe(SLOW_CONTEXT);
  });

  test("a fast pipeline is unaffected by the budget", async () => {
    const errors: string[] = [];
    const pipeline = new Pipeline({ onFault: () => {} }).use(sleeper(0, SLOW_CONTEXT));
    const out = await handle(adapter("claude"), writeRaw(), pipeline, { budgetMs: FAST_MS, onError: (message) => void errors.push(message) });
    expect(out.budgetExhausted).toBe(false);
    expect(out.reply.context).toBe(SLOW_CONTEXT);
    expect(errors).toEqual([]);
  });

  test("no budget, or a budget of 0, lets a slow pipeline finish", async () => {
    for (const budgetMs of [undefined, 0]) {
      const pipeline = new Pipeline({ onFault: () => {} }).use(sleeper(BUDGET_MS, SLOW_CONTEXT));
      const out = await handle(adapter("claude"), writeRaw(), pipeline, { budgetMs });
      expect(out.budgetExhausted).toBe(false);
      expect(out.reply.context).toBe(SLOW_CONTEXT);
    }
  });

  test("createHookHandler refuses a budget that is not a whole number of at least 0", () => {
    const base = { adapters, pipeline: new Pipeline(), admission: { mode: AdmissionMode.Loopback }, maxBodyBytes: MAX_BODY };
    for (const budgetMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createHookHandler({ ...base, budgetMs })).toThrow(TypeError);
    }
    expect(() => createHookHandler({ ...base, budgetMs: 0 })).not.toThrow();
  });
});
