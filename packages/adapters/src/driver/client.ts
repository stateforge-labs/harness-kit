import type { Agent, AgentOptions } from "../agent/types.ts";
import type { Capabilities, Engine } from "../core/capability.ts";
import { operationsOf, planCommand, planPrompt, type HarnessAction, type HarnessBehavior, type HarnessCommand, type HarnessCommandFailure, type HarnessOperation, type HarnessRequest } from "../core/commands.ts";
import type { CredentialOf, CredentialSpec, PolicyNotice } from "../core/credential.ts";
import { ToolClass } from "../constants.ts";
import type { CommonToolName } from "../core/harness-facts.ts";
import type { RunFailure } from "../core/failure.ts";
import type { CredentialInspection } from "../core/inspect.ts";
import { deepFreeze } from "../core/profile.ts";
import { ok, fail, type Result } from "../core/result.ts";
import type { HeadlessOptions } from "../core/run.ts";
import type { Availability, ProbeIo, Runtime } from "./create-runtime.ts";
import { captureThrow, settle } from "./execute.ts";
import { queryInventory, type HarnessCapture, type HarnessPage, type HarnessQuery, type HarnessQueryFailure } from "./inventory.ts";
import type { HeadlessHandle } from "./handle.ts";
import type { HarnessDriver } from "./port.ts";

export interface HarnessDescriptor<I extends string = string> {
  readonly id: I;
  readonly binary: string;
  readonly aliases: readonly string[];
  readonly engines: readonly Engine[];
  readonly agent: boolean;
  readonly credentials: readonly string[];
  readonly efforts: readonly string[];
  readonly behaviors: readonly HarnessBehavior[];
  readonly operations: readonly HarnessOperation[];
}

export interface HarnessTool {
  readonly nativeName: string;
  readonly name: CommonToolName | null;
  readonly toolClass: ToolClass;
  readonly target: string | null;
}

export interface HarnessClient<I extends string = string> {
  readonly id: I;
  readonly descriptor: HarnessDescriptor<I>;
  readonly capabilities: Capabilities;
  tool(nativeName: string, input?: Readonly<Record<string, unknown>>): HarnessTool;
  supports(action: HarnessAction): boolean;
  plan(request: HarnessRequest): Result<HarnessCommand<I>, HarnessCommandFailure>;
  planPrompt(behavior: HarnessBehavior, objective: string): Result<string, HarnessCommandFailure>;
  query(request: HarnessQuery, capture: (command: HarnessCommand<I>) => Promise<HarnessCapture>): Promise<Result<HarnessPage<I>, HarnessQueryFailure>>;
  execute<T>(request: HarnessRequest, submit: (command: HarnessCommand<I>) => Promise<T>): Promise<Result<T, HarnessCommandFailure>>;
  available(io: ProbeIo): Promise<Availability>;
  headless(options: HeadlessOptions<I>): HeadlessHandle<I>;
  agent(options: AgentOptions): Result<Agent, RunFailure>;
  inspectCredentials(): Promise<Result<CredentialInspection, RunFailure>>;
  credentialFrom(spec: CredentialSpec): Result<CredentialOf<I>, RunFailure>;
  policyNotice(mode: string): PolicyNotice | null;
  promptLimit(engine?: Engine): number | null;
}

export function bindHarness<H extends string>(
  runtime: Runtime<H>, driver: HarnessDriver<H>, injected: boolean, closed: () => boolean,
): HarnessClient<H> {
  const { id, commands } = driver;
  const words = new Set([driver.word ?? id, ...(driver.also ?? [])]);
  words.delete(id);
  const descriptor: HarnessDescriptor<H> = deepFreeze({
    id,
    binary: driver.profile.binary,
    aliases: [...words],
    engines: [...driver.run.engines],
    agent: injected || driver.run.agent !== undefined,
    credentials: [...driver.credentials.modes],
    efforts: [...(commands?.efforts ?? [])],
    behaviors: Object.keys(commands?.behaviors ?? {}) as HarnessBehavior[],
    operations: operationsOf(commands),
  });
  function plan(request: HarnessRequest): Result<HarnessCommand<H>, HarnessCommandFailure> {
    if (closed()) return fail({ kind: "closed" });
    const result = captureThrow(() => planCommand(id, descriptor.binary, commands, request, descriptor.operations));
    return result.ok ? result.value : fail({ kind: "invalid", field: "request" });
  }
  return Object.freeze<HarnessClient<H>>({
    id,
    descriptor,
    capabilities: driver.capabilities,
    tool: (nativeName, input) => ({
      nativeName,
      name: driver.toolFacts?.nameOf(nativeName) ?? null,
      toolClass: driver.toolFacts?.classOf(nativeName) ?? ToolClass.Other,
      target: input ? driver.toolFacts?.targetOf(input) ?? null : null,
    }),
    supports: action => descriptor.operations.some(entry => entry.action === action),
    plan,
    planPrompt: (behavior, objective) => closed() ? fail({ kind: "closed" }) : planPrompt(commands, behavior, objective),
    query: (request, capture) => queryInventory(commands, plan, request, capture),
    async execute<T>(request: HarnessRequest, submit: (command: HarnessCommand<H>) => Promise<T>): Promise<Result<T, HarnessCommandFailure>> {
      const planned = plan(request);
      if (!planned.ok) return planned;
      if (typeof submit !== "function") return fail({ kind: "invalid", field: "request" });
      const result = await settle(() => submit(planned.value));
      return result.ok ? ok(result.value) : fail({ kind: "submission-unknown" });
    },
    available: async io => (await runtime.available([id], io))[0]!,
    headless: options => runtime.headless(id, options),
    agent: options => runtime.agent(id, options),
    inspectCredentials: () => runtime.inspectCredentials(id),
    credentialFrom: spec => runtime.credentialFrom(id, spec),
    policyNotice: mode => runtime.policyNotice(id, mode),
    promptLimit: engine => runtime.promptLimit(id, engine),
  });
}
