import { maxTurnsReached } from "../../agent/ends.ts";
import { CostBasis, EngineMessage, EngineReason, PromptText } from "../../core/engine-constants.ts";
import { exitFailure, unparsable } from "../../core/kit.ts";
import { arr, count, isJsonValue, num, obj, parseRow, str, type Row } from "../../core/rows.ts";
import { asSessionId } from "../../core/session.ts";
import type { EngineEvent, ProcessExit } from "../../driver/port.ts";
import { ClaudeBlockType, ClaudeModelUsageField, ClaudeReason, ClaudeResultField, ClaudeRowField, ClaudeRowType, ClaudeUsageField } from "../constants.ts";
import { claudeToolClass, claudeToolTarget } from "../tools.ts";
import { SDK_STRUCTURED_OUTPUT_TOOL, SdkField, SdkMcp, SdkMessage, SdkReason, SdkSubtype } from "./sdk-constants.ts";

const NO_EXIT: ProcessExit = { code: null, signal: null };
const IGNORED: ReadonlySet<string> = new Set([ClaudeRowType.RateLimit]);

function sessionEvents(row: Row): readonly EngineEvent[] {
  const id = asSessionId(str(row[ClaudeResultField.SessionId]) ?? PromptText.Empty);
  return id === null ? [] : [{ kind: "session", id }];
}

function systemEvents(row: Row): readonly EngineEvent[] {
  if (str(row[SdkField.Subtype]) !== SdkSubtype.Init) {
    return [];
  }
  return arr(row[SdkField.McpServers])
    .filter((server) => str(server[SdkField.Status]) === SdkMcp.FailedStatus)
    .map((server): EngineEvent => ({
      kind: "failure",
      failure: { kind: "tool-server-failed", message: EngineMessage.ToolServerFailed, server: str(server[SdkField.Name]) ?? PromptText.Empty },
    }));
}

function assistantEvents(row: Row): readonly EngineEvent[] {
  const blocks = arr(obj(row[ClaudeRowField.Message])[ClaudeRowField.Content]);
  const events: EngineEvent[] = [];
  for (const block of blocks) {
    const text = str(block[ClaudeRowField.Text]);
    if (block[ClaudeRowField.Type] === ClaudeBlockType.Text && text !== null && text !== PromptText.Empty) {
      events.push({ kind: "text", text });
    }
    const name = str(block[SdkField.Name]);
    const id = str(block[SdkField.Id]);
    if (block[ClaudeRowField.Type] === ClaudeBlockType.ToolUse && id !== null && name !== null && name !== SDK_STRUCTURED_OUTPUT_TOOL) {
      const input = block[SdkField.Input];
      events.push({
        kind: "tool-call",
        id,
        name,
        class: claudeToolClass(name),
        target: claudeToolTarget(obj(input)),
        args: isJsonValue(input) ? input : null,
      });
    }
  }
  return [...events, ...sessionEvents(row)];
}

function resultText(block: Row): string {
  const content = block[SdkField.Content];
  if (typeof content === "string") {
    return content;
  }
  return arr(content)
    .map((part) => str(part[SdkField.Text]))
    .filter((text): text is string => text !== null)
    .join("\n");
}

function userEvents(row: Row): readonly EngineEvent[] {
  const blocks = arr(obj(row[ClaudeRowField.Message])[ClaudeRowField.Content]);
  return blocks
    .filter((block) => block[ClaudeRowField.Type] === ClaudeBlockType.ToolResult)
    .map((block): EngineEvent => {
      const text = resultText(block);
      const failed = block[SdkField.IsError] === true;
      return { kind: "tool-result", id: str(block[SdkField.ToolUseId]) ?? PromptText.Empty, result: failed ? null : text, error: failed ? text : null };
    });
}

function resultEvents(row: Row): readonly EngineEvent[] {
  if (str(row[SdkField.Subtype]) === SdkSubtype.MaxTurns) {
    return [{ kind: "failure", failure: maxTurnsReached(count(row[SdkField.NumTurns])) }];
  }
  if (str(row[SdkField.Subtype]) === SdkSubtype.StructuredRetries) {
    return [{ kind: "failure", failure: { kind: "unparsable", message: SdkMessage.StructuredRetries, reason: SdkReason.StructuredRetries } }];
  }
  if (row[ClaudeResultField.IsError] === true) {
    return [{ kind: "failure", failure: exitFailure(NO_EXIT, PromptText.Empty) }];
  }
  const refusedEvents: readonly EngineEvent[] = arr(row[SdkField.PermissionDenials]).map((denial): EngineEvent => ({
    kind: "tool-refused",
    id: str(denial[SdkField.ToolUseId]) ?? PromptText.Empty,
    name: str(denial[SdkField.ToolName]) ?? PromptText.Empty,
    reason: ClaudeReason.PermissionDenied,
  }));
  const structured = row[SdkField.StructuredOutput];
  const output = structured !== null && isJsonValue(structured) ? structured : null;
  const structuredEvents: readonly EngineEvent[] = output === null ? [] : [{ kind: "output", value: output }];
  const text = str(row[ClaudeResultField.Result]);
  const answer = output !== null && (text === null || text === PromptText.Empty) ? JSON.stringify(output) : text;
  if (answer === null) {
    return [{ kind: "failure", failure: unparsable(EngineReason.NoResult) }];
  }
  const modelUsage = obj(row[ClaudeResultField.ModelUsage]);
  const [firstModel] = Object.keys(modelUsage);
  const basis = firstModel === undefined ? null : obj(modelUsage[firstModel])[ClaudeModelUsageField.CostBasis];
  const usage = obj(row[ClaudeResultField.Usage]);
  const details = obj(usage[ClaudeUsageField.Details]);
  return [
    ...refusedEvents,
    { kind: "final", text: answer },
    ...structuredEvents,
    {
      kind: "usage",
      usage: {
        inputTokens: num(usage[ClaudeUsageField.Input]),
        outputTokens: num(usage[ClaudeUsageField.Output]),
        cacheReadTokens: num(usage[ClaudeUsageField.CacheRead]),
        cacheWriteTokens: num(usage[ClaudeUsageField.CacheWrite]),
        reasoningTokens: num(details[ClaudeUsageField.Thinking]),
        totalTokens: null,
      },
    },
    { kind: "cost", cost: { usd: num(row[ClaudeResultField.TotalCostUsd]), basis: basis === CostBasis.List ? CostBasis.List : CostBasis.Unreported } },
    ...(firstModel === undefined ? [] : [{ kind: "model" as const, model: firstModel }]),
    ...sessionEvents(row),
  ];
}

export function claudeLineEvents(line: string): readonly EngineEvent[] {
  if (line.trim() === PromptText.Empty) {
    return [];
  }
  const row = parseRow(line);
  if (row === null) {
    return [{ kind: "unrecognised", payload: line }];
  }
  const type = str(row[ClaudeRowField.Type]);
  if (type === ClaudeRowType.Assistant) {
    return assistantEvents(row);
  }
  if (type === ClaudeRowType.User) {
    return userEvents(row);
  }
  if (type === ClaudeRowType.System) {
    return systemEvents(row);
  }
  if (type === ClaudeRowType.Result) {
    return resultEvents(row);
  }
  if (type !== null && IGNORED.has(type)) {
    return [];
  }
  return [{ kind: "unrecognised", payload: row }];
}
