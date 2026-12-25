import { str } from "../shared.ts";
import { UNNAMED_TOOL_ERROR } from "./enums.ts";

const messageOf = (error: unknown): unknown => (typeof error === "object" && error !== null ? (error as Record<string, unknown>).message : error);

/** The payload of a failed call with its error as the text the other harnesses carry in `error`. */
export function failedPayload(raw: Record<string, unknown>): Record<string, unknown> {
  return { ...raw, error: str(messageOf(raw.error)) ?? UNNAMED_TOOL_ERROR };
}
