import type { HarnessAdapter } from "../port.ts";
import { antigravity } from "./antigravity/adapter.ts";
import { claude } from "./claude/adapter.ts";
import { codex } from "./codex/adapter.ts";
import { opencode } from "./opencode/adapter.ts";

export const adapters: ReadonlyMap<string, HarnessAdapter> = new Map<string, HarnessAdapter>([
  [claude.id, claude],
  [codex.id, codex],
  [opencode.id, opencode],
  [antigravity.id, antigravity],
]);
