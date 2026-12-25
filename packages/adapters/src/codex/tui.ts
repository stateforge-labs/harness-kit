import type { TuiChrome } from "../core/harness-facts.ts";
import { SharedTuiBox, SharedTuiLine } from "../core/tui-patterns.ts";

const Line = {
  Header: /^\s*>_ OpenAI Codex \(v\d+\.\d+\.\d+\)/u,
  Welcome: /^\s*To get started, describe a task or try one of these commands:/u,
  Placeholder: /^\s*› Ask Codex to do anything\s*$/u,
  Agents: /← for agents/u,
  ModelFooter: /^\s*[^·]+ · ~\//u,
  Warnings: /⚠ \d+ warnings? · f2 to view/u,
} as const;

export const CODEX_TUI_CHROME: TuiChrome = {
  boxOnly: SharedTuiBox.Rounded,
  lines: [Line.Header, Line.Welcome, Line.Placeholder, Line.Agents, SharedTuiLine.Shortcuts, Line.ModelFooter, Line.Warnings],
};
