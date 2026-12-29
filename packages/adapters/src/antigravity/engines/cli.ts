import { measuredValue } from "../../core/evidence.ts";
import type { RunFailure } from "../../core/failure.ts";
import { fail, ok, type Result } from "../../core/result.ts";
import { asSessionId } from "../../core/session.ts";
import { CostBasis, EngineMessage, PromptText } from "../../core/engine-constants.ts";
import { budgetOf, checkArgv, gatesFor, modelFlag, neutralOrNative, unparsable } from "../../core/kit.ts";
import { isJsonValue, num, obj, parseRow, str, type Row } from "../../core/rows.ts";
import { cliEngine } from "../../engine/cli.ts";
import type { CleanupContext, EngineEvent, EngineInput, Invocation, PolicyApplied } from "../../driver/port.ts";
import { ANTIGRAVITY_CAPABILITIES } from "../capabilities.ts";
import {
  AntigravityCli,
  AntigravityJson,
  AntigravityResultStatusName,
  AntigravityStepStateName,
  AntigravityStepTypeName,
  AntigravityStreamEventName,
} from "../constants.ts";
import { ANTIGRAVITY_BINARY } from "../id.ts";
import { antigravityPolicy } from "../policy.ts";
import { ANTIGRAVITY_PROFILE } from "../profile.ts";
import { antigravityToolClass, antigravityToolTarget } from "../tools.ts";
import { extractAntigravityMcpCall } from "../mcp-call.ts";
import { tokenUsageFromAntigravity } from "../usage.ts";

export function antigravityUserMessage(instructions: string, input: string): string {
  const content = instructions === PromptText.Empty ? input : `${instructions}${PromptText.Separator}${input}`;
  return `${JSON.stringify({ [AntigravityJson.Event]: AntigravityStreamEventName.User, [AntigravityJson.Message]: { [AntigravityJson.Content]: content } })}\n`;
}

export function toolErrorMessage(raw: unknown): string | null {
  if (typeof raw === "string") {
    return raw === "" ? null : raw;
  }
  const row = obj(raw);
  return str(row[AntigravityJson.Message]) ?? str(row[AntigravityJson.Type]);
}

function antigravityArgs(input: EngineInput<"antigravity">, policy: PolicyApplied, effort: string | null): string[] {
  const { options } = input;
  return [
    AntigravityCli.InputFormat,
    AntigravityCli.FormatStreamJson,
    AntigravityCli.OutputFormat,
    AntigravityCli.FormatStreamJson,
    AntigravityCli.NoServer,
    ...policy.args,
    ...modelFlag(AntigravityCli.Model, options.model),
    ...(effort === null ? [] : [AntigravityCli.Effort, effort]),
    ...(options.outputSchema === undefined ? [] : [AntigravityCli.JsonSchema, JSON.stringify(options.outputSchema)]),
  ];
}

function stepToolEvents(step: Row): readonly EngineEvent[] {
  const state = str(step[AntigravityJson.State]);
  if (state !== AntigravityStepStateName.Done && state !== AntigravityStepStateName.Error) {
    return [];
  }
  const info = obj(step[AntigravityJson.ToolInfo]);
  const rawName = str(info[AntigravityJson.Name]) ?? str(step[AntigravityJson.ToolName]);
  if (rawName === null) {
    return [];
  }
  const stepIndex = num(step[AntigravityJson.StepIndex]);
  const id = `step-${stepIndex ?? 0}`;
  const rawParams = obj(info[AntigravityJson.Parameters]);
  const mcp = extractAntigravityMcpCall(rawName, rawParams);
  const name = mcp === null ? rawName : mcp.tool;
  const params = mcp === null ? rawParams : mcp.args;
  const args = isJsonValue(params) ? params : null;
  const errMsg = toolErrorMessage(info[AntigravityJson.Error]) ?? (state === AntigravityStepStateName.Error ? AntigravityStepStateName.Error : null);
  const output = str(info[AntigravityJson.Output]);
  return [
    {
      kind: "tool-call",
      id,
      name,
      class: antigravityToolClass(rawName),
      target: antigravityToolTarget(params),
      args,
    },
    {
      kind: "tool-result",
      id,
      result: errMsg === null ? output : null,
      error: errMsg,
    },
  ];
}

