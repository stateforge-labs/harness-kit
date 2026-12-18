import { z } from "zod";
import { POLICY_SHA256_PATTERN, POLICY_TTL_MAX_S } from "./constants.ts";

const RoleSchema = z.object({
  models: z.array(z.string()).optional(),
  efforts: z.array(z.string()).optional(),
  subagent_types: z.array(z.string()).optional(),
  max_brief_chars: z.int().positive().optional(),
  needs_owner_ok: z.boolean().optional(),
});

const ChildAgentSchema = z.object({
  id: z.string(),
  launcher: z.string(),
  account: z.string().optional(),
  forbid: z.string().optional(),
  message: z.string(),
});

const DomainSchema = z.object({
  route: z.string(),
  tool_prefixes: z.array(z.string().min(1)),
  guides: z.array(z.string()).default([]),
  kind: z.string(),
});

export const EffectivePolicySchema = z.object({
  sha256: z.string().regex(POLICY_SHA256_PATTERN),
  ttl_s: z
    .int()
    .nonnegative()
    .transform((ttl) => Math.min(ttl, POLICY_TTL_MAX_S))
    .optional(),
  layers: z.array(z.string()).default([]),
  contexts: z
    .object({
      session_start: z.string().optional(),
      subagent_start: z.string().optional(),
    })
    .default({}),
  roles: z.record(z.string(), RoleSchema).default({}),
  child_agents: z.array(ChildAgentSchema).default([]),
  domains: z.record(z.string(), DomainSchema).default({}),
});

export type EffectivePolicy = z.infer<typeof EffectivePolicySchema>;
