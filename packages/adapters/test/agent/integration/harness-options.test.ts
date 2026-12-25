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
const ID_SUFFIX = "000000000000000000000001";

/** The stream as the answer number `n` of a model: the program counts turns by message and tool call ids. */
function numbered(n: number, stream: readonly unknown[]): readonly unknown[] {
  return JSON.parse(JSON.stringify(stream).replaceAll(ID_SUFFIX, `${n}${ID_SUFFIX}`)) as readonly unknown[];
}

async function run(harnessOptions: ClaudeHarnessOptions | undefined) {
  const root = await mkdtemp(join(tmpdir(), "harness-options-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  // Three calls of a tool that does not exist: the program compacts only a transcript that has enough turns to sum up.
  const overflowing = messagesToolUseStream("no_such_tool", {}, { input: OVER_THE_SMALLEST_WINDOW });
  const api = await recordingMessagesApi([numbered(1, messagesToolUseStream("no_such_tool", {})), numbered(2, messagesToolUseStream("no_such_tool", {})), numbered(3, overflowing), messagesTextStream("done")]);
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
  const started = agent.value.start({ instructions: "You count.", prompt: "Count once.", model: MODEL, maxTurns: 8, hooks, ...(harnessOptions === undefined ? {} : { harnessOptions }) });
  let compacted = 0;
  for await (const event of started.events) if (event.kind === "compacted") compacted += 1;
  const result = await started.settled;
  await api.close();
  await rm(root, { recursive: true, force: true });
  return { result, compactions, compacted };
}

describe("the special options in a real Claude Code program, which the SDK brings or AGENT_TEST_CLAUDE_BINARY names", () => {
  test.skipIf(PROGRAM === null)("without them the program does not compact", async () => {
    const out = await run(undefined);
    expect(out.result).toMatchObject({ ok: true });
    expect([out.compactions, out.compacted]).toEqual([0, 0]);
  });

  test.skipIf(PROGRAM === null)("the smallest compaction window makes the program compact", async () => {
    const out = await run({ compact_at_tokens: 100_000 });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.compactions).toBeGreaterThan(0);
    expect(out.compacted).toBe(out.compactions);
  });
});
