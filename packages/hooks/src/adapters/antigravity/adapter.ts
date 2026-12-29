import { Harness, type NeutralEvent } from "../../core/event.ts";
import type { NeutralReply } from "../../core/reply.ts";
import type { Common, Decoded, HarnessAdapter } from "../../port.ts";
import { str, toolOf } from "../shared.ts";
import { handlers } from "./handlers/index.ts";
import { hasSchema, jsonSchemas, validate } from "./index.ts";
import { kindOf } from "./neutral.ts";
import { encodeAntigravityOutput } from "./output.ts";
import { antigravityRules } from "./rules.ts";

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

const nameOf = (raw: Record<string, unknown>): string | undefined =>
  typeof raw.hookEventName === "string" ? raw.hookEventName : undefined;

const toolCallOf = (raw: Record<string, unknown>): { name?: unknown; id?: unknown; args?: unknown } | undefined =>
  isObject(raw.toolCall) ? raw.toolCall : undefined;

const commonAntigravity = (raw: Record<string, unknown>): Common => ({
  event: raw.hookEventName,
  session_id: raw.conversationId,
  agent_id: undefined,
  agent_type: undefined,
  tool_name: toolCallOf(raw)?.name,
});

export const antigravity: HarnessAdapter = {
  id: Harness.Antigravity,
  rules: antigravityRules,

  decode(raw): Decoded {
    const native = nameOf(raw);
    const h = native ? handlers.get(native) : undefined;
    if (!native || !h || !hasSchema(h.event)) return { event: null, known: false, missing: [], wrong_type: [], meta: {} };
    const v = validate(raw) ?? { missing: [], wrong_type: [] };
    const kind = kindOf(native);
    const event: NeutralEvent = { harness: Harness.Antigravity, kind, native, session: str(raw.conversationId) };
    const tc = toolCallOf(raw);
    if (tc) {
      const tool = toolOf(kind, tc.name, tc.id, tc.args);
      if (tool) event.tool = tool;
    }
    return { event, known: true, missing: v.missing, wrong_type: v.wrong_type, meta: h.meta(raw) };
  },

  encode(reply: NeutralReply, raw): unknown {
    return encodeAntigravityOutput(reply, nameOf(raw));
  },

  common: commonAntigravity,
  jsonSchemas,
};
