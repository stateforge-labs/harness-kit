import { obj, type Row } from "../../../core/rows.ts";
import { CompactionStatus, ContentType, MessageType, SILENT_TYPES, ToolState } from "./stored-constants.ts";

const list = (value: unknown): readonly Row[] => (Array.isArray(value) ? value.map((item: unknown) => obj(item)) : []);

function without(row: Row, ...names: readonly string[]): Row {
  return Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));
}

function briefError(row: Row): Row {
  return row["error"] === undefined ? row : { ...row, error: without(obj(row["error"]), "response") };
}

function finishedTool(part: Row): boolean {
  const status = obj(part["state"])["status"];
  return part["type"] !== ContentType.Tool || status === ToolState.Completed || status === ToolState.Failed;
}

const said = (part: Row): boolean => part["type"] !== ContentType.Text || part["text"] !== "";

const briefPart = (part: Row): Row => (part["type"] === ContentType.Tool ? { ...part, state: briefError(obj(part["state"])) } : part);

function keptAssistant(row: Row): Row | null {
  const content = list(row["content"]);
  if (obj(row["time"])["completed"] === undefined || !content.every(finishedTool)) {
    return null;
  }
  const kept = content.filter(said).map(briefPart);
  return kept.length === 0 ? null : briefError({ ...without(row, "snapshot", "retry"), content: kept });
}

/** What of a message of the library is stored, null for nothing: only what is finished, so that no tool call is kept without its result. A type it does not know is given back whole, for the shape check to refuse. */
export function keptPart(value: unknown): Row | null {
  const row = obj(value);
  const type = row["type"];
  if (SILENT_TYPES.has(type)) {
    return null;
  }
  if (type === MessageType.Assistant) {
    return keptAssistant(row);
  }
  if (type === MessageType.Compaction) {
    return row["status"] === CompactionStatus ? without(row, "native") : null;
  }
  return row;
}
