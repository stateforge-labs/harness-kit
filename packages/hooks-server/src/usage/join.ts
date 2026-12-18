import { Kind, type Claims, type Identity, type NeutralKind } from "@stateforge-labs/harness-hooks";
import { DecisionKind, type Decision } from "../decision.ts";
import { AGENT_TOOL_NAME, ClaimKey, InputKey, KEY_SEPARATOR, MAX_EMITTED_AGENTS, MIN_COUNT, PayloadKey, ResponseKey, UsageKind } from "./constants.ts";
import { emptyFields, type AgentFields, type UsageRecord } from "./record.ts";

export interface UsageEvent {
  kind: NeutralKind;
  payload: Readonly<Record<string, unknown>>;
  identity?: Identity;
  claims?: Claims;
  decision?: Decision;
  sessionKey?: string | null;
}

export interface UsageJoinerOptions {
  now?: () => number;
  ttlMs: number;
  maxEntries: number;
  emit: (record: UsageRecord, identity: Identity) => void;
}

interface Entry {
  fields: AgentFields;
  identity: Identity;
  createdAt: number;
  toolUseId: string | null;
  startedMs: number | null;
  stoppedMs: number | null;
  hasPost: boolean;
  hasStop: boolean;
}

const objectOf = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const iso = (ms: number): string => new Date(ms).toISOString();
const integerAtLeast = (name: string, value: number, min: number): number => {
  if (!Number.isInteger(value) || value < min) throw new TypeError(`${name} must be a finite integer >= ${min}`);
  return value;
};
const isAgentTool = (payload: Readonly<Record<string, unknown>>): boolean => payload[PayloadKey.ToolName] === AGENT_TOOL_NAME;
const keyOf = (uid: string | null, sessionKey: string | null, id: string): string => [uid, sessionKey, id].join(KEY_SEPARATOR);

function fillMissing(into: AgentFields, from: AgentFields): void {
  const missing = (Object.entries(from) as [keyof AgentFields, AgentFields[keyof AgentFields]][]).filter(([k, v]) => v !== null && into[k] === null);
  Object.assign(into, Object.fromEntries(missing));
}

export class UsageJoiner {
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #sink: (record: UsageRecord, identity: Identity) => void;
  readonly #entries = new Set<Entry>();
  readonly #byTool = new Map<string, Entry>();
  readonly #byAgent = new Map<string, Entry>();
  readonly #emitted = new Set<string>();

