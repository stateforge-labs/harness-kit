import { z } from "zod";
import { parseJson } from "../../../core/rows.ts";
import { FailedReason, Message } from "./constants.ts";
import type { ChildMessage, ParentMessage } from "./protocol.ts";

const record = z.record(z.string(), z.json());

const CHILD_MESSAGE = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal(Message.Ready), tools: z.array(z.string()), session: z.string() }),
  z.strictObject({ type: z.literal(Message.ToolCall), ask: z.number().int(), name: z.string(), callId: z.string(), input: z.json() }),
  z.strictObject({ type: z.literal(Message.Event), event: z.string(), data: record }),
  z.strictObject({ type: z.literal(Message.CancelCall), ask: z.number().int() }),
  z.strictObject({ type: z.literal(Message.Request), ask: z.number().int(), retry: z.boolean() }),
  z.strictObject({ type: z.literal(Message.Ended) }),
  z.strictObject({ type: z.literal(Message.Record), piece: z.string(), more: z.boolean() }),
  z.strictObject({ type: z.literal(Message.Saved), order: z.array(z.string()) }),
  z.strictObject({ type: z.literal(Message.Failed), reason: z.enum(FailedReason), message: z.string(), error: record.nullable() }),
]);

/** One line of the child as a message, or null when it is anything else. */
export function readChildLine(line: string): ChildMessage | null {
  const checked = CHILD_MESSAGE.safeParse(parseJson(line));
  return checked.success ? (checked.data as ChildMessage) : null;
}

/** A message of the parent as its line. */
export function encodeLine(message: ParentMessage): string {
  return `${JSON.stringify(message)}\n`;
}
