import { createHash } from "node:crypto";
import { Kind, mergeReplies, type Deny, type HookContext, type Identity, type Middleware, type Next, type NeutralReply } from "@stateforge-labs/harness-hooks";
import { notePolicyLookup } from "@stateforge-labs/harness-hooks/endpoint";
import { DecisionKind, type Decision, type DecisionKindName, type DecisionLog } from "../decision.ts";
import {
  DEFAULT_SUBAGENT_TYPE,
  ModelName,
  NativeField,
  POLICY_AGENT_TYPE_PATTERN,
  POLICY_COMMAND_SCAN_CHARS,
  POLICY_COMPILE_CACHE_MAX,
  POLICY_DECISION_VALUE_PATTERN,
  POLICY_HASH_ALGORITHM,
  POLICY_HASH_ENCODING,
  POLICY_PATTERN_MAX_CHARS,
  PolicyClaim,
  PolicyMessage,
  PolicyReply,
  POLICY_UID_PATTERN,
  PolicyText,
  RuleId,
  ToolName,
} from "./constants.ts";
import type { PolicyKey, RulesProvider } from "./provider.ts";
import type { EffectivePolicy } from "./schema.ts";

type Role = EffectivePolicy["roles"][string];
type ChildAgent = EffectivePolicy["child_agents"][number];
type Domain = EffectivePolicy["domains"][string];
type Input = Readonly<Record<string, unknown>>;

export interface PolicyMiddlewareOptions {
  provider: RulesProvider;
  decisions: DecisionLog;
  onError?: (message: string) => void;
}

interface Verdict {
  kind: DecisionKindName;
  ruleId: string | null;
  reason: Deny | null;
}

const ALLOW: Verdict = { kind: DecisionKind.Allow, ruleId: null, reason: null };
const BLANK_DECISION = { role: null, requestedModel: null, effort: null, promptChars: null, promptSha256: null } satisfies Partial<Decision>;

const hasOwn = (record: object, key: string): boolean => Object.hasOwn(record, key);

const roleNamed = (policy: EffectivePolicy, name: string | undefined): Role | undefined => (name !== undefined && hasOwn(policy.roles, name) ? policy.roles[name] : undefined);

const inputOf = (raw: Input): Input => {
  const input = raw[NativeField.ToolInput];
  return typeof input === "object" && input !== null ? (input as Input) : {};
};

const textOf = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

const sha256Hex = (text: string): string => createHash(POLICY_HASH_ALGORITHM).update(text).digest(POLICY_HASH_ENCODING);

const toolNameOf = (ctx: HookContext): string => ctx.event.tool?.name ?? textOf(ctx.raw[NativeField.ToolName]) ?? "";

const toolPartOf = (tool: string): string => {
  if (!tool.startsWith(ToolName.McpPrefix)) return tool;
  const at = tool.indexOf(ToolName.Separator, ToolName.McpPrefix.length);
  return at === -1 ? tool : tool.slice(at + ToolName.Separator.length);
};

const matchesPrefix = (prefixes: readonly string[], tool: string): boolean => {
  const part = toolPartOf(tool);
  return prefixes.some((prefix) => tool.startsWith(prefix) || part.startsWith(prefix));
};

const injected = (policy: EffectivePolicy, text: string | undefined): string | undefined =>
  text ? `${text}${PolicyText.Separator}${PolicyText.Sha(policy.sha256)}` : undefined;

const modelAllowed = (allowed: readonly string[], model: string): boolean => {
  const wanted = model.toLowerCase();
  return allowed.some((entry) => {
    const known = entry.toLowerCase();
    const versioned = `${ModelName.ClaudePrefix}${known}`;
    return wanted === known || wanted === versioned || wanted.startsWith(`${versioned}${ModelName.Separator}`);
  });
};

const subagentTypeOf = (input: Input): string => textOf(input[NativeField.SubagentType]) ?? DEFAULT_SUBAGENT_TYPE;

const agentTypeKey = (raw: string | null): string | null => (raw !== null && POLICY_AGENT_TYPE_PATTERN.test(raw) ? raw : null);

const decisionValue = (value: unknown): string | null => (typeof value === "string" && POLICY_DECISION_VALUE_PATTERN.test(value) ? value : null);

const isAgentTool = (tool: string): boolean => tool === ToolName.Agent || tool === ToolName.Task;

const guardHint = (rule: ChildAgent): string => (rule.forbid !== undefined ? PolicyReply.forbidHint(rule.forbid) : PolicyReply.accountHint(rule.account ?? ""));

const deny = (ruleId: string, reason: string, hint: string): Verdict => ({ kind: DecisionKind.Deny, ruleId, reason: { reason, hint } });

