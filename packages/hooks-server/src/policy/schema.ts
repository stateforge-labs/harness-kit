import { z } from "zod";
import { POLICY_ROUTE_PATTERN, POLICY_SHA256_PATTERN, POLICY_TTL_MAX_S } from "./constants.ts";

const absent = <T extends z.ZodType>(t: T) => t.nullish().transform((v) => v ?? undefined).optional();

const RoleSchema = z.object({
  models: absent(z.array(z.string())),
  efforts: absent(z.array(z.string())),
  subagent_types: absent(z.array(z.string())),
  max_brief_chars: absent(z.int().positive()),
  needs_owner_ok: absent(z.boolean()),
});

const ChildAgentSchema = z.object({
  id: z.string(),
  launcher: z.string(),
  account: absent(z.string()),
  forbid: absent(z.string()),
  message: z.string(),
});

const DomainSchema = z.object({
  route: z.string().regex(POLICY_ROUTE_PATTERN),
  tool_prefixes: z.array(z.string().min(1)),
  guides: z.array(z.string()).default([]),
  kind: z.string(),
});

export const EffectivePolicySchema = z.object({
  sha256: z.string().regex(POLICY_SHA256_PATTERN),
  ttl_s: z.int().min(0).max(POLICY_TTL_MAX_S),
  layers: z.array(z.string()),
  origins: absent(z.record(z.string(), z.string())),
  contexts: z
    .object({
      session_start: absent(z.string()),
      subagent_start: absent(z.string()),
    })
    .default({}),
  roles: z.record(z.string(), RoleSchema).default({}),
  child_agents: z.array(ChildAgentSchema).default([]),
  domains: z.record(z.string(), DomainSchema).default({}),
});

export type EffectivePolicy = z.infer<typeof EffectivePolicySchema>;
