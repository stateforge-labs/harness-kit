import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_DRIVER } from "../../src/claude/driver.ts";
import { CLAUDE_FACTS } from "../../src/claude/facts.ts";
import { HookPoint } from "../../src/agent/constants.ts";
import { unmeasuredSupport } from "../../src/core/capability.ts";
import type { BrokenHooks } from "../../src/core/declared.ts";
import { CLAUDE_MEASUREMENTS } from "../../src/claude/measurements.ts";
import { CapabilityName, cell, supported } from "../../src/core/capability.ts";
import { measurementOf } from "../../src/core/measurement.ts";
import { declarationFrom } from "../../src/declaration/build.ts";
import { PlanTerm } from "../../src/core/declared.ts";
import { declarationDigest, declarationOf, harnessDeclarations } from "../../src/declaration/index.ts";
import { canonicalDigest } from "../../src/declaration/digest.ts";
import { builtinDrivers } from "../../src/drivers.ts";
import { reachable } from "../support/module-graph.ts";

const pkg = join(import.meta.dir, "..", "..");
const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { peerDependencies: Record<string, string> };

const CLAUDE = {
  version: 1,
  harness: { word: "claude-agent-sdk", also: ["claude"], program: "0.3.358" },
  options: { effort: ["low", "medium", "high", "xhigh", "max"], max_turns: true, output_schema: true, resume: true, max_budget: true },
  harness_options: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      compact_at_tokens: { type: "integer", minimum: 100000, maximum: Number.MAX_SAFE_INTEGER },
    },
    additionalProperties: false,
  },
  accounts: [
    { provider: "anthropic", kind: "key" },
    { provider: "anthropic", kind: "plan" },
  ],
  protocols: ["anthropic-messages"],
  abilities: { hooks: { before_tool: "refuses", stop: "run-fails" }, resume: true, usage: true, structured_output: true },
};

const OPENCODE = {
  version: 1,
  harness: { word: "opencode", also: [], program: "2.5.1" },
  options: { effort: ["low", "medium", "high", "xhigh", "max"], max_turns: true, output_schema: true, resume: true, max_budget: false },
  harness_options: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {}, additionalProperties: false },
  accounts: [{ provider: "anthropic", kind: "key" }],
  protocols: ["anthropic-messages"],
  abilities: { hooks: { before_tool: "refuses", stop: "run-fails" }, resume: true, usage: true, structured_output: true },
};

const ANTIGRAVITY = {
  version: 1,
  harness: { word: "antigravity", also: ["agy"], program: "1.6.5" },
  options: { effort: ["low", "medium", "high", "xhigh"], max_turns: true, output_schema: true, resume: true, max_budget: false },
  harness_options: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      agent: { type: "string", minLength: 1 },
      disable_slash_commands: { type: "boolean" },
    },
    additionalProperties: false,
  },
  accounts: [
    { provider: "google", kind: "key" },
    { provider: "google", kind: "plan" },
  ],
  protocols: ["google-gemini"],
  abilities: { hooks: { before_tool: "refuses", stop: "run-fails" }, resume: true, usage: true, structured_output: true },
};

describe("the declaration", () => {
  test("lists the three harnesses with an agent engine", () => {
    expect(harnessDeclarations()).toEqual([CLAUDE, OPENCODE, ANTIGRAVITY] as never);
  });

  test("names the version of the maker's package that the manifest pins", () => {
    expect(harnessDeclarations()[0]?.harness.program).toBe(manifest.peerDependencies["@anthropic-ai/claude-agent-sdk"] as string);
  });

  test("has one declaration for each built-in driver with facts for an agent engine, under the words of that driver", () => {
    const withFacts = Object.values(builtinDrivers()).filter((driver) => driver.agentFacts !== undefined);
    expect(harnessDeclarations().map(({ harness }) => [harness.word, harness.also])).toEqual(withFacts.map((driver) => [driver.word, driver.also]) as never);
  });

  test("is found by its word and by its alias, and by nothing else", () => {
    expect(declarationOf("claude-agent-sdk")).toBe(harnessDeclarations()[0] ?? null);
    expect(declarationOf("claude")).toBe(harnessDeclarations()[0] ?? null);
    for (const word of ["codex", "Claude", "", "__proto__", "constructor"]) {
      expect(declarationOf(word)).toBeNull();
    }
  });

  test("cannot be changed by a reader", () => {
    const [declaration] = harnessDeclarations();
    expect(() => (declaration?.protocols as string[]).push("other")).toThrow();
    expect(Object.isFrozen(declaration?.harness_options)).toBe(true);
  });

  test("goes over a wire unchanged, with snake_case names", () => {
    expect(JSON.parse(JSON.stringify(harnessDeclarations()))).toEqual(harnessDeclarations() as never);
  });

  test("the digest is the sha256 of the JSON with sorted members and no white space", () => {
    const written = '[{"a":1,"b":[{"c":2,"d":3}]}]';
    expect(canonicalDigest([{ b: [{ d: 3, c: 2 }], a: 1 }])).toBe(createHash("sha256").update(written).digest("hex"));
    expect(declarationDigest()).toBe(canonicalDigest(harnessDeclarations()));
    expect(harnessDeclarations().map((one) => one.harness.word)).toEqual(["claude-agent-sdk", "opencode", "antigravity"]);
    expect(declarationDigest()).not.toBe(canonicalDigest([{ ...CLAUDE, protocols: [] }]));
  });

  test("the plan account comes with its two terms on the driver, which the wire form does not carry", () => {
    expect(CLAUDE_DRIVER.agentFacts?.planTerms).toEqual([PlanTerm.OwnerOnly, PlanTerm.UnmodifiedProgramOnly]);
    expect(builtinDrivers().codex.agentFacts).toBeUndefined();
    expect(builtinDrivers().opencode.agentFacts?.planTerms).toBeUndefined();
  });
});