function judgeSpawn(policy: EffectivePolicy, callerRole: string | undefined, requested: string, model: unknown, effort: unknown, brief: unknown): Verdict {
  const callerTypes = roleNamed(policy, callerRole)?.subagent_types ?? [];
  if (callerRole !== undefined && callerTypes.length > 0 && !callerTypes.includes(requested)) {
    return deny(RuleId.SpawnType, PolicyReply.spawnTypeReason(callerRole, requested), PolicyReply.spawnTypeHint(callerTypes));
  }
  const role = roleNamed(policy, requested);
  if (role === undefined) return ALLOW;
  if (role.models && role.models.length > 0) {
    if (model === undefined || model === "") return deny(RuleId.Model, PolicyReply.modelMissingReason(requested), PolicyReply.modelHint(role.models));
    if (typeof model !== "string") return deny(RuleId.Model, PolicyReply.fieldTypeReason(requested, NativeField.Model), PolicyReply.fieldTypeHint(NativeField.Model));
    if (!modelAllowed(role.models, model)) return deny(RuleId.Model, PolicyReply.modelReason(requested, model), PolicyReply.modelHint(role.models));
  }
  if (role.efforts && role.efforts.length > 0) {
    if (effort !== undefined && effort !== null && typeof effort !== "string") return deny(RuleId.Effort, PolicyReply.fieldTypeReason(requested, NativeField.Effort), PolicyReply.effortHint(role.efforts));
    if (typeof effort === "string" && !role.efforts.includes(effort)) return deny(RuleId.Effort, PolicyReply.effortReason(requested, effort), PolicyReply.effortHint(role.efforts));
  }
  if (role.max_brief_chars !== undefined) {
    if (typeof brief !== "string") return deny(RuleId.BriefLength, PolicyReply.fieldTypeReason(requested, NativeField.Prompt), PolicyReply.fieldTypeHint(NativeField.Prompt));
    if (brief.length > role.max_brief_chars) return deny(RuleId.BriefLength, PolicyReply.briefReason(requested, brief.length, role.max_brief_chars), PolicyReply.briefHint(role.max_brief_chars));
  }
  if (role.needs_owner_ok) {
    return { kind: DecisionKind.Ask, ruleId: RuleId.OwnerOk, reason: { reason: PolicyReply.ownerReason(requested), hint: PolicyReply.ownerHint(requested) } };
  }
  return ALLOW;
}

function judgeTool(policy: EffectivePolicy, callerDomain: string | undefined, tool: string): Verdict {
  if (callerDomain === undefined || !hasOwn(policy.domains, callerDomain)) return ALLOW;
  const own: Domain | undefined = policy.domains[callerDomain];
  if (own === undefined || matchesPrefix(own.tool_prefixes, tool)) return ALLOW;
  const other = Object.entries(policy.domains).find(([name, domain]) => name !== callerDomain && matchesPrefix(domain.tool_prefixes, tool));
  if (other === undefined) return ALLOW;
  const [name, domain] = other;
  return deny(RuleId.Domain, PolicyReply.domainReason(tool, name, callerDomain), PolicyReply.domainHint(name, domain.route));
}

