import { Harness, type HarnessId } from "@stateforge-labs/harness-hooks";
import { ANTIGRAVITY_TUI_CHROME } from "../antigravity/tui.ts";
import { CLAUDE_TUI_CHROME } from "../claude/tui.ts";
import { CODEX_TUI_CHROME } from "../codex/tui.ts";
import type { TuiChrome } from "../core/harness-facts.ts";
import { OPENCODE_TUI_CHROME } from "../opencode/tui.ts";

export { ANTIGRAVITY_TUI_CHROME, CLAUDE_TUI_CHROME, CODEX_TUI_CHROME, OPENCODE_TUI_CHROME };
export type { TuiChrome };

const CHROME: Readonly<Record<HarnessId, TuiChrome>> = {
  [Harness.Claude]: CLAUDE_TUI_CHROME,
  [Harness.Codex]: CODEX_TUI_CHROME,
  [Harness.OpenCode]: OPENCODE_TUI_CHROME,
  [Harness.Antigravity]: ANTIGRAVITY_TUI_CHROME,
};

export function tuiChrome(harness: HarnessId): TuiChrome {
  return CHROME[harness];
}

export function isChromeLine(harness: HarnessId, line: string): boolean {
  const { boxOnly, lines } = tuiChrome(harness);
  return boxOnly.test(line) || lines.some((pattern) => pattern.test(line));
}
