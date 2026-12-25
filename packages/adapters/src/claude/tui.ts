import type { TuiChrome } from "../core/harness-facts.ts";
import { SharedTuiBox, SharedTuiLine } from "../core/tui-patterns.ts";

const Line = {
  Interrupt: /esc to interrupt/i,
  CycleMode: /shift\+tab to cycle/i,
  Status: /^\s*⏵⏵/u,
  Permissions: /(?:bypass permissions|auto-accept|auto mode) (?:on|off)/i,
  CtrlHint: /\(ctrl\+[a-z] to [a-z ]+\)/i,
  Spinner: /^\s*[✻✽✶✳✢·*] .*… \(\d+s/u,
  EmptyPrompt: /^\s*[❯›>]\s*$/u,
} as const;

export const CLAUDE_TUI_CHROME: TuiChrome = {
  boxOnly: SharedTuiBox.Rounded,
  lines: [Line.Interrupt, Line.CycleMode, SharedTuiLine.Shortcuts, Line.Status, Line.Permissions, Line.CtrlHint, Line.Spinner, Line.EmptyPrompt],
};
