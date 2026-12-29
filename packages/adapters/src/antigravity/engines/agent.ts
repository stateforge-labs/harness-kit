import { spawn as nodeSpawn } from "node:child_process";
import type { AgentEnd, AgentEngineImpl, AgentEngineRun, AgentRunInput } from "../../agent/engine.ts";
import { AgentTree } from "../../agent/constants.ts";
import type { AgentEvent, AgentOutput, TurnUsage } from "../../agent/types.ts";
import { Engine } from "../../core/capability.ts";
import { CredentialMode } from "../../core/credential-plan.ts";
import { EngineMessage, EffortName, PromptText } from "../../core/engine-constants.ts";
import { UnavailableReason, type RunFailure } from "../../core/failure.ts";
import type { JsonValue } from "../../core/json.ts";
import { isJsonValue, num, obj, parseRow, str, type Row } from "../../core/rows.ts";
import { fail, ok, type Result } from "../../core/result.ts";
import { ToolOutcome, type SdkPlan } from "../../core/run.ts";
import { asSessionId, type SessionId } from "../../core/session.ts";
import {
  AntigravityCli,
  AntigravityJson,
  AntigravityProvider,
  AntigravityResultStatusName,
  AntigravitySettingKey,
  AntigravityStepStateName,
  AntigravityStepTypeName,
  AntigravityStreamEventName,
} from "../constants.ts";
import { ANTIGRAVITY_BINARY, ANTIGRAVITY_ID } from "../id.ts";
import { antigravityToolClass, antigravityToolTarget } from "../tools.ts";
import { turnUsageFromAntigravity } from "../usage.ts";
import { antigravityUserMessage, toolErrorMessage } from "./cli.ts";

export interface AntigravityAgentHarnessOptions {
  readonly dangerouslySkipPermissions?: boolean;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly agent?: string;
}

