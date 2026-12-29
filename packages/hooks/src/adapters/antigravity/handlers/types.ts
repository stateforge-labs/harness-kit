import type { MetaValue } from "../../../core/event.ts";
import type { EventHandler, HookPayload } from "../../shared.ts";

export type { EventHandler, HookPayload };

export const label = (v: unknown): MetaValue => (typeof v === "string" && v !== "" ? v : null);