export function createPolicyMiddleware(options: PolicyMiddlewareOptions): Middleware {
  const { provider, decisions } = options;
  const onError = options.onError ?? (() => {});
  const compiled = new Map<string, RegExp | null>();
  const reported = new Set<string>();

  const report = (cacheKey: string, message: string): void => {
    if (reported.has(cacheKey)) return;
    reported.add(cacheKey);
    onError(message);
  };

  const compile = (pattern: string, ruleId: string): RegExp | null => {
    const cacheKey = sha256Hex(pattern);
    const hit = compiled.get(cacheKey);
    if (hit !== undefined) {
      compiled.delete(cacheKey);
      compiled.set(cacheKey, hit);
      return hit;
    }
    let re: RegExp | null = null;
    if (pattern.length > POLICY_PATTERN_MAX_CHARS) {
      report(cacheKey, PolicyMessage.PatternTooLong(ruleId));
    } else {
      try {
        re = new RegExp(pattern);
      } catch {
        report(cacheKey, PolicyMessage.BadPattern(ruleId));
      }
    }
    compiled.set(cacheKey, re);
    while (compiled.size > POLICY_COMPILE_CACHE_MAX) {
      const oldest = compiled.keys().next().value;
      if (oldest === undefined) break;
      compiled.delete(oldest);
    }
    return re;
  };

  const recordDeny = (raw: Input, policy: EffectivePolicy, ruleId: string) => {
    decisions.record(raw, { ...BLANK_DECISION, kind: DecisionKind.Deny, ruleId, policySha256: policy.sha256 });
  };

  const denyBash = (ctx: HookContext, policy: EffectivePolicy, rule: ChildAgent, hint: string): NeutralReply => {
    recordDeny(ctx.raw, policy, rule.id);
    return { deny: { reason: rule.message, hint } };
  };

  const judgeBash = (ctx: HookContext, policy: EffectivePolicy, command: string): NeutralReply => {
    const oversize = command.length > POLICY_COMMAND_SCAN_CHARS;
    const head = command.slice(0, POLICY_COMMAND_SCAN_CHARS);
    for (const rule of policy.child_agents) {
      const launcher = compile(rule.launcher, rule.id);
      if (rule.account === undefined && rule.forbid === undefined) continue;
      if (launcher !== null && !oversize && !launcher.test(head)) continue;
      const account = rule.account === undefined ? undefined : compile(rule.account, rule.id);
      const forbid = rule.forbid === undefined ? undefined : compile(rule.forbid, rule.id);
      if (launcher === null || account === null || forbid === null) return denyBash(ctx, policy, rule, PolicyReply.invalidRuleHint);
      if (oversize) return denyBash(ctx, policy, rule, guardHint(rule));
      if (account !== undefined && !account.test(head)) return denyBash(ctx, policy, rule, PolicyReply.accountHint(rule.account ?? ""));
      if (forbid !== undefined && forbid.test(head)) return denyBash(ctx, policy, rule, PolicyReply.forbidHint(rule.forbid ?? ""));
    }
    return {};
  };

  const judgeAgent = async (ctx: HookContext, next: Next, policy: EffectivePolicy): Promise<NeutralReply> => {
    const input = inputOf(ctx.raw);
    const requested = subagentTypeOf(input);
    const rawModel = input[NativeField.Model];
    const rawEffort = input[NativeField.Effort];
    const rawBrief = hasOwn(input, NativeField.Prompt) ? input[NativeField.Prompt] : ctx.event.spawn?.brief;
    const brief = typeof rawBrief === "string" ? rawBrief : "";
    const verdict = judgeSpawn(policy, ctx.claims?.[PolicyClaim.Role], requested, rawModel, rawEffort, rawBrief);
    decisions.record(ctx.raw, {
      kind: verdict.kind,
      ruleId: verdict.ruleId,
      policySha256: policy.sha256,
      role: roleNamed(policy, requested) === undefined ? null : requested,
      requestedModel: decisionValue(rawModel),
      effort: decisionValue(rawEffort),
      promptChars: brief.length,
      promptSha256: sha256Hex(brief),
    });
    if (verdict.kind === DecisionKind.Deny && verdict.reason) return { deny: verdict.reason };
    const replies = await next({ ...ctx, rules: { ...ctx.rules, spawnAdvice: undefined } });
    return verdict.kind === DecisionKind.Ask && verdict.reason ? mergeReplies(replies, { ask: verdict.reason }) : replies;
  };

  const judgeMcp = (ctx: HookContext, policy: EffectivePolicy, tool: string): NeutralReply | null => {
    const verdict = judgeTool(policy, ctx.claims?.[PolicyClaim.Domain], tool);
    if (verdict.kind !== DecisionKind.Deny || verdict.reason === null || verdict.ruleId === null) return null;
    recordDeny(ctx.raw, policy, verdict.ruleId);
    return { deny: verdict.reason };
  };

  return async (ctx, next) => {
    const identity: Identity | undefined = ctx.identity;
    if (identity === undefined || !POLICY_UID_PATTERN.test(identity.uid)) return next();
    const kind = ctx.event.kind;
    const tool = toolNameOf(ctx);
    const isPreTool = kind === Kind.PreTool;
    const isAgent = isPreTool && (ctx.event.spawn !== undefined || isAgentTool(tool));
    const isBash = isPreTool && tool === ToolName.Bash;
    const isMcp = isPreTool && tool.startsWith(ToolName.McpPrefix);
    const isSession = kind === Kind.SessionStart || kind === Kind.SubagentStart;
    if (!isSession && !isAgent && !isBash && !isMcp) return next();

    const key: PolicyKey = {
      uid: identity.uid.toLowerCase(),
      project: ctx.claims?.[PolicyClaim.Project] ?? null,
      role: ctx.claims?.[PolicyClaim.Role] ?? null,
      domain: ctx.claims?.[PolicyClaim.Domain] ?? null,
      agentType: isAgent ? agentTypeKey(subagentTypeOf(inputOf(ctx.raw))) : kind === Kind.SubagentStart ? agentTypeKey(textOf(ctx.raw[NativeField.AgentType])) : null,
      locale: identity.locale,
    };
    const looked = performance.now();
    let hit = false;
    const policy = await provider.get(key, identity, (fromCache) => (hit = fromCache));
    notePolicyLookup(hit, performance.now() - looked);
    if (policy === null) return next({ ...ctx, rules: {} });

    if (isSession) {
      const sessionStart = kind === Kind.SessionStart ? injected(policy, policy.contexts.session_start) : undefined;
      const subagentStart = kind === Kind.SubagentStart ? injected(policy, policy.contexts.subagent_start) : undefined;
      return next({ ...ctx, rules: { ...ctx.rules, sessionStart, subagentStart, spawnAdvice: undefined } });
    }
    if (isAgent) return judgeAgent(ctx, next, policy);
    if (isBash) {
      const command = textOf(inputOf(ctx.raw)[NativeField.Command]);
      if (command === null) return next();
      const reply = judgeBash(ctx, policy, command);
      return reply.deny ? reply : next();
    }
    const reply = judgeMcp(ctx, policy, tool);
    return reply ?? next();
  };
}