function resultEvents(payload: Row): readonly EngineEvent[] {
  const status = str(payload[AntigravityJson.Status]);
  const conversationId = asSessionId(str(payload[AntigravityJson.ConversationId]) ?? PromptText.Empty);
  const events: EngineEvent[] = [];
  if (conversationId !== null) {
    events.push({ kind: "session", id: conversationId });
  }
  if (status !== AntigravityResultStatusName.Success) {
    const reason = str(payload[AntigravityJson.Error]) ?? status ?? EngineMessage.Unparsable;
    events.push({ kind: "failure", failure: unparsable(reason) });
    return events;
  }
  events.push({ kind: "final", text: str(payload[AntigravityJson.Response]) ?? PromptText.Empty });
  const structured = payload[AntigravityJson.StructuredOutput];
  if (structured !== undefined && isJsonValue(structured)) {
    events.push({ kind: "output", value: structured });
  }
  if (AntigravityJson.Usage in payload) {
    events.push({ kind: "usage", usage: tokenUsageFromAntigravity(payload[AntigravityJson.Usage]) });
  }
  events.push({ kind: "cost", cost: { usd: null, basis: CostBasis.Unavailable } });
  return events;
}

export function parseAntigravityLine(line: string): readonly EngineEvent[] {
  const row = parseRow(line);
  if (row === null) {
    return [];
  }
  const event = str(row[AntigravityJson.Event]);
  if (event === AntigravityStreamEventName.Init) {
    const out: EngineEvent[] = [];
    const session = asSessionId(str(row[AntigravityJson.ConversationId]) ?? PromptText.Empty);
    if (session !== null) {
      out.push({ kind: "session", id: session });
    }
    const model = str(obj(row[AntigravityJson.Init])[AntigravityJson.Model]);
    if (model !== null) {
      out.push({ kind: "model", model });
    }
    return out;
  }
  if (event === AntigravityStreamEventName.StepUpdate) {
    const step = obj(row[AntigravityJson.StepUpdate]);
    const stepType = str(step[AntigravityJson.StepType]);
    if (stepType === AntigravityStepTypeName.AgentResponse) {
      const delta = str(step[AntigravityJson.TextDelta]);
      return delta === null ? [] : [{ kind: "text", text: delta }];
    }
    if (stepType === AntigravityStepTypeName.Tool) {
      return stepToolEvents(step);
    }
    return [];
  }
  if (event === AntigravityStreamEventName.Result) {
    return resultEvents(obj(row[AntigravityJson.Result]));
  }
  return [];
}

function conversationIdFromStdout(stdout: string): string | null {
  for (const line of stdout.split("\n")) {
    const row = parseRow(line);
    if (row === null) {
      continue;
    }
    const id = str(row[AntigravityJson.ConversationId]) ?? str(obj(row[AntigravityJson.Result])[AntigravityJson.ConversationId]);
    if (id !== null) {
      return id;
    }
  }
  return null;
}

async function cleanupConversation(ctx: CleanupContext): Promise<void> {
  if (ctx.input.options.persist) {
    return;
  }
  const id = conversationIdFromStdout(ctx.stdoutTail);
  if (id === null) {
    return;
  }
  const spawned = await ctx.io.runner({
    program: ctx.input.program,
    args: [AntigravityCli.Conversations, AntigravityCli.Clean, AntigravityCli.Yes, id],
    env: ctx.input.env,
    cwd: ctx.input.cwd,
    stdin: null,
  });
  if (spawned.ok) {
    await spawned.value.exited;
  }
}

export const antigravityCli = cliEngine<"antigravity">({
  invocation(input): Result<Invocation, RunFailure> {
    const gate = gatesFor(ANTIGRAVITY_CAPABILITIES, input.options);
    if (gate !== null) {
      return fail(gate);
    }
    const effort = neutralOrNative(input.options.effort, measuredValue(ANTIGRAVITY_PROFILE.effort.accepted));
    if (!effort.ok) {
      return fail(effort.failure);
    }
    const policy = antigravityPolicy({ tools: input.options.tools, credentialMode: input.credential.mode });
    if (!policy.ok) {
      return fail(policy.failure);
    }
    const args = antigravityArgs(input, policy.value, effort.value);
    const over = checkArgv(args, budgetOf(input.options, ANTIGRAVITY_PROFILE));
    if (over !== null) {
      return fail(over);
    }
    return ok({
      program: ANTIGRAVITY_BINARY,
      args,
      stdin: antigravityUserMessage(input.instructions, input.input),
      outFile: null,
      argvCarries: [],
      env: policy.value.env,
    });
  },

  parseLine: parseAntigravityLine,
  cleanup: cleanupConversation,
});
