import type { TuiChrome } from "../core/harness-facts.ts";

const BOX = /^[\s\-_=─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯▔▁|+▀▄█╹╻]*$/u;

const Line = {
  Placeholder: /Ask anything…/u,
  Mode: /┃\s+Build · /u,
  Keys: /shift\+tab agents\s+ctrl\+p commands/u,
  Version: /^ {40,}\d+\.\d+\.\d+\s*$/u,
} as const;

export const OPENCODE_TUI_CHROME: TuiChrome = {
  boxOnly: BOX,
  lines: [Line.Placeholder, Line.Mode, Line.Keys, Line.Version],
};
