import { z } from "zod";

const MIN_COMPACT_TOKENS = 100_000;

/** The special options of a Claude agent run. A smaller compaction window is silently ignored by the program, so it is refused. */
export const CLAUDE_HARNESS_OPTIONS = z.strictObject({
  compact_at_tokens: z.int().min(MIN_COMPACT_TOKENS).optional(),
});

export type ClaudeHarnessOptions = z.infer<typeof CLAUDE_HARNESS_OPTIONS>;
