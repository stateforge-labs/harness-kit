import { z } from "zod";
import type { AgentRunInput } from "../agent/engine.ts";
import { CapabilityName, cell, supported, unsupported, UnsupportedReason, type Capabilities } from "../core/capability.ts";
import { credentialFromSpec, isCredentialSpec, notSpecFailure } from "../core/credential-from.ts";
import { CredentialField, CredentialMode, finish, homeFailure, secretInjection, secretOf, type CredentialPlan, type CredentialPlanInput } from "../core/credential-plan.ts";
import type { CredentialSpec } from "../core/credential.ts";
import { AccountKind } from "../core/declared.ts";
import { EvidenceKind, measured, unmeasured, type EvidenceRef } from "../core/evidence.ts";
import { UnavailableReason, type RunFailure } from "../core/failure.ts";
import { LINUX_ARGV_EVIDENCE, LINUX_MAX_ARG_BYTES, LINUX_MAX_ARGV_BYTES } from "../core/limits.ts";
import type { Profile } from "../core/profile.ts";
import { fail, ok, type Result } from "../core/result.ts";
import type { CredentialFacet, EngineImpl, HarnessDriver } from "../driver/port.ts";
import { parrotEngine, type FakeHarnessBehaviour } from "./fake-harness-engine.ts";
import { Parrot, ParrotText } from "./parrot-constants.ts";

export type { FakeHarnessBehaviour } from "./fake-harness-engine.ts";

/** A whole harness written outside the library, and the runs its agent engine was given. */
export interface FakeHarness {
  readonly driver: HarnessDriver<"parrot">;
  readonly starts: readonly AgentRunInput[];
}

const EVIDENCE: EvidenceRef = { kind: EvidenceKind.Shipped, ref: Parrot.Evidence, harnessVersion: null, capturedAt: Parrot.EvidenceDate };

const PROFILE: Profile = {
  id: Parrot.Id,
  binary: Parrot.Binary,
  nestedEnv: measured([], EVIDENCE),
  model: { syntax: measured(Parrot.Model, EVIDENCE) },
  effort: { accepted: measured(["low", "high"], EVIDENCE) },
  suggested: { headlessModel: null },
  limits: { maxArgvBytes: measured(LINUX_MAX_ARGV_BYTES, LINUX_ARGV_EVIDENCE), maxArgBytes: measured(LINUX_MAX_ARG_BYTES, LINUX_ARGV_EVIDENCE) },
  isolation: { homeVar: measured(Parrot.HomeVar, EVIDENCE), worksHeadless: unmeasured(ParrotText.Unmeasured) },
  quiet: measured({ [Parrot.QuietVar]: "1" }, EVIDENCE),
  cli: { flags: measured([], EVIDENCE), versionArgs: measured([], EVIDENCE), credentialInjection: measured(true, EVIDENCE) },
};

const AGENT_ONLY = cell(unsupported(UnsupportedReason.NotImplemented), supported);
const NOWHERE = cell(unsupported(UnsupportedReason.HarnessLimit));

const CAPABILITIES: Capabilities = {
  [CapabilityName.Effort]: AGENT_ONLY,
  [CapabilityName.StructuredOutput]: AGENT_ONLY,
  [CapabilityName.SessionsDelete]: NOWHERE,
  [CapabilityName.Ephemeral]: AGENT_ONLY,
  [CapabilityName.Cost]: NOWHERE,
  [CapabilityName.SettingsSources]: AGENT_ONLY,
  [CapabilityName.BuiltinToolsOff]: AGENT_ONLY,
  [CapabilityName.McpNone]: AGENT_ONLY,
  [CapabilityName.McpAllowlist]: AGENT_ONLY,
  [CapabilityName.McpStdio]: NOWHERE,
  [CapabilityName.ClosedEnv]: AGENT_ONLY,
  [CapabilityName.BaseUrl]: AGENT_ONLY,
  [CapabilityName.Resume]: AGENT_ONLY,
  [CapabilityName.ResumeCheckpoint]: AGENT_ONLY,
  [CapabilityName.PerTurnUsage]: AGENT_ONLY,
  [CapabilityName.UnknownToolDetection]: AGENT_ONLY,
  [CapabilityName.SessionStore]: AGENT_ONLY,
  [CapabilityName.MaxBudget]: NOWHERE,
  [CapabilityName.TextDelta]: NOWHERE,
  [CapabilityName.ToolEnd]: NOWHERE,
};

function parrotCredential(spec: unknown): Result<CredentialSpec, RunFailure> {
  return credentialFromSpec<typeof Parrot.Id>(
    [CredentialMode.ApiKey],
    (value) => {
      const key = secretOf(value.key, CredentialField.Key);
      return key.ok ? ok(value) : fail(key.failure);
    },
    spec,
  );
}

function parrotPlan({ credential, env }: CredentialPlanInput<typeof Parrot.Id>): Result<CredentialPlan, RunFailure> {
  const home = homeFailure(env);
  if (home !== null) {
    return fail(home);
  }
  if (!isCredentialSpec(credential)) {
    return fail(notSpecFailure());
  }
  return finish(CredentialMode.ApiKey, [Parrot.StripVar], secretInjection(credential.key, CredentialField.Key, Parrot.StripVar), null);
}

const unavailable = (message: string): RunFailure => ({ kind: "unavailable", message, reason: UnavailableReason.InternalError });

const CREDENTIALS: CredentialFacet<typeof Parrot.Id> = {
  modes: [CredentialMode.ApiKey],
  variables: [Parrot.StripVar],
  from: parrotCredential,
  plan: parrotPlan,
  policyNotice: () => null,
  inspect: () => Promise.resolve(fail(unavailable(ParrotText.Inspect))),
};

const NO_COMMAND_LINE: EngineImpl<typeof Parrot.Id> = {
  start: () => ({
    events: (async function* () {})(),
    cancel: () => {},
    done: Promise.resolve(fail(unavailable(ParrotText.HeadlessNotBuilt))),
  }),
};

const OPTIONS = z.strictObject({ feather_count: z.int().min(Parrot.MinFeathers).max(Parrot.MaxFeathers).optional() });

/** A harness that only repeats what it hears: no hooks, one odd option, its own session entries and no plan account. */
export function fakeHarness(behaviour: FakeHarnessBehaviour = {}): FakeHarness {
  const starts: AgentRunInput[] = [];
  const driver: HarnessDriver<typeof Parrot.Id> = {
    id: Parrot.Id,
    word: Parrot.Id,
    profile: PROFILE,
    capabilities: CAPABILITIES,
    credentials: CREDENTIALS,
    run: { engines: [], cli: NO_COMMAND_LINE, agent: parrotEngine(behaviour, starts) },
    harnessOptions: { schema: OPTIONS },
    agentFacts: { program: null, accounts: [{ provider: Parrot.Id, kind: AccountKind.Key }], protocols: [Parrot.Protocol] },
  };
  return { driver, starts };
}
