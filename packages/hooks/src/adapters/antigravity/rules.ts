import type { Rules } from "../../core/policy.ts";

export const SESSION_START_RULES = `Delegation rules (harness-hooks server):
- Delegate independent lookups or broad searches in parallel when you only need a short conclusion; do trivial lookups yourself.
- Brief = goal, exact paths, return format with a word limit, tool-call budget, stop condition. Never paste conversation history.`;

export const SUBAGENT_START_RULES = `Subagent rules (harness-hooks server):
- Return a short, structured result; honour any word limit in your brief.
- Read file ranges, not whole files. Stay inside the tool-call budget in your brief and stop when done.
- Do not spawn further agents unless the brief says so.`;

export const antigravityRules: Rules = {
  sessionStart: SESSION_START_RULES,
  subagentStart: SUBAGENT_START_RULES,
};
