import type { PolicyNotice } from "../core/credential.ts";
import { CredentialMode } from "../core/credential-plan.ts";
import type { RunFailure } from "../core/failure.ts";
import { ok, type Result } from "../core/result.ts";
import type { PolicyApplied, PolicyInput } from "../driver/port.ts";
import { AntigravityCli, AntigravityPolicy, AntigravityProvider, AntigravitySettingKey } from "./constants.ts";
import { ANTIGRAVITY_ID } from "./id.ts";

export const ANTIGRAVITY_POLICY_RETRIEVED_AT: string = AntigravityPolicy.RetrievedAt;

export function antigravityPolicyNotice(mode: string): PolicyNotice | null {
  if (mode !== CredentialMode.LoginStore) {
    return null;
  }
  return {
    harness: ANTIGRAVITY_ID,
    mode: CredentialMode.LoginStore,
    quotes: AntigravityPolicy.Quotes,
    retrievedAt: ANTIGRAVITY_POLICY_RETRIEVED_AT,
  };
}

export function antigravitySettingsJson(settings: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(settings);
}

export function antigravityPolicy(input: PolicyInput): Result<PolicyApplied, RunFailure> {
  const args: string[] = [];
  if (input.credentialMode === CredentialMode.ApiKey) {
    args.push(AntigravityCli.Settings, antigravitySettingsJson({ [AntigravitySettingKey.ModelProvider]: AntigravityProvider.Gemini }));
  }
  return ok({ args, env: {} });
}
