import { Harness } from "@stateforge-labs/harness-hooks";
import { AgentTree } from "../../../agent/constants.ts";
import type { AgentEnd, AgentEngineImpl, AgentEngineRun, AgentRunInput } from "../../../agent/engine.ts";
import { channel } from "../../../agent/fold.ts";
import type { AgentEvent } from "../../../agent/types.ts";
import { Engine } from "../../../core/capability.ts";
import { UnavailableReason, type RunFailure } from "../../../core/failure.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import type { SdkPlan } from "../../../core/run.ts";
import type { SpawnRequest } from "../../../engine/process-tree.ts";
import { cancelled, unavailable } from "./failures.ts";
import { findOpenCode, type OpenCodeInstall } from "./install.ts";
import { openMcpTools } from "./mcp-tools.ts";
import { finishingTool, type FinishingTool } from "./output-tool.ts";
import { readNodeVersion, type NodeVersion } from "./node-version.ts";
import { childEnvOf, childProgramFile, nodeProgram } from "./launch.ts";
import { PlanFacts, RunMessage } from "./parent-constants.ts";
import { machineFiles, refusedMachine, refusedNode, type FileSeam } from "./preconditions.ts";
import { refusedRun } from "./refusals.ts";
import { restoreSession } from "./restore.ts";
import { runSession } from "./run.ts";
import { launchChild, type ChildLauncher } from "./session.ts";
import type { OpenTools, RunToolHost } from "./tool-host.ts";

/** What a consumer says about the OpenCode it installed. It is no dependency of this package. */
export interface OpenCodeSdkOptions {
  readonly installDir?: string;
}

/** Injection points for tests and wiring: with a launcher no installation is looked for. */
export interface OpenCodeSdkSeam extends OpenCodeSdkOptions {
  readonly launch?: ChildLauncher;
  readonly tools?: OpenTools;
  readonly nodeVersion?: NodeVersion;
  readonly fs?: FileSeam;
}

const NOT_LOADED: OpenCodeInstall = { entry: "" };

function spawnRequest(input: AgentRunInput, abort: AbortSignal): Result<SpawnRequest, RunFailure> {
  const node = nodeProgram(input.options.binary, { execPath: process.execPath, bun: Reflect.has(process.versions, "bun") });
  if (!node.ok) {
    return fail(node.failure);
  }
  const env = childEnvOf(input.env, input.secrets);
  return ok({ command: node.value, args: [childProgramFile(import.meta.url)], cwd: input.options.dirs.cwd, env, signal: abort });
}

interface Progress {
  tree: AgentTree;
}

async function refusedEnvironment(seam: OpenCodeSdkSeam, request: SpawnRequest): Promise<RunFailure | null> {
  const real = seam.launch === undefined;
  const read = seam.nodeVersion ?? (real ? readNodeVersion : null);
  const files = seam.fs ?? (real ? machineFiles : null);
  const machine = files === null ? null : await refusedMachine(files);
  return machine ?? (read === null ? null : await refusedNode(read, request));
}

function offeredTools(host: RunToolHost, finishing: FinishingTool | null): RunToolHost {
  if (finishing === null) {
    return host;
  }
  return { ...host, tools: [...host.tools, finishing.tool], runTools: { ...host.runTools, finishingTool: finishing.tool.name } };
}

async function execute(seam: OpenCodeSdkSeam, input: AgentRunInput, abort: AbortSignal, emit: (event: AgentEvent) => void, progress: Progress): Promise<Result<AgentEnd, RunFailure>> {
  emit({ kind: "started", engine: Engine.Sdk });
  if (abort.aborted) {
    return fail(cancelled());
  }
  const refused = refusedRun(input);
  if (refused !== null) {
    return fail(refused);
  }
  const request = spawnRequest(input, abort);
  if (!request.ok) {
    return fail(request.failure);
  }
  const install = seam.launch === undefined ? await findOpenCode(seam.installDir ?? null) : ok(NOT_LOADED);
  if (!install.ok) {
    return fail(install.failure);
  }
  const unfit = await refusedEnvironment(seam, request.value);
  if (unfit !== null) {
    return fail(abort.aborted ? cancelled() : unfit);
  }
  const schema = input.start.outputSchema;
  const finishing = schema === undefined ? ok(null) : await finishingTool(schema);
  if (!finishing.ok) {
    return fail(finishing.failure);
  }
  const { resume } = input.start;
  const restored = resume === undefined ? ok(null) : await restoreSession(input, resume);
  if (!restored.ok) {
    return fail(restored.failure);
  }
  const tools = await (seam.tools ?? openMcpTools)(input, abort);
  if (!tools.ok) {
    return fail(tools.failure);
  }
  const launcher = seam.launch ?? launchChild;
  const unsignalled = { ...request.value, signal: new AbortController().signal };
  const launch = () => launcher(unsignalled, input.clock);
  const parts = { input, entry: install.value.entry, tools: offeredTools(tools.value, finishing.value), finishing: finishing.value, restored: restored.value, launch, signal: abort, emit };
  const ran = abort.aborted ? { result: fail(cancelled()), tree: AgentTree.Gone } : await runSession(parts);
  progress.tree = ran.tree;
  await tools.value.close().then(undefined, () => undefined);
  return ran.result;
}

function plan(input: AgentRunInput): Result<SdkPlan, RunFailure> {
  const refused = refusedRun(input);
  if (refused !== null) {
    return fail(refused);
  }
  const request = spawnRequest(input, new AbortController().signal);
  if (!request.ok) {
    return fail(request.failure);
  }
  const set = Object.keys(request.value.env);
  return ok({
    harness: Harness.OpenCode,
    engine: Engine.Sdk,
    entry: PlanFacts.Entry,
    options: { model: true, instructions: true, cwd: true },
    env: { kind: "closed", inject: [], strip: Object.keys(input.env).filter((name) => !set.includes(name)), set },
    cwd: { kind: "given", retain: null },
    confinement: input.confinement,
    notes: [PlanFacts.Note],
  });
}

/** The OpenCode engine for agent runs: OpenCode in a Node child, the tools and the hooks in this process. */
export function openCodeSdkEngine(seam: OpenCodeSdkSeam = {}): AgentEngineImpl<"opencode"> {
  return {
    harness: Harness.OpenCode,
    describe: plan,
    start(input): AgentEngineRun {
      const events = channel<AgentEvent>();
      const abort = new AbortController();
      const link = (): void => abort.abort();
      if (input.signal.aborted) {
        abort.abort();
      } else {
        input.signal.addEventListener("abort", link, { once: true });
      }
      const progress: Progress = { tree: AgentTree.Gone };
      const done = execute(seam, input, abort.signal, events.push, progress)
        .then(undefined, () => fail(unavailable(RunMessage.RunFailed, UnavailableReason.InternalError)))
        .then((result) => {
          input.signal.removeEventListener("abort", link);
          events.close();
          return result;
        });
      return { events: events.iterable, cancel: link, done, tree: () => progress.tree };
    },
  };
}