function hooksDeclared(brokenHooks: BrokenHooks | undefined, over: Partial<typeof CLAUDE_FACTS> = {}) {
  return declarationFrom({ ...CLAUDE_FACTS, ...over, agentFacts: { ...CLAUDE_FACTS.agentFacts!, brokenHooks } })?.abilities.hooks;
}

describe("what a broken hook does is declared only when the driver states it", () => {
  test("a driver that states nothing declares nothing, whatever its hooks are", () => {
    expect(hooksDeclared(undefined)).toEqual({});
  });

  test("each point is copied as stated", () => {
    expect(hooksDeclared({ before_tool: "refuses" })).toEqual({ before_tool: "refuses" });
    expect(hooksDeclared({ stop: "run-fails" })).toEqual({ stop: "run-fails" });
  });

  test("a statement for a point whose hooks are not usable is not copied", () => {
    const hooks = { ...CLAUDE_FACTS.hooks!, [HookPoint.PreTool]: unmeasuredSupport("does it run?") };
    expect(hooksDeclared({ before_tool: "refuses", stop: "run-fails" }, { hooks })).toEqual({ stop: "run-fails" });
  });
});

describe("an ability is there only with a dated measurement", () => {
  const cells = CLAUDE_FACTS.capabilities;
  const unmeasured = (name: CapabilityName) => ({ ...cells, [name]: cell(cells[name].cli, supported) });

  test("a cell that says supported without one gives nothing", () => {
    expect(declarationFrom({ ...CLAUDE_FACTS, capabilities: unmeasured(CapabilityName.Resume) })?.options.resume).toBe(false);
    expect(declarationFrom({ ...CLAUDE_FACTS, capabilities: unmeasured(CapabilityName.Effort) })?.options.effort).toEqual([]);
    expect(hooksDeclared({ before_tool: "refuses" }, { hooks: { ...CLAUDE_FACTS.hooks!, [HookPoint.PreTool]: supported } })).toEqual({});
  });

  test("the effort words are those the measurement saw arrive", () => {
    const arrived = measurementOf(CLAUDE_MEASUREMENTS, "effort")?.words ?? [];
    expect(arrived).not.toEqual([]);
    expect(declarationFrom(CLAUDE_FACTS)?.options.effort).toEqual(arrived);
  });
});

const LOADABLE = new Set(["zod", "node:buffer", "node:crypto", "node:os", "node:path"]);
const RUNS_SOMETHING = ["engine/", "driver/", "runtime/", "claude/engines/", "claude/hooks/", "codex/engines/", "opencode/engines/", "antigravity/engines/", "antigravity/hooks/", "drivers.ts"];

describe("loading the declaration loads nothing that runs", () => {
  const { files, bare } = reachable(["declaration/index.ts"], { loadedOnly: true });

  test("no maker's package, no child process and no package that would bring one", () => {
    expect(files.has("claude/facts.ts")).toBe(true);
    expect([...bare].filter((spec) => !LOADABLE.has(spec))).toEqual([]);
  });

  test("no engine, driver or hook wiring", () => {
    expect([...files].filter((file) => RUNS_SOMETHING.some((part) => file.startsWith(part)))).toEqual([]);
  });
});
