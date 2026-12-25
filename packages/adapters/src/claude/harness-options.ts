import { z } from "zod";

export const ClaudeThinking = { Adaptive: "adaptive", Off: "off" } as const;
export type ClaudeThinking = (typeof ClaudeThinking)[keyof typeof ClaudeThinking];

const MIN_COMPACT_TOKENS = 100_000;

/** The special options of a Claude agent run. A smaller compaction window is silently ignored by the program, so it is refused. */
export const CLAUDE_HARNESS_OPTIONS = z.strictObject({
  compact_at_tokens: z.int().min(MIN_COMPACT_TOKENS).optional(),
  thinking: z.enum([ClaudeThinking.Adaptive, ClaudeThinking.Off]).optional(),
  task_budget_tokens: z.int().positive().optional(),
});

export type ClaudeHarnessOptions = z.infer<typeof CLAUDE_HARNESS_OPTIONS>;