  constructor(options: UsageJoinerOptions) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = integerAtLeast("ttlMs", options.ttlMs, MIN_COUNT);
    this.#maxEntries = integerAtLeast("maxEntries", options.maxEntries, MIN_COUNT);
    this.#sink = options.emit;
  }

  observe(event: UsageEvent): void {
    const now = this.#now();
    this.#sweep(now);
    const identity = event.identity;
    if (!identity) return;
    if (event.kind === Kind.PreTool && isAgentTool(event.payload)) this.#preTool(event, identity, now);
    else if (event.kind === Kind.PostTool && isAgentTool(event.payload)) this.#postTool(event, identity, now);
    else if (event.kind === Kind.SubagentStart) this.#subagentStart(event, identity, now);
    else if (event.kind === Kind.SubagentStop) this.#subagentStop(event, identity, now);
    this.#cap(now);
  }

  #scope(event: UsageEvent): AgentFields {
    return {
      ...emptyFields(),
      uid: event.identity?.uid ?? null,
      project: str(event.claims?.[ClaimKey.Project]),
      role: str(event.claims?.[ClaimKey.Role]),
      domain: str(event.claims?.[ClaimKey.Domain]),
      session_key: event.sessionKey ?? null,
    };
  }

  #preTool(event: UsageEvent, identity: Identity, now: number): void {
    const toolUseId = str(event.payload[PayloadKey.ToolUseId]);
    if (!toolUseId) return;
    const decision = event.decision;
    const verdict = decision?.kind ?? DecisionKind.Allow;
    const toolInput = objectOf(event.payload[PayloadKey.ToolInput]);
    const decided: AgentFields = {
      ...this.#scope(event),
      role: decision?.role ?? str(event.claims?.[ClaimKey.Role]),
      requested_model: decision?.requestedModel ?? str(toolInput[InputKey.Model]),
      effort: decision?.effort ?? null,
      decision: verdict,
      rule_id: decision?.ruleId ?? null,
      policy_sha256: decision?.policySha256 ?? null,
      prompt_chars: decision?.promptChars ?? null,
      prompt_sha256: decision?.promptSha256 ?? null,
    };
    if (verdict !== DecisionKind.Allow) this.#emit({ ...decided, kind: UsageKind.Decision, ts: iso(now) }, identity);
    if (verdict === DecisionKind.Deny) return;
    const entry = this.#newEntry({ ...decided, agent_type: str(toolInput[InputKey.SubagentType]) }, identity, now, toolUseId);
    this.#byTool.set(this.#keyOfEvent(event, toolUseId), entry);
  }

  #postTool(event: UsageEvent, identity: Identity, now: number): void {
    const toolUseId = str(event.payload[PayloadKey.ToolUseId]);
    if (!toolUseId) return;
    const response = objectOf(event.payload[PayloadKey.ToolResponse]);
    const toolInput = objectOf(event.payload[PayloadKey.ToolInput]);
    const toolKey = this.#keyOfEvent(event, toolUseId);
    let entry = this.#byTool.get(toolKey);
    if (!entry) {
      entry = this.#newEntry({ ...this.#scope(event), requested_model: str(toolInput[InputKey.Model]), agent_type: str(toolInput[InputKey.SubagentType]) }, identity, now, toolUseId);
      this.#byTool.set(toolKey, entry);
    }
    const agentId = str(response[ResponseKey.AgentId]);
    if (agentId) this.#linkAgent(entry, agentId);
    const fields = entry.fields;
    entry.hasPost = true;
    fields.resolved_model = str(response[ResponseKey.ResolvedModel]) ?? fields.resolved_model;
    fields.duration_ms = num(response[ResponseKey.TotalDurationMs]) ?? fields.duration_ms;
    fields.tool_uses = num(response[ResponseKey.TotalToolUseCount]) ?? fields.tool_uses;
    fields.tokens = num(response[ResponseKey.TotalTokens]) ?? fields.tokens;
    this.#complete(entry, now);
  }

  #subagentStart(event: UsageEvent, identity: Identity, now: number): void {
    const agentId = str(event.payload[PayloadKey.AgentId]);
    if (!agentId) return;
    const entry = this.#agentEntry(agentId, event, identity, now);
    entry.startedMs = now;
    entry.fields.started_at = iso(now);
    entry.fields.agent_type = str(event.payload[PayloadKey.AgentType]) ?? entry.fields.agent_type;
  }

  #subagentStop(event: UsageEvent, identity: Identity, now: number): void {
    const agentId = str(event.payload[PayloadKey.AgentId]);
    if (!agentId) return;
    const entry = this.#agentEntry(agentId, event, identity, now);
    entry.stoppedMs = now;
    entry.fields.stopped_at = iso(now);
    entry.fields.agent_type = str(event.payload[PayloadKey.AgentType]) ?? entry.fields.agent_type;
    entry.hasStop = true;
    if (entry.startedMs !== null && entry.fields.duration_ms === null) entry.fields.duration_ms = now - entry.startedMs;
    this.#complete(entry, now);
  }

  #keyOfEvent(event: UsageEvent, id: string): string {
    return keyOf(event.identity?.uid ?? null, event.sessionKey ?? null, id);
  }

  #agentEntry(agentId: string, event: UsageEvent, identity: Identity, now: number): Entry {
    const key = this.#keyOfEvent(event, agentId);
    const known = this.#byAgent.get(key);
    if (known) return known;
    const entry = this.#newEntry({ ...this.#scope(event), agent_id: agentId }, identity, now, null);
    this.#byAgent.set(key, entry);
    return entry;
  }

  #linkAgent(entry: Entry, agentId: string): void {
    const key = keyOf(entry.fields.uid, entry.fields.session_key, agentId);
    const other = this.#byAgent.get(key);
    if (other && other !== entry) {
      this.#remove(other);
      fillMissing(entry.fields, other.fields);
      entry.startedMs ??= other.startedMs;
      entry.stoppedMs ??= other.stoppedMs;
      entry.hasStop ||= other.hasStop;
    }
    entry.fields.agent_id = agentId;
    this.#byAgent.set(key, entry);
  }

  #newEntry(fields: AgentFields, identity: Identity, now: number, toolUseId: string | null): Entry {
    const entry: Entry = { fields, identity, createdAt: now, toolUseId, startedMs: null, stoppedMs: null, hasPost: false, hasStop: false };
    this.#entries.add(entry);
    return entry;
  }

  #remove(entry: Entry): void {
    this.#entries.delete(entry);
    const { uid, session_key: sessionKey, agent_id: agentId } = entry.fields;
    const toolKey = entry.toolUseId ? keyOf(uid, sessionKey, entry.toolUseId) : null;
    if (toolKey && this.#byTool.get(toolKey) === entry) this.#byTool.delete(toolKey);
    const agentKey = agentId ? keyOf(uid, sessionKey, agentId) : null;
    if (agentKey && this.#byAgent.get(agentKey) === entry) this.#byAgent.delete(agentKey);
  }

  #complete(entry: Entry, now: number): void {
    if (!entry.hasPost || !entry.hasStop) return;
    this.#remove(entry);
    this.#emitAgent(entry, now);
  }

  #sweep(now: number): void {
    for (const entry of this.#entries) {
      if (now - entry.createdAt <= this.#ttlMs) break;
      this.#evict(entry, now);
    }
  }

  #cap(now: number): void {
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.values().next().value;
      if (!oldest) break;
      this.#evict(oldest, now);
    }
  }

  #evict(entry: Entry, now: number): void {
    this.#remove(entry);
    if (entry.hasPost || entry.hasStop) this.#emitAgent(entry, now);
  }

  #emitAgent(entry: Entry, now: number): void {
    const agentId = entry.fields.agent_id;
    if (agentId) {
      const key = keyOf(entry.fields.uid, entry.fields.session_key, agentId);
      if (this.#emitted.has(key)) return;
      this.#emitted.add(key);
      const oldest = this.#emitted.values().next().value;
      if (this.#emitted.size > MAX_EMITTED_AGENTS && oldest !== undefined) this.#emitted.delete(oldest);
    }
    this.#emit({ ...entry.fields, kind: UsageKind.Agent, ts: iso(now) }, entry.identity);
  }

  #emit(record: UsageRecord, identity: Identity): void {
    try {
      this.#sink(record, identity);
    } catch {}
  }
}
