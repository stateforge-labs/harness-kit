import { z } from "zod";

export const ANTIGRAVITY_HARNESS_OPTIONS = z.strictObject({
  agent: z.string().min(1).optional(),
  disable_slash_commands: z.boolean().optional(),
});

export type AntigravityHarnessOptions = z.infer<typeof ANTIGRAVITY_HARNESS_OPTIONS>;
