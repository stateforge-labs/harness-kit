import type { TuiChrome } from "../core/harness-facts.ts";
import { SharedTuiBox, SharedTuiLine } from "../core/tui-patterns.ts";

const Line = {
  Header: /^\s*Antigravity(?:\s+CLI)?\b/u,
  Placeholder: /^\s*[›>]\s*Ask anything\b/u,
  ModelFooter: /^\s*[^·]+ · ~\//u,
} as const;

export const ANTIGRAVITY_TUI_CHROME: TuiChrome = {
  boxOnly: SharedTuiBox.Rounded,
  lines: [Line.Header, Line.Placeholder, SharedTuiLine.Shortcuts, Line.ModelFooter],
};
