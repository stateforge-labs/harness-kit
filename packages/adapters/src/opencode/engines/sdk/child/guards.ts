import { ChildMessage, NEEDED_PLUGINS, PluginState, PLUGINS_OFF, Rule, RequestKind, Retry, UPDATE_ROLE } from "../constants.ts";
import type { ChildTool, InitMessage } from "../protocol.ts";
import type { ContextEvent, ExecutionEvent, LibraryTool, PermissionRule, RequestEvent, RetryEvent, ToolContext, ToolDraft, ToolOutcome } from "./library.ts";
import { localEnd } from "./local-answer.ts";
import { requestProblem } from "./request-check.ts";

/** What the child sees of the started library before it says ready. */
export interface StartView {
  readonly plugins: readonly { readonly id: string; readonly state: string }[];
  readonly tools: readonly string[];
  readonly permissions: readonly PermissionRule[];
}

export type RunTool = (tool: ChildTool, input: unknown, context: ToolContext) => Promise<ToolOutcome>;

/** Every lock of the child, each on its own, so that a test can open the others and see one hold. */
export interface Guards {
  plugins(): string[];
  permissions(own: readonly string[]): PermissionRule[];
  register(draft: ToolDraft, tools: readonly ChildTool[], run: RunTool): void;
  guardExecution(own: ReadonlySet<string>): (event: ExecutionEvent) => void;
  cleanContext(own: ReadonlySet<string>, instructions: string): (event: ContextEvent) => void;
  cleanCompaction(instructions: string): (event: ContextEvent) => void;
  guardRequest(own: ReadonlySet<string>, instructions: string, onForeign: (what: string) => void, mayGo: () => Promise<boolean>): (event: RequestEvent) => Promise<void>;
  limitRetries(onRetry: () => void): (event: RetryEvent) => void;
  verifyReady(view: StartView, init: InitMessage): string | null;
}

const rule = (action: string, effect: string): PermissionRule => ({ action, resource: Rule.Any, effect });

function permissions(own: readonly string[]): PermissionRule[] {
  return [rule(Rule.Any, Rule.Deny), ...own.map((name) => rule(name, Rule.Allow))];
}

function register(draft: ToolDraft, tools: readonly ChildTool[], run: RunTool): void {
  for (const existing of draft.list()) {
    draft.remove(existing.id);
  }
  for (const tool of tools) {
    const added: LibraryTool = { name: tool.name, description: tool.description, input: tool.inputSchema, options: { codemode: false }, execute: (input, context) => run(tool, input, context) };
    draft.add(added);
  }
}

function guardExecution(own: ReadonlySet<string>): (event: ExecutionEvent) => void {
  return (event) => {
    if (!own.has(event.tool)) {
      throw new Error(`${event.tool} ${ChildMessage.Lock}`);
    }
  };
}

function dropUpdates(messages: ContextEvent["messages"]): void {
  const kept = messages.filter((message) => message.role !== UPDATE_ROLE);
  messages.splice(0, messages.length, ...kept);
}

function cleanContext(own: ReadonlySet<string>, instructions: string): (event: ContextEvent) => void {
  return (event) => {
    for (const name of Object.keys(event.tools)) {
      if (!own.has(name)) {
        delete event.tools[name];
      }
    }
    const system = instructions === "" ? [] : [{ type: "text", text: instructions }];
    event.system.splice(0, event.system.length, ...system);
    dropUpdates(event.messages);
  };
}

function cleanCompaction(instructions: string): (event: ContextEvent) => void {
  return cleanContext(new Set(), instructions);
}

function guardRequest(own: ReadonlySet<string>, instructions: string, onForeign: (what: string) => void, mayGo: () => Promise<boolean>): (event: RequestEvent) => Promise<void> {
  return async (event) => {
    const problem = await requestProblem(event.kind, event.request, own, instructions);
    if (problem !== null) {
      event.response = localEnd();
      onForeign(problem);
    } else if (event.kind === RequestKind.Primary && !(await mayGo())) {
      event.response = localEnd();
    }
  };
}

function limitRetries(onRetry: () => void): (event: RetryEvent) => void {
  return (event) => {
    const { decision } = event;
    if (!decision.retry) {
      return;
    }
    const wait = Math.max(decision.delay ?? 0, event.error.retryAfterMs ?? 0);
    if (event.attempt > Retry.Max + 1 || wait > Retry.MaxDelayMs) {
      event.decision = { retry: false };
    } else {
      onRetry();
    }
  };
}

const sameRule = (one: PermissionRule, other: PermissionRule | undefined): boolean => one.action === other?.action && one.resource === other.resource && one.effect === other.effect;

function endsWith(rules: readonly PermissionRule[], last: readonly PermissionRule[]): boolean {
  const tail = rules.slice(-last.length);
  return tail.length === last.length && last.every((wanted, at) => sameRule(wanted, tail[at]));
}

function sameNames(one: readonly string[], other: readonly string[]): boolean {
  const there = new Set(one);
  return one.length === other.length && other.every((name) => there.has(name));
}

function verifyReady(view: StartView, init: InitMessage): string | null {
  const active = new Set(view.plugins.filter((plugin) => plugin.state === PluginState.Active).map((plugin) => plugin.id));
  if (!NEEDED_PLUGINS.every((id) => active.has(id))) {
    return ChildMessage.Plugins;
  }
  const own = init.tools.map((tool) => tool.name);
  if (!sameNames(view.tools, own)) {
    return ChildMessage.Tools;
  }
  return endsWith(view.permissions, permissions(own)) ? null : ChildMessage.Rules;
}

export const GUARDS: Guards = Object.freeze({
  plugins: () => [PLUGINS_OFF, ...NEEDED_PLUGINS],
  permissions,
  register,
  guardExecution,
  cleanContext,
  cleanCompaction,
  guardRequest,
  limitRetries,
  verifyReady,
});
