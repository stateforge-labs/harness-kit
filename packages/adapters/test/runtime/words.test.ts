import { describe, expect, test } from "bun:test";
import { CLAUDE_DRIVER } from "../../src/claude/driver.ts";
import { TOOLS_OFF } from "../../src/core/policy.ts";
import { secret } from "../../src/core/secret.ts";
import type { AgentOptions } from "../../src/agent/types.ts";
import { createRuntime } from "../../src/runtime/index.ts";
import { fakeAgentEngine } from "../../src/testing/index.ts";
import { fakeDriver } from "../support/fake-driver.ts";

const OPTIONS: AgentOptions = {
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" },
  tools: TOOLS_OFF,
  env: { kind: "closed", set: { PATH: "/usr/bin" } },
};

describe("the words of a harness", () => {
  test("agent() takes the word and every alias of a driver", async () => {
    await using runtime = createRuntime({ source: {}, agentEngines: { claude: fakeAgentEngine("claude", []) } });
    for (const word of ["claude", "claude-agent-sdk"]) {
      expect(runtime.agent(word, OPTIONS)).toMatchObject({ ok: true });
    }
    expect(runtime.agent("claude-agent", OPTIONS)).toMatchObject({ ok: false, failure: { kind: "unknown-harness", id: "claude-agent" } });
  });

  const CLASHES = [
    ["two drivers declare one word", { one: { ...fakeDriver(), word: "parrot" }, two: { ...fakeDriver(), also: ["parrot"] } }, "parrot"],
    ["a driver declares the key of another", { claude: CLAUDE_DRIVER, parrot: { ...fakeDriver(), also: ["claude"] } }, "claude"],
    ["one driver stands under two keys", { claude: CLAUDE_DRIVER, again: CLAUDE_DRIVER }, "claude-agent-sdk"],
  ] as const;

  for (const [name, drivers, word] of CLASHES) {
    test(`${name}: the runtime is refused as invalid-config and names the word`, async () => {
      await using runtime = createRuntime<string>({ drivers: drivers as never, source: {} });
      const failure = { kind: "invalid-config", field: "drivers", message: expect.stringContaining(word) };
      expect(runtime.agent(word, OPTIONS)).toMatchObject({ ok: false, failure });
      expect(await runtime.headless(word, { credential: { mode: "api-key", key: secret("k") } }).run({ instructions: "i", input: "p" })).toMatchObject({ ok: false, failure });
    });
  }

  test("two drivers that declare no word do not clash", async () => {
    await using runtime = createRuntime<string>({ drivers: { one: fakeDriver(), two: fakeDriver() } as never, source: {} });
    expect(runtime.driver("two")).not.toBeNull();
  });
});
