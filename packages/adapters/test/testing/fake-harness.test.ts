import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Pipeline } from "@stateforge-labs/harness-hooks";
import type { AgentOptions, AgentStart, StoreEntry, StoreKey, TranscriptStore } from "../../src/agent/types.ts";
import { TOOLS_OFF } from "../../src/core/policy.ts";
import { secret } from "../../src/core/secret.ts";
import { asSessionId, type SessionId } from "../../src/core/session.ts";
import { createRuntime } from "../../src/runtime/index.ts";
import { driverContract, fakeFs, fakeHarness, type FakeHarness } from "../../src/testing/index.ts";

const OPTIONS: AgentOptions = {
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" },
  tools: TOOLS_OFF,
  env: { kind: "closed", set: { PATH: "/usr/bin" } },
};

const START: AgentStart = { instructions: "repeat", prompt: "hello there", maxTurns: 1 };

function runtimeOf(harness: FakeHarness) {
  return createRuntime<"parrot">({ drivers: { parrot: harness.driver }, source: {}, fs: fakeFs({ dirs: Object.values(OPTIONS.dirs) }) });
}

async function ran(harness: FakeHarness, start: Partial<AgentStart>) {
  await using runtime = runtimeOf(harness);
  const agent = runtime.agent("parrot", OPTIONS);
  if (!agent.ok) {
    return agent;
  }
  const run = agent.value.start({ ...START, ...start });
  return await run.settled;
}

function store(): TranscriptStore & { readonly kept: Map<string, StoreEntry[]> } {
  const kept = new Map<string, StoreEntry[]>();
  const named = (key: StoreKey): string => `${key.projectKey}/${key.sessionId}`;
  return {
    kept,
    append: async (key, entries) => {
      kept.set(named(key), [...(kept.get(named(key)) ?? []), ...entries]);
    },
    load: async (key) => kept.get(named(key)) ?? null,
    listSubkeys: async () => [],
  };
}

describe("the parrot, a fourth harness", () => {
  test("is a whole driver that passes the driver contract", () => {
    const key = `sk-parrot-${randomUUID()}`;
    const fixtures = { credentials: [{ mode: "api-key", key: secret(key) }], request: { instructions: "repeat", input: "hello" }, sentinels: [key] } as const;
    expect(driverContract<"parrot">(fakeHarness().driver, fixtures).filter((check) => !check.ok)).toEqual([]);
  });

  test("takes its one special option, one to nine", async () => {
    for (const feathers of [1, 9]) {
      const harness = fakeHarness();
      expect(await ran(harness, { harnessOptions: { feather_count: feathers } })).toMatchObject({ ok: true });
      expect(harness.starts.map((input) => input.start.harnessOptions)).toEqual([{ feather_count: feathers }]);
    }
  });

  const BAD = [
    ["too few feathers", { feather_count: 0 }, "harnessOptions.feather_count"],
    ["too many feathers", { feather_count: 10 }, "harnessOptions.feather_count"],
    ["the option of another harness", { compact_at_tokens: 100_000 }, "harnessOptions.compact_at_tokens"],
  ] as const;

  for (const [name, harnessOptions, field] of BAD) {
    test(`refuses ${name} before the engine starts`, async () => {
      const harness = fakeHarness();
      expect(await ran(harness, { harnessOptions })).toMatchObject({ ok: false, failure: { kind: "invalid-config", field } });
      expect(harness.starts).toEqual([]);
    });
  }

  test("refuses a run with hooks before the engine starts, because it declares none", async () => {
    const harness = fakeHarness();
    expect(await ran(harness, { hooks: { pipeline: new Pipeline() } })).toMatchObject({ ok: false, failure: { kind: "unsupported", capability: "pre-tool" } });
    expect(harness.starts).toEqual([]);
  });

  test("keeps sessions as entries of its own shape and resumes them from the store", async () => {
    const sessions = store();
    const first = await ran(fakeHarness(), { store: sessions });
    expect([...sessions.kept.values()]).toEqual([[{ uuid: "squawk-1", json: '{"squawk":"squawk hello there"}' }]]);
    const sessionId = asSessionId("parrot-session-1") as SessionId;
    expect(first).toMatchObject({ ok: true, value: { sessionId } });
    expect(await ran(fakeHarness(), { store: sessions, resume: { sessionId } })).toMatchObject({ ok: true, value: { sessionId } });
  });

  test("has no plan account", () => {
    expect(fakeHarness().driver.agentFacts?.accounts).toEqual([{ provider: "parrot", kind: "key" }]);
  });
});
