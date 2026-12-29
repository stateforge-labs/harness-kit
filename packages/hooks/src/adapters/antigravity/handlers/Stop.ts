import { TerminationReason } from "../enums.ts";
import { AntigravityHook } from "../names.ts";
import { label, type EventHandler } from "./types.ts";

export const handler: EventHandler = {
  event: AntigravityHook.Stop,
  meta: (p) => {
    const parsed = TerminationReason.safeParse(p.terminationReason);
    return { model: label(p.modelName), reason: parsed.success ? parsed.data : null };
  },
};
