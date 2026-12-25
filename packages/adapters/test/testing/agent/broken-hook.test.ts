// The broken-hook check of the contract against engines that lie about what a broken hook does.
import { describe, expect, test } from "bun:test";
import { CLAUDE_DRIVER } from "../../../src/claude/driver.ts";
import type { DriverFacts } from "../../../src/driver/port.ts";
import { agentContract, AgentContractCheck, type AgentContractBroken, type FakeAgentScript } from "../../../src/testing/index.ts";
import { fail } from "../../../src/core/result.ts";
import { brokenCallEvents, denyEvents, normalEvents, subjectOf, tracked } from "./support/subjects.ts";

const HOOK_BROKEN_STOP = fail({ kind: "hook-broken" as const, message: "broken", point: "stop" as const });

const scripted = (script: FakeAgentScript): ReturnType<typeof tracked>["runtime"] => tracked(() => [script], new Set()).runtime;

function broken(beforeTool: FakeAgentScript, reached: number, stop: FakeAgentScript): AgentContractBroken {
  return { beforeTool: { runtime: scripted(beforeTool), reached: () => reached }, stop: { runtime: scripted(stop) } };
}

const REFUSED: FakeAgentScript = { events: brokenCallEvents() };
const STOPPED: FakeAgentScript = { events: [], result: HOOK_BROKEN_STOP };

async function checked(driver: DriverFacts<string> | undefined, scenarios: AgentContractBroken | undefined) {
  const subject = { ...subjectOf(), driver, ...(scenarios === undefined ? {} : { broken: scenarios }) };
  return (await agentContract(subject)).find((check) => check.name === AgentContractCheck.BrokenHook);
}

const SILENT: DriverFacts<string> = { ...CLAUDE_DRIVER, agentFacts: { ...CLAUDE_DRIVER.agentFacts!, brokenHooks: undefined } };
const ONLY_STOP: DriverFacts<string> = { ...CLAUDE_DRIVER, agentFacts: { ...CLAUDE_DRIVER.agentFacts!, brokenHooks: { stop: "run-fails" } } };

describe("the broken-hook check", () => {
  test("passes an engine that does what its driver states", async () => {
    expect(await checked(CLAUDE_DRIVER, broken(REFUSED, 0, STOPPED))).toMatchObject({ ok: true });
  });

  test("passes a driver that states nothing, with no scenario", async () => {
    expect(await checked(SILENT, undefined)).toMatchObject({ ok: true });
  });

  test("asks only for the points the driver states", async () => {
    expect(await checked(ONLY_STOP, { stop: { runtime: scripted(STOPPED) } })).toMatchObject({ ok: true });
  });

  test("fails when the driver states a point and no scenario proves it", async () => {
    const check = await checked(CLAUDE_DRIVER, undefined);
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("beforeTool");
    expect(check?.detail).toContain("stop");
  });

  test("fails without the facts of the driver", async () => {
    expect(await checked(undefined, broken(REFUSED, 0, STOPPED))).toMatchObject({ ok: false });
  });

  const LIES: readonly (readonly [string, AgentContractBroken])[] = [
    ["the call is not reported as refused", broken({ events: normalEvents() }, 0, STOPPED)],
    ["the refusal has another reason", broken({ events: denyEvents() }, 0, STOPPED)],
    ["the call is reported as refused and goes on", broken(REFUSED, 1, STOPPED)],
    ["the run ends ok after a broken stop check", broken(REFUSED, 0, { events: normalEvents() })],
    ["the run fails as something else", broken(REFUSED, 0, { events: [], result: fail({ kind: "no-output" as const, message: "none" }) })],
  ];

  for (const [name, scenarios] of LIES) {
    test(`fails an engine that lies: ${name}`, async () => {
      expect(await checked(CLAUDE_DRIVER, scenarios)).toMatchObject({ ok: false });
    });
  }
});
