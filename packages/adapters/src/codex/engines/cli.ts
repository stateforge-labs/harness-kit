import { dirname, join } from "node:path";
import { measuredValue } from "../../core/evidence.ts";
import type { RunFailure } from "../../core/failure.ts";
import { asSessionId } from "../../core/session.ts";
import { fail, ok, type Result } from "../../core/result.ts";
import { ToolClass } from "../../constants.ts";
import { Engine, UnsupportedReason } from "../../core/capability.ts";
import { CostBasis, EngineCapability, EngineMessage, EngineReason, PromptText } from "../../core/engine-constants.ts";
import { budgetOf, checkArgv, exitFailure, gatesFor, modelFlag, neutralOrNative, NO_USAGE, unparsable } from "../../core/kit.ts";
import { arr, isJsonValue, num, obj, parseRow, str, type Row } from "../../core/rows.ts";
import type { TokenUsage } from "../../core/run.ts";
import { cliEngine } from "../../engine/cli.ts";
import type { AfterContext, EngineEvent, EngineInput, Invocation } from "../../driver/port.ts";
import { CODEX_CAPABILITIES } from "../capabilities.ts";
import { CODEX_BINARY } from "../exec.ts";
import { codexPolicy } from "../policy.ts";
import { CodexCli, CodexFile, CodexJson, CodexStdout } from "../constants.ts";
import { CODEX_PROFILE } from "../profile.ts";

function schemaPath(outFile: string): string {
  return join(dirname(outFile), CodexFile.Schema);
}

function codexArgs(input: EngineInput<"codex">, effort: string | null, policy: readonly string[]): string[] {
  const { options } = input;
  return [
    CodexCli.Exec,
    ...(options.persist ? [] : [CodexCli.Ephemeral]),
    ...policy,
    CodexCli.Color,
    CodexCli.ColorNever,
    CodexCli.Json,
    ...modelFlag(CodexCli.Model, options.model),
    ...(effort === null ? [] : [CodexCli.Config, `${CodexCli.ReasoningEffortKey}=${effort}`]),
    ...(options.outputSchema === undefined ? [] : [CodexCli.OutputSchema, schemaPath(input.outFile)]),
    CodexCli.Output,
    input.outFile,
    CodexCli.Stdin,
  ];
}

function usageOf(row: Row): TokenUsage {
  const usage = obj(row[CodexJson.Usage]);
  const input = num(usage[CodexJson.InputTokens]);
  const output = num(usage[CodexJson.OutputTokens]);
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: num(usage[CodexJson.CachedInputTokens]),
    cacheWriteTokens: num(usage[CodexJson.CacheWriteTokens]),
    reasoningTokens: num(usage[CodexJson.ReasoningTokens]),
    totalTokens: input === null || output === null ? null : input + output,
  };
}

function mcpToolEvents(item: Row): readonly EngineEvent[] {
  const id = str(item[CodexJson.ItemId]);
  const server = str(item[CodexJson.Server]);
  const tool = str(item[CodexJson.Tool]);
  if (id === null || server === null || tool === null) {
    return [];
  }
  const args = item[CodexJson.Arguments];
  const call: EngineEvent = {
    kind: "tool-call",
    id,
    name: `${CodexJson.McpPrefix}${server}${CodexJson.McpSeparator}${tool}`,
    class: ToolClass.Other,
    target: null,
    args: isJsonValue(args) ? args : null,
  };
  const text = arr(obj(item[CodexJson.Result])[CodexJson.Content])
    .map((part) => str(part[CodexJson.Text]))
    .filter((part): part is string => part !== null)
    .join("\n");
  if (str(item[CodexJson.Status]) !== CodexJson.Completed) {
    return [call, { kind: "tool-result", id, result: null, error: str(item[CodexJson.Error]) ?? text }];
  }
  return [call, { kind: "tool-result", id, result: text, error: null }];
}

