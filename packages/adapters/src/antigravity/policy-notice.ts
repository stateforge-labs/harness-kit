import type { PolicyNotice } from "../core/credential.ts";
import { ANTIGRAVITY_POLICY_RETRIEVED_AT, antigravityPolicyNotice } from "./policy.ts";
import { ANTIGRAVITY_ID } from "./id.ts";

export { ANTIGRAVITY_POLICY_RETRIEVED_AT, antigravityPolicyNotice };

export function antigravityPolicySummary(mode: string): PolicyNotice | null {
  return antigravityPolicyNotice(mode);
}

export const ANTIGRAVITY_NOTICE_HARNESS = ANTIGRAVITY_ID;
