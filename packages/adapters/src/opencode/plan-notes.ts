import type { PlanNotesInput } from "../driver/port.ts";

export const OpenCodePlanNote = {
  InjectionUnmeasured: "opencode-credential-injection-unmeasured",
} as const;

export function opencodePlanNotes({ injected }: PlanNotesInput): readonly string[] {
  return injected.length > 0 ? [OpenCodePlanNote.InjectionUnmeasured] : [];
}
