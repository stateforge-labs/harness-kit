// What the model request of the agent engine carries for each effort word of the command line, model by model.
import { CLAUDE_PROFILE } from "../../src/claude/profile.ts";
import { measuredValue } from "../../src/core/evidence.ts";
import type { Effort } from "../../src/core/run.ts";
import { messagesTextStream } from "../../src/testing/index.ts";
import { recordingMessagesApi } from "../../test/agent/integration/recording-messages-api.ts";
import { COUNT_ONCE, inWorld, optionsFor, runAgent } from "./claude-world.ts";

export const EFFORT_WORDS: readonly string[] = measuredValue(CLAUDE_PROFILE.effort.accepted) ?? [];

/** `null` is a run that names no model, so the program picks its own. */
export const EFFORT_MODELS: readonly (string | null)[] = [null, "claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5-20251001"];

export interface EffortSeen {
  readonly model: string | null;
  readonly word: string | null;
  readonly sent: string | null;
  readonly carried: string | null;
}

export async function carriedEffort(model: string | null, word: string | null): Promise<EffortSeen> {
  return inWorld(async (world) => {
    const api = await recordingMessagesApi([messagesTextStream("done")]);
    const start = { ...COUNT_ONCE, ...(model === null ? {} : { model }), ...(word === null ? {} : { effort: word as Effort }) };
    await runAgent(optionsFor(world, api.baseUrl), start);
    await api.close();
    const body = api.requests[0]?.body;
    const output = body?.["output_config"] as { effort?: string } | undefined;
    return { model, word, sent: typeof body?.["model"] === "string" ? body["model"] : null, carried: output?.effort ?? null };
  });
}

/** The words that some model got unchanged in its request. */
export function arrivedWords(seen: readonly EffortSeen[]): readonly string[] {
  return EFFORT_WORDS.filter((word) => seen.some((row) => row.word === word && row.carried === word));
}
