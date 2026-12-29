import { z } from "zod";
import { continueText, denyText, type NeutralReply } from "../../core/reply.ts";
import { PostInvocationTermination, PreInvocationTermination, PreToolDecision, StopDecision } from "./enums.ts";
import { AntigravityHook } from "./names.ts";

export const SystemMessageStepSchema = z.strictObject({
  systemMessage: z.strictObject({
    systemMessage: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
});

export const UserMessageStepSchema = z.strictObject({
  userMessage: z.string(),
});

export const ErrorMessageStepSchema = z.strictObject({
  errorMessage: z.strictObject({
    userMessage: z.string(),
  }),
});

export const InjectStepSchema = z.union([SystemMessageStepSchema, UserMessageStepSchema, ErrorMessageStepSchema]);

export type AntigravityInjectStep = z.infer<typeof InjectStepSchema>;

export const PreToolUseOutputSchema = z.strictObject({
  decision: PreToolDecision.optional(),
  reason: z.string().optional(),
  permissionOverrides: z.array(z.string()).optional(),
  overwrite: z.record(z.string(), z.unknown()).optional(),
});

export const PostToolUseOutputSchema = z.strictObject({
  overwriteResult: z.string().optional(),
});

export const SessionStartOutputSchema = z.strictObject({
  injectSteps: z.array(InjectStepSchema).optional(),
});

export const PreInvocationOutputSchema = z.strictObject({
  injectSteps: z.array(InjectStepSchema).optional(),
  terminationBehavior: PreInvocationTermination.optional(),
});

export const PostInvocationOutputSchema = z.strictObject({
  injectSteps: z.array(InjectStepSchema).optional(),
  terminationBehavior: PostInvocationTermination.optional(),
});

export const StopOutputSchema = z.strictObject({
  decision: StopDecision.optional(),
  reason: z.string().optional(),
});

export const antigravityOutputSchemas: Readonly<Record<string, z.ZodType>> = {
  [AntigravityHook.PreToolUse]: PreToolUseOutputSchema,
  [AntigravityHook.PostToolUse]: PostToolUseOutputSchema,
  [AntigravityHook.SessionStart]: SessionStartOutputSchema,
  [AntigravityHook.PreInvocation]: PreInvocationOutputSchema,
  [AntigravityHook.PostInvocation]: PostInvocationOutputSchema,
  [AntigravityHook.Stop]: StopOutputSchema,
};

const systemStep = (text: string): AntigravityInjectStep => ({ systemMessage: { systemMessage: text } });
const errorStep = (text: string): AntigravityInjectStep => ({ errorMessage: { userMessage: text } });

export function encodeAntigravityOutput(reply: NeutralReply, native: string | undefined): Record<string, unknown> {
  if (!native) return {};
  if (native === AntigravityHook.PreToolUse) {
    if (reply.deny) return { decision: PreToolDecision.enum.deny, reason: denyText(reply.deny) };
    if (reply.ask) return { decision: PreToolDecision.enum.ask, reason: denyText(reply.ask) };
    return {};
  }
  if (native === AntigravityHook.PostToolUse) return {};
  if (native === AntigravityHook.SessionStart) {
    return reply.context ? { injectSteps: [systemStep(reply.context)] } : {};
  }
  if (native === AntigravityHook.PreInvocation) {
    const injectSteps: AntigravityInjectStep[] = [];
    if (reply.deny) injectSteps.push(errorStep(denyText(reply.deny)));
    if (reply.context) injectSteps.push(systemStep(reply.context));
    if (injectSteps.length === 0) return {};
    return reply.deny
      ? { injectSteps, terminationBehavior: PreInvocationTermination.enum.terminate }
      : { injectSteps };
  }
  if (native === AntigravityHook.PostInvocation) {
    const injectSteps: AntigravityInjectStep[] = [];
    if (reply.deny) injectSteps.push(errorStep(denyText(reply.deny)));
    else if (reply.continue) injectSteps.push(systemStep(continueText(reply.continue)));
    if (reply.context) injectSteps.push(systemStep(reply.context));
    if (injectSteps.length === 0) return {};
    if (reply.deny) return { injectSteps, terminationBehavior: PostInvocationTermination.enum.terminate };
    if (reply.continue) return { injectSteps, terminationBehavior: PostInvocationTermination.enum.force_continue };
    return { injectSteps };
  }
  if (native === AntigravityHook.Stop) {
    return reply.continue ? { decision: StopDecision.enum.continue, reason: continueText(reply.continue) } : {};
  }
  return {};
}