function codexLineEvents(line: string): readonly EngineEvent[] {
  const row = parseRow(line);
  if (row === null) {
    return [];
  }
  const type = str(row[CodexJson.Type]);
  if (type === CodexJson.ThreadStarted) {
    const id = asSessionId(str(row[CodexJson.ThreadId]) ?? PromptText.Empty);
    return id === null ? [] : [{ kind: "session", id }];
  }
  if (type === CodexJson.TurnCompleted) {
    return [{ kind: "usage", usage: usageOf(row) }];
  }
  if (type === CodexJson.ItemCompleted) {
    const item = obj(row[CodexJson.Item]);
    return str(item[CodexJson.Type]) === CodexJson.McpToolCall ? mcpToolEvents(item) : [];
  }
  return [];
}

function codexEvents(ctx: AfterContext): readonly EngineEvent[] {
  if (ctx.end.exit.code !== 0) {
    return [];
  }
  const text = ctx.outFileText === null ? PromptText.Empty : ctx.outFileText.trim();
  if (text === PromptText.Empty) {
    return [{ kind: "failure", failure: unparsable(EngineReason.EmptyLastMessage) }];
  }
  const schema = ctx.input.options.outputSchema;
  const row = schema === undefined ? null : parseRow(text);
  if (schema !== undefined && (row === null || !isJsonValue(row))) {
    return [{ kind: "failure", failure: unparsable(EngineReason.NotJson) }];
  }
  const structured = row !== null && isJsonValue(row) ? [{ kind: "output" as const, value: row }] : [];
  const session = asSessionId(ctx.stdoutTail.match(CodexStdout.Session)?.[1] ?? PromptText.Empty);
  const model = ctx.stdoutTail.match(CodexStdout.Model)?.[1];
  const tokens = ctx.stdoutTail.match(CodexStdout.Tokens)?.[1];
  return [
    { kind: "final", text },
    ...structured,
    ...(tokens === undefined ? [] : [{ kind: "usage" as const, usage: { ...NO_USAGE, totalTokens: Number(tokens.replace(CodexStdout.Grouping, PromptText.Empty)) } }]),
    { kind: "cost", cost: { usd: null, basis: CostBasis.Unavailable } },
    ...(model === undefined ? [] : [{ kind: "model" as const, model }]),
    ...(session === null ? [] : [{ kind: "session" as const, id: session }]),
  ];
}

export const codexCli = cliEngine<"codex">({
  invocation(input): Result<Invocation, RunFailure> {
    const gate = gatesFor(CODEX_CAPABILITIES, input.options);
    if (gate !== null) {
      return fail(gate);
    }
    if (input.options.maxTurns !== undefined) {
      return fail({ kind: "unsupported", message: EngineMessage.Unsupported, capability: EngineCapability.MaxTurns, engine: Engine.Cli, why: UnsupportedReason.HarnessLimit });
    }
    const effort = neutralOrNative(input.options.effort, measuredValue(CODEX_PROFILE.effort.accepted));
    if (!effort.ok) {
      return fail(effort.failure);
    }
    const policy = codexPolicy({ tools: input.options.tools, credentialMode: input.credential.mode });
    if (!policy.ok) {
      return fail(policy.failure);
    }
    const args = codexArgs(input, effort.value, policy.value.args);
    const over = checkArgv(args, budgetOf(input.options, CODEX_PROFILE));
    if (over !== null) {
      return fail(over);
    }
    const schema = input.options.outputSchema;
    const invocation: Invocation = {
      program: CODEX_BINARY,
      args,
      stdin: `${input.instructions}${PromptText.Separator}${input.input}`,
      outFile: input.outFile,
      argvCarries: [],
      env: policy.value.env,
      ...(schema === undefined ? {} : { files: { [schemaPath(input.outFile)]: JSON.stringify(schema) } }),
    };
    return ok(invocation);
  },

  parseLine: codexLineEvents,

  after: (ctx) => Promise.resolve(codexEvents(ctx)),
});
