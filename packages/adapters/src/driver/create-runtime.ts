import type { HarnessId } from "@stateforge-labs/harness-hooks";
import { agentOf } from "../agent/facet.ts";
import type { Agent, AgentOptions } from "../agent/types.ts";
import { type Capabilities, Engine } from "../core/capability.ts";
import { type CredentialOf, type CredentialSpec, type PolicyNotice } from "../core/credential.ts";
import type { RunFailure } from "../core/failure.ts";
import type { CredentialInspection } from "../core/inspect.ts";
import type { HeadlessOptions } from "../core/run.ts";
import type { Result } from "../core/result.ts";
import { bindHarness, type HarnessClient, type HarnessDescriptor } from "./client.ts";
import { driverKeyOf } from "./words.ts";
import { AvailabilityReason } from "./constants.ts";
import { newState, type RuntimeContext } from "./context.ts";
import { captureThrow } from "./execute.ts";
import { type HeadlessHandle, makeHandle } from "./handle.ts";
import type { Drivers, HarnessDriver } from "./port.ts";
import type { RuntimeConfig } from "./ports.ts";
import { defaultCwd, defaultPlatform, nodeClock, nodeFs, nodeRunner } from "./node-defaults.ts";
import { available, capabilitiesOf, credentialFrom, inspectCredentials, lookupDriver, makeClose, policyNotice, promptLimitOf, sweep } from "./runtime-ops.ts";
import { type EnvSource, processEnv } from "../env.ts";

/** The time and cancellation budget of an availability probe. */
export interface ProbeIo {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/** Whether one harness binary is installed, with its path and version. */
export interface Availability {
  readonly id: string;
  readonly installed: { readonly path: string; readonly version: string | null } | null;
  readonly bundled: null;
  readonly reason: (typeof AvailabilityReason)[keyof typeof AvailabilityReason] | null;
}

/** A runtime over a set of harness drivers: headless runs, credentials, probes and cleanup. */
export interface Runtime<H extends string = HarnessId> extends AsyncDisposable {
  harness<I extends H>(id: I): HarnessClient<I> | null;
  harness(word: string): HarnessClient<H> | null;
  listHarnesses(): readonly HarnessDescriptor<H>[];
  driver<I extends H>(id: I): HarnessDriver<I>;
  driver(id: string): HarnessDriver | null;
  available(order: readonly H[], io: ProbeIo): Promise<readonly Availability[]>;
  headless<I extends H>(id: I, options: HeadlessOptions<I>): HeadlessHandle<I>;
  agent(word: H | (string & {}), options: AgentOptions): Result<Agent, RunFailure>;
  credentialFrom<I extends H>(id: I, spec: CredentialSpec): Result<CredentialOf<I>, RunFailure>;
  policyNotice(id: H, mode: string): PolicyNotice | null;
  inspectCredentials(id: H): Promise<Result<CredentialInspection, RunFailure>>;
  promptLimit(id: H, engine?: Engine): number | null;
  capabilities(id: H): Capabilities | null;
  sweep(options: { readonly olderThanMs: number }): Promise<void>;
  close(): Promise<void>;
}

function snapshotOf(source: EnvSource | undefined): EnvSource {
  const taken = captureThrow((): EnvSource => Object.freeze({ ...(source ?? processEnv()) }));
  return taken.ok ? taken.value : Object.freeze({});
}

export function contextOf<H extends string>(config: RuntimeConfig<H>): RuntimeContext {
  const platform = config.platform ?? defaultPlatform();
  return {
    source: snapshotOf(config.source),
    envTransform: config.env,
    runner: config.spawn ?? nodeRunner(platform),
    fs: config.fs ?? nodeFs,
    clock: config.clock ?? nodeClock,
    platform,
    cwd: config.cwd ?? defaultCwd,
    onEvent: config.onEvent,
    allowedModes: config.allowedModes,
    state: newState(),
  };
}

export function buildRuntime<H extends string>(drivers: Drivers<H>, config: RuntimeConfig<H>): Runtime<H> {
  const ctx = contextOf(config);
  const close = makeClose(ctx);
  const clients = new Map<H, HarnessClient<H>>();
  function harness(word: string): HarnessClient<H> | null {
    if (typeof word !== "string") return null;
    const id = driverKeyOf(drivers, word) as H | null;
    if (id === null) return null;
    const known = clients.get(id);
    if (known) return known;
    const driver = lookupDriver(drivers, id);
    if (!driver || driver.id !== id) return null;
    const injected = config.agentEngines !== undefined && Object.hasOwn(config.agentEngines, id) && config.agentEngines[id] !== undefined;
    const client = bindHarness(runtime as unknown as Runtime<H>, driver, injected, () => ctx.state.closed);
    clients.set(id, client);
    return client;
  }
  const runtime = {
    harness,
    listHarnesses: () => Object.keys(drivers).flatMap(id => harness(id)?.descriptor ?? []),
    driver: (id: string) => lookupDriver(drivers, id),
    available: (order: readonly H[], io: ProbeIo) => available(ctx, drivers, order, io),
    headless: <I extends H>(id: I, options: HeadlessOptions<I>): HeadlessHandle<I> => makeHandle<I>(ctx, lookupDriver(drivers, id) as HarnessDriver<I> | null, id, options),
    agent: (word: string, options: AgentOptions): Result<Agent, RunFailure> => agentOf(ctx, drivers, config.agentEngines, word, options),
    credentialFrom: <I extends H>(id: I, spec: CredentialSpec) => credentialFrom(drivers, id, spec) as Result<CredentialOf<I>, RunFailure>,
    policyNotice: (id: H, mode: string) => policyNotice(drivers, id, mode),
    inspectCredentials: (id: H) => inspectCredentials(ctx, drivers, id),
    promptLimit: (id: H, engine: Engine = Engine.Cli) => promptLimitOf(drivers, id, engine),
    capabilities: (id: H) => capabilitiesOf(drivers, id),
    sweep: (options: { readonly olderThanMs: number }) => sweep(ctx, options),
    close,
    [Symbol.asyncDispose]: close,
  };
  return runtime as unknown as Runtime<H>;
}

