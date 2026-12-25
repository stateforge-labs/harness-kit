import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { CLAUDE_DRIVER } from "../../../src/claude/driver.ts";
import { claudeSdkEngine } from "../../../src/claude/engines/sdk.ts";
import { TOOLS_OFF } from "../../../src/core/policy.ts";
import { secret } from "../../../src/core/secret.ts";
import { builtinDrivers } from "../../../src/drivers.ts";
import type { AgentOptions, AgentStart } from "../../../src/agent/types.ts";
import type { HarnessDriver } from "../../../src/driver/port.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { claudeMessages, driverContract, fakeClaudeQuery, fakeFs, type ContractFixtures } from "../../../src/testing/index.ts";

const OPTIONS: AgentOptions = {
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" },
  tools: TOOLS_OFF,
  env: { kind: "closed", set: { PATH: "/usr/bin" } },
};

const SPECIAL_KEYS = ["settings", "settingsDelivery", "thinking", "taskBudget"] as const;

async function run(harnessOptions: unknown, driver: HarnessDriver<"claude"> = CLAUDE_DRIVER) {
  const query = fakeClaudeQuery([claudeMessages.init(), claudeMessages.assistantText("ok"), claudeMessages.resultSuccess("ok")]);
  const wired = { ...driver, run: { ...driver.run, agent: claudeSdkEngine({ query }) } };
  await using runtime = createRuntime({ drivers: { claude: wired }, source: {}, fs: fakeFs({ dirs: Object.values(OPTIONS.dirs) }) });
  const agent = runtime.agent("claude", OPTIONS);
  if (!agent.ok) throw new Error(agent.failure.message);
  const start: AgentStart = { instructions: "i", prompt: "p", maxTurns: 1, ...(harnessOptions === undefined ? {} : { harnessOptions }) };
  const result = await agent.value.start(start).settled;
  return { result, calls: query.calls };
}

const withoutSchema: HarnessDriver<"claude"> = { ...CLAUDE_DRIVER, harnessOptions: undefined };

const BAD: readonly (readonly [string, unknown, string])[] = [
  ["a compaction window the program would drop", { compact_at_tokens: 99_999 }, "harnessOptions.compact_at_tokens"],
  ["a fraction", { task_budget_tokens: 1.5 }, "harnessOptions.task_budget_tokens"],
  ["an unknown word for thinking", { thinking: "on" }, "harnessOptions.thinking"],
  ["a member the schema does not know", { env: { A: "b" } }, "harnessOptions.env"],
  ["no object at all", 5, "harnessOptions"],
  ["null", null, "harnessOptions"],
  [
    "a member that throws when read",
    Object.defineProperty({}, "thinking", { enumerable: true, get: () => { throw new Error("read"); } }),
    "harnessOptions",
  ],
];

describe("the special options of a Claude run", () => {
  test("each of the three reaches the query", async () => {
    const out = await run({ compact_at_tokens: 100_000, thinking: "off", task_budget_tokens: 50_000 });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.calls.map((call) => [call.settings, call.settingsDelivery, call.thinking, call.taskBudget])).toEqual([
      [{ autoCompactWindow: 100_000 }, "initialize", { type: "disabled" }, { total: 50_000 }],
    ]);
  });

  test("adaptive thinking is passed as the program names it", async () => {
    const out = await run({ thinking: "adaptive" });
    expect(out.calls.map((call) => call.thinking)).toEqual([{ type: "adaptive" }]);
  });

  for (const [name, value] of [["no options", undefined], ["empty options", {}]] as const) {
    test(`${name}: the query carries none of them`, async () => {
      const out = await run(value);
      expect(out.result).toMatchObject({ ok: true });
      expect(SPECIAL_KEYS.filter((key) => Object.hasOwn(out.calls[0] as object, key))).toEqual([]);
    });
  }

  for (const [name, value, field] of BAD) {
    test(`${name} is refused as ${field} and no query is made`, async () => {
      const out = await run(value);
      expect(out.result).toMatchObject({ ok: false, failure: { kind: "invalid-config", field } });
      expect(out.calls).toEqual([]);
    });
  }

  test("a driver without a schema takes empty options and no others", async () => {
    expect((await run({}, withoutSchema)).result).toMatchObject({ ok: true });
    const refused = await run({ thinking: "off" }, withoutSchema);
    expect(refused.result).toMatchObject({ ok: false, failure: { kind: "invalid-config", field: "harnessOptions" } });
    expect(refused.calls).toEqual([]);
  });
});

const FIXTURES: ContractFixtures<"claude"> = { credentials: [{ mode: "api-key", key: secret("sk-placeholder") }], request: { instructions: "i", input: "p" }, sentinels: ["sk-placeholder"] };

function contractOf(schema: z.ZodType) {
  return driverContract({ ...CLAUDE_DRIVER, harnessOptions: { schema } }, FIXTURES).find((check) => check.name === "harness-options");
}

const FORBIDDEN = [
  "address", "url", "base_url", "baseURL", "key", "api_key", "apiKey", "token", "auth_token", "env", "headers", "tools", "allowed_tools",
  "mcp", "mcpServers", "hooks", "settings", "permission", "permission_mode", "system_prompt", "systemPrompt", "append_system_prompt",
  "cwd", "executable", "arguments", "extra_args",
];

const TOO_OPEN: readonly (readonly [string, z.ZodType])[] = [
  ["an object that is not strict", z.object({ level: z.int() })],
  ["a record", z.strictObject({ more: z.record(z.string(), z.string()) })],
  ["a member that takes anything", z.strictObject({ more: z.unknown() })],
  ["a list of loose objects", z.strictObject({ more: z.array(z.looseObject({ level: z.int() })) })],
  ["no object at the top", z.string()],
];

describe("no special option may open the run", () => {
  test("every built-in driver passes the check", () => {
    for (const driver of Object.values(builtinDrivers())) {
      const failed = driverContract(driver as HarnessDriver<string>, { credentials: [], request: FIXTURES.request, sentinels: [] }).filter((check) => check.name === "harness-options" && !check.ok);
      expect(failed).toEqual([]);
    }
  });

  for (const name of FORBIDDEN) {
    test(`a member named ${name} fails the contract, at the top and deep inside`, () => {
      expect(contractOf(z.strictObject({ [name]: z.string().optional() }))?.ok).toBe(false);
      expect(contractOf(z.strictObject({ a: z.array(z.strictObject({ b: z.union([z.int(), z.strictObject({ [name]: z.int() })]) })) }))?.ok).toBe(false);
    });
  }

  test("counts of tokens are not a token", () => {
    expect(contractOf(z.strictObject({ max_output_tokens: z.int(), monkey_mode: z.boolean() }))?.ok).toBe(true);
  });

  for (const [name, schema] of TOO_OPEN) {
    test(`${name} fails the contract`, () => {
      expect(contractOf(schema)?.ok).toBe(false);
    });
  }
});
