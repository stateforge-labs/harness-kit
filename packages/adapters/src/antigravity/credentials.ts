import type { AntigravityCredential, CredentialSpec } from "../core/credential.ts";
import {
  CredentialField,
  CredentialMode,
  credentialFailure,
  finish,
  homeFailure,
  NO_INJECTION,
  secretOf,
  unsupportedFailure,
  type CredentialPlan,
  type CredentialPlanInput,
  type Injection,
} from "../core/credential-plan.ts";
import { credentialFromSpec, isCredentialSpec, notSpecFailure } from "../core/credential-from.ts";
import { CredentialReason, CredentialUnsupportedReason, type RunFailure } from "../core/failure.ts";
import { fail, ok, type Result } from "../core/result.ts";
import { EnvVar } from "../env.ts";
import { AntigravityCloudSelector } from "./constants.ts";

export const ANTIGRAVITY_CREDENTIAL_VARS: readonly string[] = [
  EnvVar.GeminiApiKey,
  EnvVar.GoogleGeminiBaseUrl,
  EnvVar.AgyAdcAuth,
  EnvVar.GoogleCloudQuotaProject,
  EnvVar.GoogleCloudLocation,
  EnvVar.GoogleApplicationCredentials,
];

const ANTIGRAVITY_MODES: readonly string[] = [CredentialMode.ApiKey, CredentialMode.LoginStore, CredentialMode.Cloud];

function antigravityInjection(spec: CredentialSpec): Result<Injection, RunFailure> {
  switch (spec.mode) {
    case CredentialMode.ApiKey: {
      const key = secretOf(spec.key, CredentialField.Key);
      if (!key.ok) {
        return fail(key.failure);
      }
      const inject: Record<string, typeof key.value | string> = { [EnvVar.GeminiApiKey]: key.value };
      if (typeof spec.baseUrl === "string" && spec.baseUrl !== "") {
        inject[EnvVar.GoogleGeminiBaseUrl] = spec.baseUrl;
      }
      return ok(inject);
    }
    case CredentialMode.LoginStore:
      return ok(NO_INJECTION);
    case CredentialMode.Cloud: {
      if (spec.selector !== AntigravityCloudSelector.Adc) {
        return fail(credentialFailure(CredentialReason.UnknownSelector, CredentialField.Selector));
      }
      return ok({ [EnvVar.AgyAdcAuth]: "true" });
    }
    default:
      return fail(unsupportedFailure(spec.mode, CredentialUnsupportedReason.UnknownMode));
  }
}

export function antigravityCredentialPlan(input: CredentialPlanInput<"antigravity">): Result<CredentialPlan, RunFailure> {
  const home = homeFailure(input.env);
  if (home !== null) {
    return fail(home);
  }
  const candidate: unknown = input.credential;
  if (!isCredentialSpec(candidate)) {
    return fail(notSpecFailure());
  }
  const spec: CredentialSpec = candidate;
  return finish(spec.mode, ANTIGRAVITY_CREDENTIAL_VARS, antigravityInjection(spec), null);
}

function antigravityCredentialOf(spec: CredentialSpec): Result<AntigravityCredential, RunFailure> {
  switch (spec.mode) {
    case CredentialMode.ApiKey: {
      const key = secretOf(spec.key, CredentialField.Key);
      if (!key.ok) {
        return fail(key.failure);
      }
      const baseUrl = typeof spec.baseUrl === "string" && spec.baseUrl !== "" ? spec.baseUrl : undefined;
      return ok(baseUrl === undefined ? { mode: CredentialMode.ApiKey, key: key.value } : { mode: CredentialMode.ApiKey, key: key.value, baseUrl });
    }
    case CredentialMode.LoginStore:
      return ok({ mode: CredentialMode.LoginStore });
    case CredentialMode.Cloud: {
      if (spec.selector !== AntigravityCloudSelector.Adc) {
        return fail(credentialFailure(CredentialReason.UnknownSelector, CredentialField.Selector));
      }
      return ok({ mode: CredentialMode.Cloud, selector: spec.selector });
    }
    default:
      return fail(unsupportedFailure(spec.mode, CredentialUnsupportedReason.UnknownMode));
  }
}

export function credentialFromAntigravity(spec: unknown): Result<AntigravityCredential, RunFailure> {
  return credentialFromSpec<"antigravity">(ANTIGRAVITY_MODES, antigravityCredentialOf, spec);
}
