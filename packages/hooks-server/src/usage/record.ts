import { DecisionKind, type DecisionKindName } from "../decision.ts";
import {
  EFFORT_PATTERN,
  ISO_TIMESTAMP_PATTERN,
  MAX_COUNT,
  NAME_PATTERN,
  SHA256_HEX_PATTERN,
  PROJECT_MAX_CHARS,
  PROJECT_PATTERN,
  UUID_PATTERN,
  UsageKind,
  type UsageKindName,
} from "./constants.ts";

export interface UsageRecord {
  kind: UsageKindName;
  ts: string;
  uid: string | null;
  project: string | null;
  role: string | null;
  domain: string | null;
  session_key: string | null;
  agent_id: string | null;
  agent_type: string | null;
  requested_model: string | null;
  resolved_model: string | null;
  effort: string | null;
  started_at: string | null;
  stopped_at: string | null;
  duration_ms: number | null;
  tool_uses: number | null;
  tokens: number | null;
  decision: DecisionKindName | null;
  rule_id: string | null;
  policy_sha256: string | null;
  prompt_chars: number | null;
  prompt_sha256: string | null;
}

export type AgentFields = Omit<UsageRecord, "kind" | "ts">;

export function emptyFields(): AgentFields {
  return {
    uid: null,
    project: null,
    role: null,
    domain: null,
    session_key: null,
    agent_id: null,
    agent_type: null,
    requested_model: null,
    resolved_model: null,
    effort: null,
    started_at: null,
    stopped_at: null,
    duration_ms: null,
    tool_uses: null,
    tokens: null,
    decision: null,
    rule_id: null,
    policy_sha256: null,
    prompt_chars: null,
    prompt_sha256: null,
  };
}

const DECISIONS: readonly string[] = Object.values(DecisionKind);

const pattern =
  (re: RegExp) =>
  (v: unknown): string | null =>
    typeof v === "string" && re.test(v) ? v : null;
const name = pattern(NAME_PATTERN);
const uid = (v: unknown): string | null => (typeof v === "string" && UUID_PATTERN.test(v) ? v.toLowerCase() : null);
const project = (v: unknown): string | null => (typeof v === "string" && v.length <= PROJECT_MAX_CHARS && PROJECT_PATTERN.test(v) ? v : null);
const effort = pattern(EFFORT_PATTERN);
const digest = pattern(SHA256_HEX_PATTERN);
const stamp = (v: unknown): string | null => (typeof v === "string" && ISO_TIMESTAMP_PATTERN.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_COUNT ? v : null);
const decisionOf = (v: unknown): DecisionKindName | null => (typeof v === "string" && DECISIONS.includes(v) ? (v as DecisionKindName) : null);

export function sanitize(input: unknown): UsageRecord | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const src = input as Record<string, unknown>;
  const kind = src.kind;
  const ts = stamp(src.ts);
  if ((kind !== UsageKind.Agent && kind !== UsageKind.Decision) || ts === null) return undefined;
  return {
    kind,
    ts,
    uid: uid(src.uid),
    project: project(src.project),
    role: name(src.role),
    domain: name(src.domain),
    session_key: digest(src.session_key),
    agent_id: name(src.agent_id),
    agent_type: name(src.agent_type),
    requested_model: name(src.requested_model),
    resolved_model: name(src.resolved_model),
    effort: effort(src.effort),
    started_at: stamp(src.started_at),
    stopped_at: stamp(src.stopped_at),
    duration_ms: count(src.duration_ms),
    tool_uses: count(src.tool_uses),
    tokens: count(src.tokens),
    decision: decisionOf(src.decision),
    rule_id: name(src.rule_id),
    policy_sha256: digest(src.policy_sha256),
    prompt_chars: count(src.prompt_chars),
    prompt_sha256: digest(src.prompt_sha256),
  };
}
