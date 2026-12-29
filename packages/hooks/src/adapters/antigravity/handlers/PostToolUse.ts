import { AntigravityHook } from "../names.ts";
import { label, type EventHandler } from "./types.ts";

export const handler: EventHandler = {
  event: AntigravityHook.PostToolUse,
  meta: (p) => ({ model: label(p.modelName) }),
};
