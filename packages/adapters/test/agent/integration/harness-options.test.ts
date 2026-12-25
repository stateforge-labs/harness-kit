// The special options with the real SDK and a real Claude Code program: what reaches the model, and what the program does with it.
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kind, Pipeline, type Middleware } from "@stateforge-labs/harness-hooks";
import type { AgentOptions } from "../../../src/agent/types.ts";
import type { ClaudeHarnessOptions } from "../../../src/claude/harness-options.ts";
import { secret } from "../../../src/core/secret.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { messagesTextStream, messagesToolUseStream } from "../../../src/testing/index.ts";
import { PROGRAM } from "./program.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";

const OLDER_MODEL = "claude-opus-4-6";
const NEWER_MODEL = "claude-sonnet-5-6";
const BUDGET_BETA = "task-budgets-2026-03-13";
const OVER_THE_SMALLEST_WINDOW = 150_000;
const NO_PROXY_TARGET = "http://127.0.0.1:9";

async function run(model: string, harnessOptions: ClaudeHarnessOptions | undefined) {
  const root = await mkdtemp(join(tmpdir(), "harness-options-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const api = await recordingMessagesApi([messagesToolUseStream("no_such_tool", {}, { input: OVER_THE_SMALLEST_WINDOW }), messagesTextStream("done")]);
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret("sk-ant-not-a-real-key"), baseUrl: api.baseUrl },
    dirs,
    tools: { builtins: "off", mcp: [], settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin", HTTP_PROXY: NO_PROXY_TARGET, HTTPS_PROXY: NO_PROXY_TARGET, NO_PROXY: "127.0.0.1" }, quiet: true },
    binary: { path: PROGRAM, runtime: null },
  };
  let compactions = 0;
  const counting: Middleware = (ctx, next) => {
    if (ctx.event.kind === Kind.PreCompact) compactions += 1;
    return next();
  };
  await using runtime = createRuntime();
  const agent = runtime.agent("claude", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const hooks = { pipeline: new Pipeline().use(counting) };
  const result = await agent.value.start({ instructions: "You count.", prompt: "Count once.", model, maxTurns: 4, hooks, ...(harnessOptions === undefined ? {} : { harnessOptions }) }).settled;
  await api.close();
  await rm(root, { recursive: true, force: true });
  const first = api.requests[0];
  return { result, compactions, thinking: first?.body["thinking"], effort: first?.body["output_config"], budgetBeta: first?.beta.includes(BUDGET_BETA) };
}

describe("the special options in a real Claude Code program, which the SDK brings or AGENT_TEST_CLAUDE_BINARY names", () => {
  test.skipIf(PROGRAM === null)("without them: no token budget, no beta name for one, and no compaction", async () => {
    const out = await run(OLDER_MODEL, undefined);
    expect(out.result).toMatchObject({ ok: true });
    expect(out.effort).not.toHaveProperty("task_budget");
    expect(out.budgetBeta).toBe(false);
    expect(out.compactions).toBe(0);
  });

  test.skipIf(PROGRAM === null)("the token budget goes to the model with its beta name, and thinking off reaches an older model", async () => {
    const out = await run(OLDER_MODEL, { thinking: "off", task_budget_tokens: 50_000 });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.thinking).toEqual({ type: "disabled" });
    expect(out.effort).toMatchObject({ task_budget: { type: "tokens", total: 50_000 } });
    expect(out.budgetBeta).toBe(true);
  });

  test.skipIf(PROGRAM === null)("thinking off does not reach a newer model: the program keeps adaptive thinking", async () => {
    const out = await run(NEWER_MODEL, { thinking: "off" });
    expect(out.thinking).toMatchObject({ type: "adaptive" });
  });

  test.skipIf(PROGRAM === null)("the smallest compaction window makes the program compact", async () => {
    const out = await run(OLDER_MODEL, { compact_at_tokens: 100_000 });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.compactions).toBeGreaterThan(0);
  });
});
