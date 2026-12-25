import { describe, expect, test } from "bun:test";
import type { AgentOptions, AgentStart } from "../../../src/agent/types.ts";
import { claudeSdkEngine } from "../../../src/claude/engines/sdk.ts";
import { TOOLS_OFF } from "../../../src/core/policy.ts";
import { secret } from "../../../src/core/secret.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { claudeMessages, fakeClaudeQuery, fakeFs, fakeHarness } from "../../../src/testing/index.ts";

const OPTIONS: AgentOptions = {
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" },
  tools: TOOLS_OFF,
  env: { kind: "closed", set: { PATH: "/usr/bin" } },
};

const START: AgentStart = { instructions: "i", prompt: "p", maxTurns: 1 };
const fs = () => fakeFs({ dirs: Object.values(OPTIONS.dirs) });

async function claude(limits: unknown) {
  const query = fakeClaudeQuery([claudeMessages.init(), claudeMessages.assistantText("ok"), claudeMessages.resultSuccess("ok")]);
  await using runtime = createRuntime({ source: {}, fs: fs(), agentEngines: { claude: claudeSdkEngine({ query }) } });
  const agent = runtime.agent("claude", OPTIONS);
  if (!agent.ok) throw new Error(agent.failure.message);
  const result = await agent.value.start({ ...START, ...(limits === undefined ? {} : { limits: limits as NonNullable<AgentStart["limits"]> }) }).settled;
  return { result, calls: query.calls, cell: agent.value.capabilities["max-budget"] };
}

describe("the spending budget of a run", () => {
  test("reaches the program as it is given", async () => {
    const out = await claude({ maxBudgetUsd: 0.25 });
    expect(out.calls.map((call) => call.maxBudgetUsd)).toEqual([0.25]);
    expect(out.cell).toMatchObject({ state: "unmeasured" });
  });

  test("is left out when none is given", async () => {
    const out = await claude(undefined);
    expect(Object.hasOwn(out.calls[0] as object, "maxBudgetUsd")).toBe(false);
  });

  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
    test(`${String(bad)} is refused before the program starts`, async () => {
      const out = await claude({ maxBudgetUsd: bad });
      expect(out.result).toMatchObject({ ok: false, failure: { kind: "invalid-config", field: "limits.maxBudgetUsd" } });
      expect(out.calls).toEqual([]);
    });
  }

  test("is refused by a harness that has none, before its engine starts", async () => {
    const harness = fakeHarness();
    await using runtime = createRuntime<"parrot">({ drivers: { parrot: harness.driver }, source: {}, fs: fs() });
    const agent = runtime.agent("parrot", OPTIONS);
    if (!agent.ok) throw new Error(agent.failure.message);
    const result = await agent.value.start({ ...START, limits: { maxBudgetUsd: 1 } }).settled;
    expect(result).toMatchObject({ ok: false, failure: { kind: "unsupported", capability: "max-budget" } });
    expect(harness.starts).toEqual([]);
  });
});
