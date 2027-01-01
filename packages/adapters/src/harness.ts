import { Harness, type HarnessId } from "@stateforge-labs/harness-hooks";
import { AntigravityCli } from "./antigravity/constants.ts";
import { CodexCli } from "./codex/constants.ts";
import { OpenCodeCli } from "./opencode/constants.ts";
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

const INTERACTIVE: Readonly<Record<HarnessId, { args: readonly string[]; prompt: string }>> = {
  [Harness.Claude]: { args: [], prompt: "--" },
  [Harness.Codex]: { args: [CodexCli.NoDaemon], prompt: "--" },
  [Harness.OpenCode]: { args: [], prompt: OpenCodeCli.Prompt },
  [Harness.Antigravity]: { args: [], prompt: AntigravityCli.PromptInteractive },
};

export function interactiveArgv(id: HarnessId, task?: string): [string, ...string[]] {
  if (!Object.hasOwn(INTERACTIVE, id)) throw new TypeError("Unknown interactive harness");
  const { args, prompt } = INTERACTIVE[id];
  const argv: [string, ...string[]] = [harnessBinary(id), ...args];
  if (task === undefined) return argv;
  if (typeof task !== "string" || !task.trim() || task.includes("\0")) throw new TypeError("Expected a nonempty task without NUL");
  if (prompt === "--") argv.push(prompt, task);
  else argv.push(`${prompt}=${task}`);
  return argv;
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
