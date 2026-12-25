import type { ClaudeHarnessOptions } from "../harness-options.ts";
import { SdkDelivery } from "./sdk-constants.ts";

/** The query options that the special options of a run turn into. */
export interface ClaudeSpecialOptions {
  readonly settings?: { readonly autoCompactWindow: number };
  readonly settingsDelivery?: "initialize";
}

export function specialOptions(options: ClaudeHarnessOptions): ClaudeSpecialOptions {
  const { compact_at_tokens: compactAt } = options;
  return compactAt === undefined ? {} : { settings: { autoCompactWindow: compactAt }, settingsDelivery: SdkDelivery.Initialize };
}