export interface AntigravityChildProcess {
  readonly pid?: number | undefined;
  readonly stdin: { write(chunk: string): unknown; end(): unknown; on(event: "error", cb: () => void): unknown } | null;
  readonly stdout: { on(event: "data", cb: (chunk: Uint8Array | string) => void): unknown; on(event: "error", cb: () => void): unknown } | null;
  readonly stderr: { on(event: "data", cb: (chunk: Uint8Array | string) => void): unknown; on(event: "error", cb: () => void): unknown } | null;
  on(event: "close", cb: (code: number | null, signal: string | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type AntigravitySpawnFn = (
  program: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly detached: true; readonly stdio: readonly ["pipe", "pipe", "pipe"] },
) => AntigravityChildProcess;

export type AntigravityKillGroupFn = (pgid: number, signal: NodeJS.Signals) => Promise<boolean>;

export interface AntigravityAgentEngineOptions {
  readonly spawn?: AntigravitySpawnFn;
  readonly killGroup?: AntigravityKillGroupFn;
  readonly platform?: string;
  readonly binary?: string;
}

const defaultKillGroup: AntigravityKillGroupFn = (pgid, signal) =>
  Promise.resolve()
    .then(() => {
      process.kill(pgid, signal);
    })
    .then(
      () => true,
      () => false,
    );

const defaultSpawn: AntigravitySpawnFn = (program, args, options): AntigravityChildProcess =>
  nodeSpawn(program, [...args], {
    cwd: options.cwd,
    env: { ...options.env },
    detached: options.detached,
    stdio: ["pipe", "pipe", "pipe"],
  }) as unknown as AntigravityChildProcess;

function readHarnessOptions(raw: unknown): AntigravityAgentHarnessOptions {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const row = raw as Record<string, unknown>;
  const settings = row["settings"];
  const agent = row["agent"];
  return {
    dangerouslySkipPermissions: row["dangerouslySkipPermissions"] === true,
    ...(typeof settings === "object" && settings !== null && !Array.isArray(settings) ? { settings: settings as Readonly<Record<string, unknown>> } : {}),
    ...(typeof agent === "string" && agent !== "" ? { agent } : {}),
  };
}

export function buildAntigravityAgentArgs(input: AgentRunInput): string[] {
  const { start, options } = input;
  const extra = readHarnessOptions(start.harnessOptions);
  const effort = start.effort === undefined || start.effort === EffortName.HarnessDefault ? null : typeof start.effort === "string" ? start.effort : start.effort.native;
  const settings: Record<string, unknown> = { ...(extra.settings ?? {}) };
  if (options.credential.mode === CredentialMode.ApiKey) {
    settings[AntigravitySettingKey.ModelProvider] = AntigravityProvider.Gemini;
  }
  return [
    AntigravityCli.InputFormat,
    AntigravityCli.FormatStreamJson,
    AntigravityCli.OutputFormat,
    AntigravityCli.FormatStreamJson,
    AntigravityCli.NoServer,
    ...(Object.keys(settings).length === 0 ? [] : [AntigravityCli.Settings, JSON.stringify(settings)]),
    ...(start.model === undefined || start.model === "" ? [] : [AntigravityCli.Model, start.model]),
    ...(effort === null ? [] : [AntigravityCli.Effort, effort]),
    ...(extra.agent === undefined ? [] : [AntigravityCli.Agent, extra.agent]),
    ...(start.outputSchema === undefined ? [] : [AntigravityCli.JsonSchema, JSON.stringify(start.outputSchema)]),
    ...(start.resume === undefined ? [] : [AntigravityCli.Conversation, start.resume.sessionId]),
    ...(extra.dangerouslySkipPermissions ? [AntigravityCli.DangerouslySkipPermissions] : []),
  ];
}

interface StreamState {
  sessionId: SessionId | null;
  model: string | null;
  turns: number;
  text: string;
  output: JsonValue | null;
  readonly usages: TurnUsage[];
  readonly stepText: Map<number, string>;
  readonly emittedTextSteps: Set<number>;
  readonly startedTools: Set<string>;
  resultStatus: string | null;
  resultError: string | null;
}

function newStreamState(requestedModel: string | undefined): StreamState {
  return {
    sessionId: null,
    model: requestedModel ?? null,
    turns: 0,
    text: "",
    output: null,
    usages: [],
    stepText: new Map(),
    emittedTextSteps: new Set(),
    startedTools: new Set(),
    resultStatus: null,
    resultError: null,
  };
}

function handleToolStep(step: Row, state: StreamState, push: (event: AgentEvent) => void): void {
  const stepIndex = num(step[AntigravityJson.StepIndex]) ?? 0;
  const id = `step-${stepIndex}`;
  const info = obj(step[AntigravityJson.ToolInfo]);
  const name = str(info[AntigravityJson.Name]) ?? str(step[AntigravityJson.ToolName]);
  if (name === null) {
    return;
  }
  const params = obj(info[AntigravityJson.Parameters]);
  const stepState = str(step[AntigravityJson.State]);
  if (!state.startedTools.has(id)) {
    state.startedTools.add(id);
    push({
      kind: "tool",
      id,
      name,
      class: antigravityToolClass(name),
      target: antigravityToolTarget(params),
    });
  }
  if (stepState === AntigravityStepStateName.Done) {
    const hasError = toolErrorMessage(info[AntigravityJson.Error]) !== null;
    push({
      kind: "tool-end",
      id,
      outcome: hasError ? ToolOutcome.Failed : ToolOutcome.Done,
    });
  }
}

export function processAntigravityStreamLine(line: string, state: StreamState, push: (event: AgentEvent) => void): void {
  const row = parseRow(line);
  if (row === null) {
    return;
  }
  const event = str(row[AntigravityJson.Event]);
  if (event === AntigravityStreamEventName.Init) {
    const id = asSessionId(str(row[AntigravityJson.ConversationId]) ?? PromptText.Empty);
    if (id !== null) {
      state.sessionId = id;
      push({ kind: "session", id, checkpoint: null });
    }
    const model = str(obj(row[AntigravityJson.Init])[AntigravityJson.Model]);
    if (model !== null) {
      state.model = model;
    }
    return;
  }
  if (event === AntigravityStreamEventName.StepUpdate) {
    const step = obj(row[AntigravityJson.StepUpdate]);
    const stepType = str(step[AntigravityJson.StepType]);
    const stepIndex = num(step[AntigravityJson.StepIndex]) ?? 0;
    const stepState = str(step[AntigravityJson.State]);
    if (AntigravityJson.Usage in step) {
      const nextTurn = state.turns + 1;
      const usage = turnUsageFromAntigravity(step[AntigravityJson.Usage], nextTurn, state.model);
      if (usage !== null) {
        state.turns = nextTurn;
        state.usages.push(usage);
        push({ kind: "usage", ...usage });
      }
    }
    if (stepType === AntigravityStepTypeName.AgentResponse) {
      const delta = str(step[AntigravityJson.TextDelta]);
      if (delta !== null && delta !== "") {
        state.stepText.set(stepIndex, (state.stepText.get(stepIndex) ?? "") + delta);
        push({ kind: "text-delta", block: stepIndex, text: delta });
      }
      if (stepState === AntigravityStepStateName.Done) {
        const whole = state.stepText.get(stepIndex);
        if (whole !== undefined && whole !== "") {
          state.emittedTextSteps.add(stepIndex);
          state.text += whole;
          push({ kind: "text", text: whole });
        }
      }
      return;
    }
    if (stepType === AntigravityStepTypeName.Tool) {
      handleToolStep(step, state, push);
    }
    return;
  }
  if (event === AntigravityStreamEventName.Result) {
    const result = obj(row[AntigravityJson.Result]);
    const id = asSessionId(str(result[AntigravityJson.ConversationId]) ?? PromptText.Empty);
    if (id !== null && id !== state.sessionId) {
      state.sessionId = id;
      push({ kind: "session", id, checkpoint: null });
    }
    const status = str(result[AntigravityJson.Status]);
    state.resultStatus = status;
    state.resultError = str(result[AntigravityJson.Error]);
    if (status === AntigravityResultStatusName.Success) {
      const response = str(result[AntigravityJson.Response]) ?? PromptText.Empty;
      if (response !== "" && state.emittedTextSteps.size === 0) {
        state.text = response;
        push({ kind: "text", text: response });
      }
      const structured = result[AntigravityJson.StructuredOutput];
      if (structured !== undefined && isJsonValue(structured)) {
        state.output = structured;
        push({ kind: "output", value: structured });
      }
      const numTurns = num(result[AntigravityJson.NumTurns]);
      if (numTurns !== null && numTurns > state.turns && state.usages.length === 0) {
        state.turns = numTurns;
      }
    }
  }
}

interface EventQueue<T> {
  readonly iterable: AsyncIterable<T>;
  push(item: T): void;
  close(): void;
}

function eventQueue<T>(): EventQueue<T> {
  const items: T[] = [];
  const waiters: Array<(result: IteratorResult<T>) => void> = [];
  let closed = false;
  return {
    push(item) {
      if (closed) {
        return;
      }
      const next = waiters.shift();
      if (next !== undefined) {
        next({ value: item, done: false });
      } else {
        items.push(item);
      }
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      for (const waiter of waiters.splice(0)) {
        waiter({ value: undefined, done: true });
      }
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({
        next() {
          if (items.length > 0) {
            return Promise.resolve({ value: items.shift() as T, done: false });
          }
          if (closed) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise<IteratorResult<T>>((resolve) => waiters.push(resolve));
        },
      }),
    },
  };
}

function toOutput(state: StreamState): AgentOutput {
  return {
    text: state.text,
    output: state.output,
    sessionId: state.sessionId,
    checkpoint: null,
    turns: state.turns,
    usage: state.usages,
    model: state.model,
  };
}

function endResult(code: number | null, signal: string | null, stderrTail: string, cancelled: boolean, state: StreamState): Result<AgentEnd, RunFailure> {
  if (cancelled) {
    return fail({ kind: "cancelled", message: "the agent run was cancelled" });
  }
  if (state.resultStatus !== null && state.resultStatus !== AntigravityResultStatusName.Success) {
    const reason = state.resultError ?? state.resultStatus;
    return fail({ kind: "exit", message: reason, code, signal, stderrTail });
  }
  if (code !== 0) {
    return fail({ kind: "exit", message: EngineMessage.Exit, code, signal, stderrTail });
  }
  return ok({ output: toOutput(state), stderrTail });
}

export function antigravityAgentEngine(engineOptions: AntigravityAgentEngineOptions = {}): AgentEngineImpl<"antigravity"> {
  const spawnFn = engineOptions.spawn ?? defaultSpawn;
  const killGroupFn = engineOptions.killGroup ?? defaultKillGroup;
  const platform = engineOptions.platform ?? process.platform;
  const binary = engineOptions.binary ?? ANTIGRAVITY_BINARY;

  return {
    harness: ANTIGRAVITY_ID,

    describe(input: AgentRunInput): Result<SdkPlan, RunFailure> {
      return ok({
        engine: Engine.Sdk,
        entry: binary,
        harness: ANTIGRAVITY_ID,
        options: {
          model: input.start.model ?? null,
          effort: input.start.effort ?? null,
          hasOutputSchema: input.start.outputSchema !== undefined,
          hasResume: input.start.resume !== undefined,
        },
        env: {
          kind: input.options.env.kind,
          inject: [],
          strip: [],
          set: Object.keys(input.options.env.set),
        },
        cwd: { kind: "given", retain: null },
        confinement: input.confinement,
        notes: [],
      });
    },

    start(input: AgentRunInput): AgentEngineRun {
      const queue = eventQueue<AgentEvent>();
      const state = newStreamState(input.start.model);
      const decoder = new TextDecoder();
      const args = buildAntigravityAgentArgs(input);
      let buffer = "";
      let stderrTail = "";
      let cancelled = false;
      let settled = false;
      let tree: AgentTree = AgentTree.Gone;
      let pendingKill: Promise<void> = Promise.resolve();
      let resolveDone: (result: Result<AgentEnd, RunFailure>) => void = () => {};
      const done = new Promise<Result<AgentEnd, RunFailure>>((resolve) => {
        resolveDone = resolve;
      });

      const finish = (result: Result<AgentEnd, RunFailure>): void => {
        if (settled) {
          return;
        }
        settled = true;
        void pendingKill.then(() => {
          queue.close();
          resolveDone(result);
        });
      };

      const child = spawnFn(binary, args, {
        cwd: input.options.dirs.cwd,
        env: input.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const flushLine = (rawLine: string): void => {
        const line = rawLine.trim();
        if (line !== "") {
          processAntigravityStreamLine(input.redact(line), state, (event) => queue.push(event));
        }
      };

      const cancel = (): void => {
        if (settled || cancelled) {
          return;
        }
        cancelled = true;
        const pid = child.pid;
        if (typeof pid === "number" && pid > 0 && platform !== "win32") {
          pendingKill = killGroupFn(-pid, "SIGTERM").then((okSignal) => {
            if (!okSignal && !child.kill("SIGTERM")) {
              tree = AgentTree.Unconfirmed;
            }
          });
          return;
        }
        if (!child.kill("SIGTERM")) {
          tree = AgentTree.Unconfirmed;
        }
      };

      const onAbort = (): void => cancel();
      if (input.signal.aborted) {
        cancel();
      } else {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      queue.push({ kind: "started", engine: Engine.Sdk });

      child.stdout?.on("error", () => {});
      child.stdout?.on("data", (chunk) => {
        buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        for (;;) {
          const idx = buffer.indexOf("\n");
          if (idx < 0) {
            break;
          }
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          flushLine(line);
        }
      });

      child.stderr?.on("error", () => {});
      child.stderr?.on("data", (chunk) => {
        const piece = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        stderrTail = input.redact(`${stderrTail}${piece}`).slice(-4096);
      });

      child.stdin?.on("error", () => {});
      if (!cancelled) {
        child.stdin?.write(antigravityUserMessage(input.start.instructions, input.start.prompt));
        child.stdin?.end();
      }

      child.on("error", (err) => {
        input.signal.removeEventListener("abort", onAbort);
        const code = (err as NodeJS.ErrnoException).code;
        const reason = code === "ENOENT" ? UnavailableReason.BinaryMissing : UnavailableReason.SpawnFailed;
        finish(fail({ kind: "unavailable", message: input.redact(err.message), reason }));
      });

      child.on("close", (code, signal) => {
        input.signal.removeEventListener("abort", onAbort);
        const tail = buffer + decoder.decode();
        buffer = "";
        flushLine(tail);
        finish(endResult(code, signal, stderrTail, cancelled, state));
      });

      return {
        events: queue.iterable,
        cancel,
        done,
        tree: () => tree,
      };
    },
  };
}
