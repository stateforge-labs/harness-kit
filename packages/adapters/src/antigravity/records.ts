import { Harness, type HarnessId } from "@stateforge-labs/harness-hooks";
import { observeEnum, tallyUnknown, type Issue, type Parsed, type Site, type Unknowns } from "../core/issues.ts";
import { arr, num, obj, parseJson, parseRow, stamp, str, type Row } from "../core/rows.ts";
import {
  AntigravityMatch,
  AntigravityTranscriptField,
  AntigravityTranscriptSourceName,
  AntigravityTranscriptTypeName,
} from "./constants.ts";
import {
  AntigravityTranscriptSource,
  AntigravityTranscriptStatus,
  AntigravityTranscriptType,
} from "./enums.ts";

const HARNESS: HarnessId = Harness.Antigravity;

export interface AntigravityToolUse {
  readonly name: string;
  readonly args: Row;
}

export interface AntigravityBase {
  readonly row: Row;
  readonly stepIndex: number | null;
  readonly at: number | null;
  readonly source: string | null;
  readonly status: string | null;
  readonly truncatedFields: readonly string[];
}

export type AntigravityRecord =
  | (AntigravityBase & { readonly kind: "user-input"; readonly content: string })
  | (AntigravityBase & {
      readonly kind: "planner-response";
      readonly content: string;
      readonly thinking: string | null;
      readonly toolCalls: readonly AntigravityToolUse[];
      readonly model: string | null;
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly cacheReadTokens: number | null;
    })
  | (AntigravityBase & {
      readonly kind: "generic";
      readonly content: string;
      readonly exitCode: number | null;
    })
  | (AntigravityBase & { readonly kind: "system-message"; readonly content: string });

const figure = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && n >= 0 ? n : null;
};

function truncatedFieldsOf(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function unwrapArgs(raw: unknown): Row {
  const record = obj(raw);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") {
      const parsed = parseJson(value);
      out[key] = parsed === undefined ? value : parsed;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function toolCallsOf(value: unknown): readonly AntigravityToolUse[] {
  return arr(value).flatMap((entry) => {
    const name = str(entry[AntigravityTranscriptField.Name]);
    if (name === null) {
      return [];
    }
    return [{ name, args: unwrapArgs(entry[AntigravityTranscriptField.Args]) }];
  });
}

function build(type: AntigravityTranscriptType, base: AntigravityBase, row: Row): AntigravityRecord {
  const content = str(row[AntigravityTranscriptField.Content]) ?? "";
  if (type === AntigravityTranscriptTypeName.UserInput) {
    return { ...base, kind: "user-input", content };
  }
  if (type === AntigravityTranscriptTypeName.PlannerResponse) {
    return {
      ...base,
      kind: "planner-response",
      content,
      thinking: str(row[AntigravityTranscriptField.Thinking]),
      toolCalls: toolCallsOf(row[AntigravityTranscriptField.ToolCalls]),
      model: str(row[AntigravityTranscriptField.Model]),
      inputTokens: figure(row[AntigravityTranscriptField.InputTokens]),
      outputTokens: figure(row[AntigravityTranscriptField.OutputTokens]),
      cacheReadTokens: figure(row[AntigravityTranscriptField.CacheReadTokens]),
    };
  }
  if (type === AntigravityTranscriptTypeName.Generic) {
    return {
      ...base,
      kind: "generic",
      content,
      exitCode: num(row[AntigravityTranscriptField.ExitCode]),
    };
  }
  return { ...base, kind: "system-message", content };
}

export function parseAntigravityRecord(line: string): Parsed<AntigravityRecord> {
  const row = parseRow(line);
  if (row === null) {
    return { ok: false, reason: "not-json", type: null, row: null };
  }
  const type = str(row[AntigravityTranscriptField.Type]);
  const parsedType = type === null ? null : AntigravityTranscriptType.safeParse(type);
  if (parsedType === null || !parsedType.success) {
    return { ok: false, reason: "unknown-type", type, row };
  }
  const issues: Issue[] = [];
  const site = (path: string): Site => ({ harness: HARNESS, record: parsedType.data, path });
  const source = str(row[AntigravityTranscriptField.Source]);
  const status = str(row[AntigravityTranscriptField.Status]);
  observeEnum(AntigravityTranscriptSource, source ?? undefined, site(AntigravityTranscriptField.Source), issues);
  observeEnum(AntigravityTranscriptStatus, status ?? undefined, site(AntigravityTranscriptField.Status), issues);
  const base: AntigravityBase = {
    row,
    stepIndex: num(row[AntigravityTranscriptField.StepIndex]),
    at: stamp(row[AntigravityTranscriptField.CreatedAt]),
    source,
    status,
    truncatedFields: truncatedFieldsOf(row[AntigravityTranscriptField.TruncatedFields]),
  };
  return { ok: true, record: build(parsedType.data, base, row), issues };
}

export function readAntigravityRecords(lines: readonly string[]): {
  records: AntigravityRecord[];
  unknown: Unknowns;
  issues: Issue[];
} {
  const parsed = lines.filter((line) => line.trim() !== "").map(parseAntigravityRecord);
  const records: AntigravityRecord[] = [];
  const issues: Issue[] = [];
  for (const entry of parsed) {
    if (entry.ok) {
      records.push(entry.record);
      issues.push(...entry.issues);
    }
  }
  return { records, unknown: tallyUnknown(parsed), issues };
}

export function antigravityHumanPrompt(record: AntigravityRecord): string | null {
  if (record.kind !== "user-input" || record.source !== AntigravityTranscriptSourceName.UserExplicit) {
    return null;
  }
  const match = AntigravityMatch.UserRequest.exec(record.content);
  const text = (match?.[1] ?? record.content).trim();
  return text === "" ? null : text;
}

export function antigravityToolUses(record: AntigravityRecord): readonly AntigravityToolUse[] {
  return record.kind === "planner-response" ? record.toolCalls : [];
}

export function isAntigravityTruncated(record: AntigravityRecord): boolean {
  return record.truncatedFields.length > 0;
}
