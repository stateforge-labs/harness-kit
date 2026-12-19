// The direct call: the agent cannot be reached, so this process loads the stored login, renews the access token and posts once.
// The access token lives in this process only. Loaded with import() when the agent path fails.
import { openStore } from "../agent/store.ts";
import { discover, nowSeconds, OidcError, refresh } from "../agent/oidc.ts";
import { authSettings } from "../agent/settings.ts";
import { prepareSocketDir } from "../agent/paths.ts";
import { releaseLock, takeLock } from "../agent/lock.ts";
import type { ShimEnv } from "../../src/env.ts";
import { noLoginNotice } from "../shim/agent-constants.ts";
import { forgetHelperHeaders, helperHeaders } from "../shim/headers.ts";
import { envClaimHeaders } from "../shim/claims.ts";
import { BEARER_PREFIX, CLIENT_PRODUCT, HEADER_AUTHORIZATION, HEADER_CLIENT, HEADER_CONTENT_TYPE, HELPER_FAILED, JSON_CONTENT_TYPE, TIMEOUT_ERROR_NAME } from "../shim/headers-constants.ts";
import { clientVersion } from "../../src/env.ts";
import type { AgentSettings } from "../shim/agent-files.ts";
import { DIRECT_LOCK_NAME, DIRECT_LOCK_POLL_MS, HTTP_FORBIDDEN, HTTP_OK, HTTP_UNAUTHORIZED } from "./constants.ts";
import { HookFailure } from "./hook.ts";
import { dropLock, holdLock } from "./held-locks.ts";

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Gives up with a timeout failure when `work` is not done by the deadline. */
function within<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new HookFailure("timeout")), Math.max(0, deadline - Date.now()))));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The access token from the stored login: one renewal. The rotated refresh token is saved first, as the agent does. */
async function storedLoginToken(agent: AgentSettings, deadline: number): Promise<string> {
  let settings;
  try {
    settings = authSettings();
  } catch (error) {
    throw new HookFailure(`no login settings (${(error as Error).message})`, noLoginNotice({ reason: "unsafe_settings" }));
  }
  const store = openStore();
  await prepareSocketDir(agent.dir).catch(() => undefined);
  // Two direct calls at once must not present one refresh token twice (the provider could revoke the family): one renews at a time.
  const lock = `${agent.dir}/${DIRECT_LOCK_NAME}`;
  while (!(await takeLock(lock))) {
    if (Date.now() >= deadline) throw new HookFailure("timeout");
    await sleep(DIRECT_LOCK_POLL_MS);
  }
  holdLock(lock);
  try {
    const stored = await store.load(settings.issuer).catch(() => undefined);
    if (stored === undefined) throw new HookFailure("no stored login", noLoginNotice({ reason: "not_logged_in" }));
    try {
      const next = await refresh(await discover(settings.issuer), stored.client_id, stored.refresh_token);
      if (next.refreshToken !== undefined && next.refreshToken !== stored.refresh_token) {
        await store.save({ issuer: settings.issuer, client_id: stored.client_id, refresh_token: next.refreshToken });
      }
      if (next.exp - nowSeconds() <= 0) throw new HookFailure("token already expired");
      return next.accessToken;
    } catch (error) {
      if (error instanceof HookFailure) throw error;
      const definitive = error instanceof OidcError && error.definitive;
      throw new HookFailure("refresh failed", noLoginNotice({ reason: "refresh_failed", ...(definitive ? { definitive: true } : {}) }));
    }
  } finally {
    await releaseLock(lock);
    dropLock(lock);
  }
}

async function requestHeaders(env: ShimEnv, agent: AgentSettings, deadline: number): Promise<{ headers: Headers; helper: boolean }> {
  const headers = new Headers({ [HEADER_CONTENT_TYPE]: JSON_CONTENT_TYPE });
  let helper = false;
  if (env.token) headers.set(HEADER_AUTHORIZATION, `${BEARER_PREFIX}${env.token}`);
  if (env.headersHelper) {
    const extra = await helperHeaders(env, deadline);
    if (!extra) throw new HookFailure(HELPER_FAILED);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    helper = true;
  } else if (agent.enabled) {
    if (!agent.secureUrl) throw new HookFailure("the hook URL is not https", noLoginNotice({ reason: "insecure_url" }));
    headers.set(HEADER_AUTHORIZATION, `${BEARER_PREFIX}${await storedLoginToken(agent, deadline)}`);
  }
  for (const [name, value] of Object.entries(envClaimHeaders(env))) headers.set(name, value);
  headers.set(HEADER_CLIENT, `${CLIENT_PRODUCT}/${clientVersion()}`);
  return { headers, helper };
}

/** One POST to the server with a token this process got itself. Throws `HookFailure` for anything but a JSON object answer. */
export async function directHook(harness: string, body: string, env: ShimEnv, agent: AgentSettings, deadline: number): Promise<string> {
  const { headers, helper } = await within(requestHeaders(env, agent, deadline), deadline);
  let res: Response;
  try {
    res = await fetch(`${env.url}/hook/${harness}`, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())) });
  } catch (err) {
    throw new HookFailure(err instanceof Error && err.name === TIMEOUT_ERROR_NAME ? "timeout" : "server unreachable");
  }
  if ((res.status === HTTP_UNAUTHORIZED || res.status === HTTP_FORBIDDEN) && helper) await forgetHelperHeaders(env);
  if (res.status !== HTTP_OK) throw new HookFailure(`server answered ${res.status}`);
  const text = (await res.text()).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HookFailure("server answer is not JSON");
  }
  if (!isObject(parsed)) throw new HookFailure("server answer is not a JSON object");
  return text;
}
