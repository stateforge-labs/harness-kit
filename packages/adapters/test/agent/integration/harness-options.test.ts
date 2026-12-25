// The special options with the real SDK and a real Claude Code program: what the program does with them.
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

const MODEL = "claude-opus-4-6";
const OVER_THE_SMALLEST_WINDOW = 150_000;
const NO_PROXY_TARGET = "http://127.0.0.1:9";

async function run(harnessOptions: ClaudeHarnessOptions | undefined) {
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
  const result = await agent.value.start({ instructions: "You count.", prompt: "Count once.", model: MODEL, maxTurns: 4, hooks, ...(harnessOptions === undefined ? {} : { harnessOptions }) }).settled;
  await api.close();
  await rm(root, { recursive: true, force: true });
  return { result, compactions };
}

describe("the special options in a real Claude Code program, which the SDK brings or AGENT_TEST_CLAUDE_BINARY names", () => {
  test.skipIf(PROGRAM === null)("without them the program does not compact", async () => {
    const out = await run(undefined);
    expect(out.result).toMatchObject({ ok: true });
    expect(out.compactions).toBe(0);
  });

  test.skipIf(PROGRAM === null)("the smallest compaction window makes the program compact", async () => {
    const out = await run({ compact_at_tokens: 100_000 });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.compactions).toBeGreaterThan(0);
  });
});
