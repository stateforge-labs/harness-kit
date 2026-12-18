import type { OpenCodeAnswer } from "../../src/adapters/opencode/answer.ts";
import { Harness } from "../../src/core/event.ts";
import { clientVersion, pluginEnv, type PluginEnv } from "../../src/env.ts";
import { agentForget, agentSettings, agentToken, type AgentSettings } from "../shim/agent-client.ts";
import { envClaimHeaders, forgetHelperHeaders, helperHeaders } from "../shim/headers.ts";
import { noLoginNotice } from "../shim/agent-constants.ts";
import { announceNoLogin } from "./notice.ts";
import { BEARER_PREFIX, CLIENT_PRODUCT, HEADER_AUTHORIZATION, HEADER_CLIENT, HEADER_CONTENT_TYPE, JSON_CONTENT_TYPE } from "../shim/headers-constants.ts";

const OK = 200;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface Request {
  headers: Headers;
  viaAgent: boolean;
}

/** The request headers, or `undefined` when a configured helper gave none, or there is no login (the call is then not sent). */
async function requestHeaders(env: PluginEnv, agent: AgentSettings, deadline: number, session: string | undefined): Promise<Request | undefined> {
  const headers = new Headers({ [HEADER_CONTENT_TYPE]: JSON_CONTENT_TYPE });
  let viaAgent = false;
  if (env.token) headers.set(HEADER_AUTHORIZATION, `${BEARER_PREFIX}${env.token}`);
  if (env.headersHelper) {
    const extra = await helperHeaders(env, deadline);
    if (!extra) return undefined;
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  } else if (agent.enabled) {
    const got = await agentToken(agent, deadline);
    if (got.ok) {
      headers.set(HEADER_AUTHORIZATION, got.authorization);
      viaAgent = true;
    } else if (!env.token) {
      announceNoLogin(agent, session, noLoginNotice(got));
      return undefined;
    }
  }
  for (const [name, value] of Object.entries(envClaimHeaders(env))) headers.set(name, value);
  headers.set(HEADER_CLIENT, `${CLIENT_PRODUCT}/${clientVersion()}`);
  return { headers, viaAgent };
}

export async function forward(name: string, payload: unknown): Promise<OpenCodeAnswer | null> {
  try {
    const env = pluginEnv();
    const deadline = Date.now() + env.timeoutMs;
    const fields: Record<string, unknown> = isObject(payload) ? { ...payload } : {};
    if (typeof fields.sessionID === "string") fields.session_id = fields.sessionID;
    const agent = agentSettings();
    const request = await requestHeaders(env, agent, deadline, typeof fields.sessionID === "string" ? fields.sessionID : undefined);
    if (!request) return null;
    const { headers, viaAgent } = request;
    const res = await fetch(`${env.url}/hook/${Harness.OpenCode}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...fields, hook_event_name: name }),
      signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    });
    if (res.status === UNAUTHORIZED || res.status === FORBIDDEN) {
      if (viaAgent) await agentForget(agent);
      else await forgetHelperHeaders(env);
    }
    if (res.status !== OK) return null;
    const answer: unknown = await res.json();
    return isObject(answer) ? (answer as OpenCodeAnswer) : null;
  } catch {
    return null;
  }
}
