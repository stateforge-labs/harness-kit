import { type HarnessId } from "@stateforge-labs/harness-hooks";
import { fail } from "../core/result.ts";
import type { RunEvent, RunRequest } from "../core/run.ts";
import type { RunFailure } from "../core/failure.ts";
import { buildRuntime, type Runtime } from "../driver/create-runtime.ts";
import { captureThrow } from "../driver/execute.ts";
import { driversFailure, sharedWordFailure } from "../driver/finish.ts";
import type { HeadlessHandle } from "../driver/handle.ts";
import type { Drivers } from "../driver/port.ts";
import type { RuntimeConfig } from "../driver/ports.ts";
import { sharedWord } from "../driver/words.ts";
import { builtinDrivers } from "../drivers.ts";

export { Harness, type HarnessId } from "@stateforge-labs/harness-hooks";
export { Engine, UnsupportedReason, CapabilityName, evidenceOf, isUsable, supportWhy, type AgentCell, type Capabilities, type Cell, type CellEvidence, type Support } from "../core/capability.ts";
export {
  ConfinementAxis,
  EnvKind,
  McpWhy,
  ToolSetting,
  TOOLS_DEFAULT,
  TOOLS_OFF,
  type ConfinementCell,
  type EnvPolicy,
  type McpEndpoint,
  type McpStdioEndpoint,
  type McpUrlEndpoint,
  type ToolPolicy,
} from "../core/policy.ts";
export { EvidenceKind, type EvidenceRef, type Measured, type Suggested } from "../core/evidence.ts";
export { ok, fail, type Result } from "../core/result.ts";
export {
  type AntigravityCredential,
  type ClaudeCredential,
  type CodexCredential,
  type CredentialByHarness,
  type CredentialEvidence,
  type CredentialOf,
  type CredentialSpec,
  type OpenCodeCredential,
  type PolicyNotice,
  type PolicyQuote,
} from "../core/credential.ts";
export { isSecret, secret, type Secret } from "../core/secret.ts";
export { type SessionId } from "../core/session.ts";
export {
  CredentialReason,
  CredentialUnsupportedReason,
  RUN_FAILURE_KINDS,
  UnavailableReason,
  type RunFailure,
} from "../core/failure.ts";
export {
  SpawnPurpose,
  type Cost,
  type CliPlan,
  type CommonOptions,
  type CwdSpec,
  type Effort,
  type HeadlessOptions,
  type LibraryEvent,
  type Limits,
  type Plan,
  type RunEvent,
  type RunOutput,
  type RunRequest,
  type SdkPlan,
  type TokenUsage,
  type ToolCall,
  type ToolOutcome,
} from "../core/run.ts";
export type { HeadlessHandle } from "../driver/handle.ts";
export type { Runtime, Availability, ProbeIo } from "../driver/create-runtime.ts";
export type { CommonToolName } from "../core/harness-facts.ts";
export type { HarnessCapture, HarnessPage, HarnessQuery, HarnessQueryFailure } from "../driver/inventory.ts";
export type { HarnessClient, HarnessDescriptor, HarnessTool } from "../driver/client.ts";
export type {
  CommandProfile, HarnessAction, HarnessBehavior, HarnessCommand, HarnessCommandFailure, HarnessOperation, HarnessOption,
  HarnessRequest, InventoryAction, InteractiveOptions, InteractiveRequest, QueryAction, SessionSelector,
} from "../core/commands.ts";
export { AgentEventKind, AgentTree, AgentWhy, HookPoint } from "../agent/index.ts";
export type {
  Agent,
  AgentBinary,
  AgentCredential,
  AgentDirs,
  AgentEnd,
  AgentEngineImpl,
  AgentEngineRun,
  AgentEvent,
  AgentOptions,
  AgentOutput,
  AgentResume,
  AgentRun,
  AgentRunInput,
  AgentStart,
  ClosedEnv,
  HookTarget,
  StoreEntry,
  StoreKey,
  TranscriptStore,
  TurnUsage,
} from "../agent/index.ts";
export type { ClaudeHarnessOptions } from "../claude/harness-options.ts";
export type { JsonObject, JsonValue } from "../core/json.ts";
export * from "./experimental.ts";

function snapshotDrivers<H extends string>(drivers: Drivers<H>): Drivers<H> {
  const table = drivers as unknown as Readonly<Record<string, unknown>>;
  const entries = Object.keys(table).map((id) => [id, table[id]] as const);
  return Object.freeze(Object.fromEntries(entries)) as unknown as Drivers<H>;
}

function refusedHandle<I extends string>(id: I, failure: RunFailure): HeadlessHandle<I> {
  const refused = (): RunFailure => ({ ...failure });
  async function* stream(_request: RunRequest): AsyncGenerator<RunEvent> {
    yield { kind: "finished", result: fail(refused()) };
  }
  return {
    id,
    plan: () => fail(refused()),
    run: () => Promise.resolve(fail(refused())),
    stream,
  };
}

function refusedRuntime<H extends string>(failure: RunFailure): Runtime<H> {
  const base = buildRuntime<H>(Object.freeze({}) as Drivers<H>, {});
  return Object.assign(Object.create(base) as Runtime<H>, { headless: <I extends H>(id: I) => refusedHandle<I>(id, failure), agent: () => fail({ ...failure }) });
}

function runtimeOver(config: RuntimeConfig | undefined): Runtime<HarnessId> {
  const drivers: Drivers<HarnessId> = snapshotDrivers(config?.drivers ?? builtinDrivers());
  const shared = sharedWord(drivers);
  return shared === null ? buildRuntime(drivers, config ?? {}) : refusedRuntime<HarnessId>(sharedWordFailure(shared));
}

/** Creates a runtime over the built-in harnesses. */
export function createRuntime(config?: RuntimeConfig & { readonly drivers?: undefined }): Runtime<HarnessId>;
export function createRuntime<H extends string>(config: RuntimeConfig<H> & { readonly drivers: Drivers<H> }): Runtime<H>;
export function createRuntime(config?: RuntimeConfig): Runtime<HarnessId> {
  const built = captureThrow((): Runtime<HarnessId> => runtimeOver(config));
  return built.ok ? built.value : refusedRuntime<HarnessId>(driversFailure());
}
