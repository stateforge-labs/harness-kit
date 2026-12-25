import { ClaudeThinking, type ClaudeHarnessOptions } from "../harness-options.ts";
import { SdkDelivery, SdkThinking } from "./sdk-constants.ts";

/** The query options that the special options of a run turn into. */
export interface ClaudeSpecialOptions {
  readonly settings?: { readonly autoCompactWindow: number };
  readonly settingsDelivery?: "initialize";
  readonly thinking?: { readonly type: "adaptive" | "disabled" };
  readonly taskBudget?: { readonly total: number };
}

const THINKING: Readonly<Record<ClaudeThinking, "adaptive" | "disabled">> = {
  [ClaudeThinking.Adaptive]: SdkThinking.Adaptive,
  [ClaudeThinking.Off]: SdkThinking.Disabled,
};

export function specialOptions(options: ClaudeHarnessOptions): ClaudeSpecialOptions {
  const { compact_at_tokens: compactAt, thinking, task_budget_tokens: taskBudget } = options;
  return {
    ...(compactAt === undefined ? {} : { settings: { autoCompactWindow: compactAt }, settingsDelivery: SdkDelivery.Initialize }),
    ...(thinking === undefined ? {} : { thinking: { type: THINKING[thinking] } }),
    ...(taskBudget === undefined ? {} : { taskBudget: { total: taskBudget } }),
  };
}
