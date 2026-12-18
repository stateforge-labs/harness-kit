import type { OpenCodeAnswer } from "../../src/adapters/opencode/answer.ts";
import { Harness } from "../../src/core/event.ts";
import { clientVersion, pluginEnv, type PluginEnv } from "../../src/env.ts";
import { envClaimHeaders, forgetHelperHeaders, helperHeaders } from "../shim/headers.ts";
import { BEARER_PREFIX, CLIENT_PRODUCT, HEADER_AUTHORIZATION, HEADER_CLIENT, HEADER_CONTENT_TYPE, JSON_CONTENT_TYPE } from "../shim/headers-constants.ts";

const OK = 200;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The request headers, or `undefined` when a configured helper gave none (the call is then not sent). */
async function requestHeaders(env: PluginEnv, deadline: number): Promise<Headers | undefined> {
  const headers = new Headers({ [HEADER_CONTENT_TYPE]: JSON_CONTENT_TYPE });
  if (env.token) headers.set(HEADER_AUTHORIZATION, `${BEARER_PREFIX}${env.token}`);
  if (env.headersHelper) {
    const extra = await helperHeaders(env, deadline);
    if (!extra) return undefined;
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(envClaimHeaders(env))) headers.set(name, value);
  headers.set(HEADER_CLIENT, `${CLIENT_PRODUCT}/${clientVersion()}`);
  return headers;
}

export async function forward(name: string, payload: unknown): Promise<OpenCodeAnswer | null> {
  try {
    const env = pluginEnv();
    const deadline = Date.now() + env.timeoutMs;
    const fields: Record<string, unknown> = isObject(payload) ? { ...payload } : {};
    if (typeof fields.sessionID === "string") fields.session_id = fields.sessionID;
    const headers = await requestHeaders(env, deadline);
    if (!headers) return null;
    const res = await fetch(`${env.url}/hook/${Harness.OpenCode}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...fields, hook_event_name: name }),
      signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    });
    if (res.status === UNAUTHORIZED || res.status === FORBIDDEN) await forgetHelperHeaders(env);
    if (res.status !== OK) return null;
    const answer: unknown = await res.json();
    return isObject(answer) ? (answer as OpenCodeAnswer) : null;
  } catch {
    return null;
  }
}
