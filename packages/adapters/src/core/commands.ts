import { deepFreeze } from "./profile.ts";
import { fail, ok, type Result } from "./result.ts";

export type SessionSelector = "latest" | { readonly id: string };
export type HarnessBehavior = "goal" | "swarm" | "ultracode";
type PromptBinding = { readonly prefix: string; readonly reserved?: readonly string[] };
export type InteractiveOptions = {
  readonly task?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly agent?: string;
  readonly profile?: string;
  readonly project?: string;
  readonly mode?: "plan";
};
export type InteractiveRequest = InteractiveOptions & (
  | { readonly action: "start" }
  | { readonly action: "resume" | "fork"; readonly session: SessionSelector }
);
export type InventoryAction = "listModels" | "listAgents" | "listSessions";
export type QueryAction =
  | "version" | "help" | InventoryAction
  | "listMcpServers" | "listPlugins" | "listProviders" | "listFeatures"
  | "authStatus" | "usage" | "serverStatus" | "remoteStatus";
export type HarnessRequest = InteractiveRequest
  | { readonly action: "listSessions"; readonly limit?: number }
  | { readonly action: Exclude<QueryAction, "listSessions"> };
export type HarnessAction = HarnessRequest["action"];
export type HarnessOption = keyof InteractiveOptions | "session" | "limit";
export type HarnessCommandFailure = {
  readonly kind: "invalid" | "unsupported" | "closed" | "submission-unknown";
  readonly field?: HarnessOption | "action" | "request";
};
export interface HarnessOperation {
  readonly action: HarnessAction;
  readonly format: "terminal" | "json" | "text";
  readonly scope: "interactive" | "local" | "saved" | "active" | "bundled" | "configured" | "account" | "quota" | "history";
  readonly options: readonly HarnessOption[];
  readonly identifiers?: true;
}
export interface HarnessCommand<I extends string = string> extends HarnessOperation {
  readonly id: I;
  readonly argv: readonly [string, ...string[]];
}

type Query = {
  readonly args: readonly string[];
  readonly format: "json" | "text";
  readonly scope: Exclude<HarnessOperation["scope"], "interactive">;
  readonly limitFlag?: string;
};

export interface CommandProfile {
  readonly behaviors?: Readonly<Partial<Record<HarnessBehavior, PromptBinding>>>;
  readonly options: readonly (keyof InteractiveOptions)[];
  readonly efforts: readonly string[];
  readonly resume: boolean;
  readonly fork: boolean;
  readonly inventory?: Readonly<Partial<Record<InventoryAction, (stdout: string, requestedLimit?: number) => readonly string[] | null>>>;
  readonly queries: Readonly<Partial<Record<QueryAction, Query>>>;
  readonly accepts?: Partial<Record<keyof InteractiveOptions, (value: string) => boolean>>;
  readonly interactive: (request: InteractiveRequest) => readonly string[];
}

export function commandProfile(profile: CommandProfile): CommandProfile {
  return deepFreeze(profile);
}

export function query(args: readonly string[], format: Query["format"], scope: Query["scope"], limitFlag?: string): Query {
  return { args, format, scope, ...(limitFlag === undefined ? {} : { limitFlag }) };
}

export function operationsOf(profile?: CommandProfile): readonly HarnessOperation[] {
  if (!profile) return [];
  const operations: HarnessOperation[] = [{ action: "start", format: "terminal", scope: "interactive", options: profile.options }];
  for (const action of ["resume", "fork"] as const) {
    if (profile[action]) operations.push({ action, format: "terminal", scope: "interactive", options: ["session", ...profile.options] });
  }
  for (const [key, spec] of Object.entries(profile.queries)) {
    const identifiers = profile.inventory && Object.hasOwn(profile.inventory, key);
    operations.push({ action: key as QueryAction, format: spec.format, scope: spec.scope, options: spec.limitFlag ? ["limit"] : [],
      ...(identifiers ? { identifiers: true as const } : {}),
    });
  }
  return deepFreeze(operations);
}

function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function dataFields(source: unknown): Record<string, unknown> | null {
  if (!plain(source)) return null;
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(source)) {
    const field = Object.getOwnPropertyDescriptor(source, key);
    if (typeof key !== "string" || !field?.enumerable || !Object.hasOwn(field, "value")) return null;
    copy[key] = field.value;
  }
  return copy;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

export function planPrompt(
  profile: CommandProfile | undefined, behavior: HarnessBehavior, objective: string,
): Result<string, HarnessCommandFailure> {
  const bindings = profile?.behaviors;
  if (typeof behavior !== "string" || !bindings || !Object.hasOwn(bindings, behavior)) return fail({ kind: "unsupported" });
  const binding = bindings[behavior];
  if (!binding) return fail({ kind: "unsupported" });
  if (!text(objective) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(objective)) return fail({ kind: "invalid", field: "task" });
  const task = objective.trim();
  if (/^(?:\/|ultracode\s*:)/i.test(task) || binding.reserved?.includes(task.toLowerCase())) {
    return fail({ kind: "invalid", field: "task" });
  }
  return ok(`${binding.prefix} ${task}`);
}

function valid(option: HarnessOption, value: unknown, profile: CommandProfile): boolean {
  if (option === "session") {
    return value === "latest" || (plain(value) && Object.keys(value).length === 1 && Object.hasOwn(value, "id")
      && text(value.id) && !value.id.startsWith("-") && !/[\r\n]/.test(value.id));
  }
  if (option === "limit") return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  if (!text(value) || profile.accepts?.[option]?.(value) === false) return false;
  if (option === "task") return true;
  if (option === "effort") return profile.efforts.includes(value);
  if (option === "mode") return value === "plan";
  return !value.startsWith("-") && !/[\r\n]/.test(value);
}

const OPTIONS: readonly HarnessOption[] = ["task", "model", "agent", "effort", "profile", "project", "mode", "limit", "session"];

export function planCommand<I extends string>(
  id: I, binary: string, profile: CommandProfile | undefined, input: HarnessRequest, operations = operationsOf(profile),
): Result<HarnessCommand<I>, HarnessCommandFailure> {
  const fields = dataFields(input);
  if (!fields || !text(fields.action)) return fail({ kind: "invalid", field: "action" });
  if (Object.hasOwn(fields, "session") && fields.session !== "latest") fields.session = dataFields(fields.session);
  const operation = operations.find(item => item.action === fields.action);
  if (!profile || !operation) return fail({ kind: "unsupported", field: "action" });
  for (const [key, value] of Object.entries(fields)) {
    if (key === "action") continue;
    const option = OPTIONS.find(field => field === key);
    if (!option) return fail({ kind: "invalid", field: "request" });
    if (!operation.options.includes(option)) return fail({ kind: "unsupported", field: option });
    if (!valid(option, value, profile)) return fail({ kind: "invalid", field: option });
  }
  if (operation.options.includes("session") && !Object.hasOwn(fields, "session")) return fail({ kind: "invalid", field: "session" });
  const request = fields as HarnessRequest;
  const args: string[] = [];
  if (request.action === "start" || request.action === "resume" || request.action === "fork") {
    args.push(...profile.interactive(request));
  } else {
    const spec = profile.queries[request.action];
    if (!spec) return fail({ kind: "unsupported", field: "action" });
    args.push(...spec.args);
    if (request.action === "listSessions" && request.limit !== undefined && spec.limitFlag) args.push(spec.limitFlag, String(request.limit));
  }
  const argv: [string, ...string[]] = [binary, ...args];
  return ok(deepFreeze({ id, ...operation, argv }));
}
