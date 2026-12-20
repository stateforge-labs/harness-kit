import { clientVersion } from "../../src/env.ts";
import { BEARER_PREFIX, CLIENT_PRODUCT, HEADER_AUTHORIZATION, HEADER_CLIENT, HEADER_CONTENT_TYPE, JSON_CONTENT_TYPE, SHIM_ENV_VALUE_PATTERN } from "../shim/headers-constants.ts";
import { CLAIM_HEADER_PATTERN, HARNESS_PATTERN, HOOK_BODY_LIMIT_BYTES, HookReason, STATUS_FORBIDDEN, STATUS_UNAUTHORIZED, TIMEOUT_ERROR_NAME } from "./relay-constants.ts";

export interface HookRequest {
  harness: string;
  body: string;
  /** Claim headers only (`x-hook-*` with a safe value). */
  headers: Readonly<Record<string, string>>;
  /** The caller fails closed (HOOK_SHIM_FAIL=closed): while the start-up refresh runs the hook waits for the token up to the hook timeout, not for a warming budget. */
  failClosed?: boolean;
}

export interface HookConfig {
  /** The hook server URL without a trailing slash. */
  url: string;
  timeoutMs: number;
}

export type HookAnswer = { ok: true; status: number; body: string } | { ok: false; reason: string; definitive?: true };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Keeps the claim headers whose name and value are safe to forward; drops the rest (the client header is the agent's own). */
export function claimHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(headers)) return out;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower !== HEADER_CLIENT && CLAIM_HEADER_PATTERN.test(lower) && typeof value === "string" && SHIM_ENV_VALUE_PATTERN.test(value)) out[lower] = value;
  }
  return out;
}

/** Validates a socket request of op `hook`; undefined when it is not acceptable. */
export function parseHookRequest(request: Record<string, unknown>): HookRequest | undefined {
  const { harness, body } = request;
  if (typeof harness !== "string" || !HARNESS_PATTERN.test(harness)) return undefined;
  if (typeof body !== "string" || Buffer.byteLength(body) > HOOK_BODY_LIMIT_BYTES) return undefined;
  return { harness, body, headers: claimHeaders(request.headers), ...(request.failClosed === true ? { failClosed: true } : {}) };
}

/** One POST to the hook server with the token. Never throws. `refused` is true when the server refused the token (401 or 403). */
export async function postHook(config: HookConfig, request: HookRequest, jwt: string, deadline: number): Promise<HookAnswer & { refused?: true }> {
  const headers = new Headers({
    [HEADER_CONTENT_TYPE]: JSON_CONTENT_TYPE,
    [HEADER_AUTHORIZATION]: `${BEARER_PREFIX}${jwt}`,
    [HEADER_CLIENT]: `${CLIENT_PRODUCT}/${clientVersion()}`,
  });
  for (const [name, value] of Object.entries(request.headers)) headers.set(name, value);
  try {
    // A redirect is not followed: the token goes only to the configured URL.
    const res = await fetch(`${config.url}/hook/${request.harness}`, {
      method: "POST",
      headers,
      body: request.body,
      redirect: "manual",
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
    const body = await res.text();
    const refused = res.status === STATUS_UNAUTHORIZED || res.status === STATUS_FORBIDDEN;
    return { ok: true, status: res.status, body, ...(refused ? { refused: true as const } : {}) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.name === TIMEOUT_ERROR_NAME ? HookReason.Timeout : HookReason.Unreachable };
  }
}
