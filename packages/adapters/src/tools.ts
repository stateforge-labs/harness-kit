import { Harness, type HarnessId } from "@stateforge-labs/harness-hooks";
import { ANTIGRAVITY_TOOLS } from "./antigravity/tools.ts";
import { CLAUDE_TOOLS } from "./claude/tools.ts";
import { CODEX_TOOLS } from "./codex/tools.ts";
import type { ToolClass } from "./constants.ts";
import type { ToolFacts } from "./core/harness-facts.ts";
import type { Row } from "./core/rows.ts";
import { OPENCODE_TOOLS } from "./opencode/tools.ts";

const FACTS: Readonly<Record<HarnessId, ToolFacts>> = {
  [Harness.Claude]: CLAUDE_TOOLS,
  [Harness.Codex]: CODEX_TOOLS,
  [Harness.OpenCode]: OPENCODE_TOOLS,
  [Harness.Antigravity]: ANTIGRAVITY_TOOLS,
};

export function toolClass(harness: HarnessId, name: string): ToolClass {
  return FACTS[harness].classOf(name);
}

export function toolTarget(harness: HarnessId, name: string, input: Row): string | null {
  return FACTS[harness].targetOf(input);
}
