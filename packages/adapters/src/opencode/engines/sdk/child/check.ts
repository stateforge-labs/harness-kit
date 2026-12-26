import { obj, parseJson, type Row } from "../../../../core/rows.ts";
import { FILE_MIMES, Message, Part, TOOL_NAME_CHARS } from "../constants.ts";
import type { ParentMessage } from "../protocol.ts";

type Check = (value: unknown) => boolean;

const text: Check = (value) => typeof value === "string";
const whole: Check = (value) => Number.isInteger(value);
const flag: Check = (value) => typeof value === "boolean";
const record: Check = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const nameChar = (char: string): boolean => TOOL_NAME_CHARS.includes(char);
const toolName: Check = (value) => typeof value === "string" && value !== "" && [...value].every(nameChar);

function fits(value: unknown, fields: Readonly<Record<string, Check>>): boolean {
  if (!record(value)) {
    return false;
  }
  const row = value as Row;
  const names = Object.keys(fields);
  const sameCount = Object.keys(row).length === names.length;
  return sameCount && names.every((name) => Object.hasOwn(row, name) && fields[name]?.(row[name]) === true);
}

const tool: Check = (value) => fits(value, { name: toolName, description: text, inputSchema: record });
const tools: Check = (value) => Array.isArray(value) && value.every(tool);

const textPart: Check = (value) => fits(value, { type: (type) => type === Part.Text, text });
const filePart: Check = (value) => fits(value, { type: (type) => type === Part.File, mime: (mime) => typeof mime === "string" && FILE_MIMES.includes(mime), data: text });
const part: Check = (value) => textPart(value) || filePart(value);
const content: Check = (value) => Array.isArray(value) && value.length > 0 && value.every(part);

const FIELDS: Readonly<Record<string, Readonly<Record<string, Check>>>> = {
  [Message.Restore]: { type: text, piece: text, more: flag },
  [Message.Init]: { type: text, entry: text, key: text, baseUrl: text, model: text, instructions: text, tools, cwd: text, configDir: text, effort: (value) => value === null || text(value), keep: flag, restore: (value) => value === null || record(value) },
  [Message.Prompt]: { type: text, text },
  [Message.Go]: { type: text, ask: whole, send: flag },
  [Message.Answer]: { type: text, ask: whole, ok: flag, content },
  [Message.Interrupt]: { type: text },
  [Message.Close]: { type: text },
};

/** One line of the parent as a message, or null when it is anything else. */
export function readParentLine(line: string): ParentMessage | null {
  const value = parseJson(line);
  const type = obj(value)["type"];
  if (typeof type !== "string" || !Object.hasOwn(FIELDS, type)) {
    return null;
  }
  return fits(value, FIELDS[type] ?? {}) ? (value as ParentMessage) : null;
}
