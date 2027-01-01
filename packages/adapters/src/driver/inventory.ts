import { dataFields, type CommandProfile, type HarnessCommand, type HarnessCommandFailure, type HarnessOperation, type HarnessRequest, type InventoryAction } from "../core/commands.ts";
import { fail, ok, type Result } from "../core/result.ts";
import { captureThrow, settle } from "./execute.ts";

export interface HarnessQuery {
  readonly action: InventoryAction;
  readonly limit?: number;
  readonly offset?: number;
}

export interface HarnessCapture {
  readonly code: number | null;
  readonly stdout: string;
  readonly signal?: number | string | null;
  readonly timedOut?: boolean;
  readonly truncated?: boolean;
}

export interface HarnessPage<I extends string = string> {
  readonly id: I;
  readonly action: InventoryAction;
  readonly scope: HarnessOperation["scope"];
  readonly ids: readonly string[];
  readonly nextOffset: number | null;
}

export type HarnessQueryFailure = HarnessCommandFailure
  | { readonly kind: "command-failed" | "timed-out" | "truncated" | "unrecognized-output" };

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_PAGE = 100;

function parameters(request: HarnessQuery): Required<HarnessQuery> | null {
  const fields = dataFields(request);
  if (!fields || Object.keys(fields).some(key => key !== "action" && key !== "limit" && key !== "offset")) return null;
  const { action, limit = 20, offset = 0 } = fields;
  if (action !== "listModels" && action !== "listAgents" && action !== "listSessions") return null;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) return null;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + limit + 1)) return null;
  return { action, limit, offset };
}

function safeIds(ids: readonly string[] | null): ids is readonly string[] {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) return false;
  return ids.every(id => typeof id === "string" && id.length > 0 && id.length <= 512
    && id === id.trim() && !id.startsWith("-") && !/[\x00-\x1f\x7f]/.test(id));
}

export async function queryInventory<I extends string>(
  profile: CommandProfile | undefined,
  plan: (request: HarnessRequest) => Result<HarnessCommand<I>, HarnessCommandFailure>,
  request: HarnessQuery,
  capture: (command: HarnessCommand<I>) => Promise<HarnessCapture>,
): Promise<Result<HarnessPage<I>, HarnessQueryFailure>> {
  const parsed = captureThrow(() => parameters(request));
  if (!parsed.ok || !parsed.value || typeof capture !== "function") return fail({ kind: "invalid", field: "request" });
  const { action, limit, offset } = parsed.value;
  const project = profile?.inventory?.[action];
  if (!project) return fail({ kind: "unsupported", field: "action" });
  const end = offset + limit;
  const requestedLimit = action === "listSessions" && profile.queries[action]?.limitFlag ? end + 1 : undefined;
  const command = plan(requestedLimit === undefined ? { action } : { action: "listSessions", limit: requestedLimit });
  if (!command.ok) return command;
  const result = await settle(() => capture(command.value));
  if (!result.ok) return fail({ kind: "submission-unknown" });
  const inspected = captureThrow((): Result<HarnessPage<I>, HarnessQueryFailure> => {
    const { code, stdout, timedOut, truncated, signal } = result.value;
    if (timedOut) return fail({ kind: "timed-out" });
    if (signal || code !== 0) return fail({ kind: "command-failed" });
    if (truncated || Buffer.byteLength(stdout, "utf8") > MAX_BYTES) return fail({ kind: "truncated" });
    const ids = project(stdout, requestedLimit);
    if (!safeIds(ids)) return fail({ kind: "unrecognized-output" });
    const { id, scope } = command.value;
    return ok({ id, action, scope, ids: ids.slice(offset, end), nextOffset: ids.length > end ? end : null });
  });
  return inspected.ok ? inspected.value : fail({ kind: "unrecognized-output" });
}
