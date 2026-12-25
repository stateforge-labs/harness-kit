// How a run ends when the model API or the program says no: by the type of the error, its status and the limit of an account.
import { describe, expect, test } from "bun:test";
import { claudeSdkEngine } from "../../../src/claude/engines/sdk.ts";
import { claudeMessages, fakeClaudeQuery } from "../../../src/testing/index.ts";
import { collect, runInput } from "./support.ts";

const RESETS_AT = 1_798_300_000;
const OPENS_AT = "2026-12-26T15:46:40.000Z";

const failed = (error: string | undefined, status: number | null) => [
  claudeMessages.assistantText("API Error", undefined, error === undefined ? {} : { error }),
  claudeMessages.resultSuccess("API Error", { is_error: true, api_error_status: status }),
];

const rejected = claudeMessages.rateLimit({ rate_limit_info: { status: "rejected", resetsAt: RESETS_AT, rateLimitType: "five_hour" } });

async function failureOf(messages: readonly unknown[]) {
  const engine = claudeSdkEngine({ query: fakeClaudeQuery([claudeMessages.init(), ...messages]) });
  const { end } = await collect(engine.start(runInput({})));
  return end.ok ? null : end.failure;
}

const CASES: readonly (readonly [string, readonly unknown[], Record<string, unknown>])[] = [
  ["a billing error", failed("billing_error", 400), { kind: "no-credit" }],
  ["a status that asks for payment", failed("unknown", 402), { kind: "no-credit" }],
  ["a rate limit", failed("rate_limit", 429), { kind: "limit-reached", opensAt: null }],
  ["a rate limit that says no status", failed("rate_limit", null), { kind: "limit-reached", opensAt: null }],
  ["a rate limit of an account that says when it opens", [rejected, ...failed("rate_limit", 429)], { kind: "limit-reached", opensAt: OPENS_AT }],
  ["a rejected account with an untyped error", [rejected, ...failed("unknown", null)], { kind: "limit-reached", opensAt: OPENS_AT }],
  ["an overloaded error", failed("overloaded", null), { kind: "overloaded" }],
  ["the status of an overloaded server", failed("server_error", 529), { kind: "overloaded" }],
  ["another server error", failed("server_error", 500), { kind: "exit" }],
  ["another server error although an account was rejected", [rejected, ...failed("server_error", 500)], { kind: "exit" }],
  ["a later answer that went through after a rejection", [rejected, claudeMessages.assistantText("ok"), ...failed(undefined, null)], { kind: "exit" }],
  ["a status that refuses the key", failed("authentication_failed", 401), { kind: "auth-rejected" }],
  ["a budget that is reached", [claudeMessages.resultMaxTurns({ subtype: "error_max_budget_usd", terminal_reason: "budget_exhausted", errors: ["Reached maximum budget ($1)"] })], { kind: "budget-reached" }],
];

describe("the end of a run the model API or the program refused", () => {
  for (const [name, messages, expected] of CASES) {
    test(`${name} ends as ${String(expected["kind"])}`, async () => {
      expect(await failureOf(messages)).toMatchObject(expected);
    });
  }

  test("an ordinary run with a warning about a limit ends ok", async () => {
    expect(await failureOf([claudeMessages.rateLimit(), claudeMessages.assistantText("ok"), claudeMessages.resultSuccess("ok")])).toBeNull();
  });
});
