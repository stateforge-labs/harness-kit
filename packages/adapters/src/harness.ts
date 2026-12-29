import { Harness, type HarnessId } from "@stateforge-labs/harness-hooks";
import { ANTIGRAVITY_TRANSCRIPT } from "./antigravity/transcript.ts";
import { CLAUDE_TRANSCRIPT } from "./claude/transcript.ts";
import { CODEX_TRANSCRIPT } from "./codex/transcript.ts";
import { SlashCommand, type LocatorKey } from "./constants.ts";
import type { TranscriptFacts } from "./core/harness-facts.ts";
import { OPENCODE_TRANSCRIPT } from "./opencode/transcript.ts";

const FACTS: Readonly<Record<HarnessId, TranscriptFacts>> = {
  [Harness.Claude]: CLAUDE_TRANSCRIPT,
  [Harness.Codex]: CODEX_TRANSCRIPT,
  [Harness.OpenCode]: OPENCODE_TRANSCRIPT,
  [Harness.Antigravity]: ANTIGRAVITY_TRANSCRIPT,
};

const IDS = Object.keys(FACTS) as HarnessId[];

export const HARNESS_BINARY: Readonly<Record<HarnessId, string>> = Object.fromEntries(IDS.map((id) => [id, FACTS[id].binary])) as Record<HarnessId, string>;

export function harnessBinary(id: HarnessId): string {
  return HARNESS_BINARY[id];
}

export function transcriptLocatorKey(id: HarnessId): LocatorKey {
  return FACTS[id].locatorKey;
}

export function harnessOfTranscriptPath(path: string): HarnessId | null {
  return IDS.find((id) => FACTS[id].ownsPath(path)) ?? null;
}

export function sessionIdOfTranscriptPath(harness: HarnessId, path: string): string | null {
  return FACTS[harness].sessionIdOfPath(path);
}

export function compactCommand(harness: HarnessId, guidance?: string): string {
  const note = guidance?.trim() ?? "";
  if (FACTS[harness].takesCompactGuidance && note !== "") {
    return `${SlashCommand.Compact} ${note}`;
  }
  return SlashCommand.Compact;
}
