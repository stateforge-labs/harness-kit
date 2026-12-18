import type { Identity } from "@stateforge-labs/harness-hooks";
import { BEARER_PREFIX, TokenError, type TokenSource } from "../auth/index.ts";
import { HTTP_OK, HTTP_UNAUTHORIZED, MS_PER_SECOND, POLICY_FETCH_REDIRECT, POLICY_JSON_CONTENT_TYPE, POLICY_MAX_BODY_BYTES, POLICY_RESOLVE_PATH, POLICY_RETRY_AFTER_ERROR_MS, PolicyHeader, PolicyMessage } from "./constants.ts";
import { EffectivePolicySchema, type EffectivePolicy } from "./schema.ts";

export interface PolicyKey {
  uid: string;
  project: string | null;
  role: string | null;
  domain: string | null;
  agentType: string | null;
  locale: string | null;
}

export interface RulesProvider {
  get(key: PolicyKey, principal: Identity): Promise<EffectivePolicy | null>;
}

export interface HttpRulesProviderOptions {
  url: string;
  caller: string;
  tokens: TokenSource;
  timeoutMs: number;
  defaultTtlS: number;
  cacheMax: number;
  retryAfterErrorMs?: number;
  now?: () => number;
  onError?: (message: string) => void;
}

interface CacheEntry {
  policy: EffectivePolicy | null;
  expiresAt: number;
  retryAt: number;
}

class PolicyRequestError extends Error {}

const errorReason = (err: unknown): string => (err instanceof PolicyRequestError || err instanceof TokenError ? err.message : err instanceof Error ? err.name : PolicyMessage.Unknown);

export class HttpRulesProvider implements RulesProvider {
  readonly #options: HttpRulesProviderOptions;
  readonly #now: () => number;
  readonly #retryAfterMs: number;
  readonly #onError: (message: string) => void;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #inflight = new Map<string, Promise<EffectivePolicy | null>>();

  constructor(options: HttpRulesProviderOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#retryAfterMs = options.retryAfterErrorMs ?? POLICY_RETRY_AFTER_ERROR_MS;
    this.#onError = options.onError ?? (() => {});
  }

  get(key: PolicyKey, principal: Identity): Promise<EffectivePolicy | null> {
    const id = JSON.stringify([key.uid, key.project, key.role, key.domain, key.agentType, key.locale]);
    const entry = this.#cache.get(id);
    const now = this.#now();
    if (entry && (now < entry.expiresAt || now < entry.retryAt)) {
      this.#cache.delete(id);
      this.#cache.set(id, entry);
      return Promise.resolve(entry.policy);
    }
    const pending = this.#inflight.get(id);
    if (pending) return pending;
    const request = this.#refresh(id, key, principal).finally(() => this.#inflight.delete(id));
    this.#inflight.set(id, request);
    return request;
  }

  async #refresh(id: string, key: PolicyKey, principal: Identity): Promise<EffectivePolicy | null> {
    const stale = this.#cache.get(id)?.policy ?? null;
    let fetched: EffectivePolicy;
    try {
      fetched = await this.#request(key, principal);
    } catch (err) {
      this.#onError(PolicyMessage.Failed(errorReason(err)));
      this.#store(id, { policy: stale, expiresAt: 0, retryAt: this.#now() + this.#retryAfterMs });
      return stale;
    }
    const policy = stale !== null && stale.sha256 === fetched.sha256 ? stale : fetched;
    this.#store(id, { policy, expiresAt: this.#now() + fetched.ttl_s * MS_PER_SECOND, retryAt: 0 });
    return policy;
  }

  #store(id: string, entry: CacheEntry): void {
    this.#cache.delete(id);
    this.#cache.set(id, entry);
    while (this.#cache.size > this.#options.cacheMax) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  async #request(key: PolicyKey, principal: Identity): Promise<EffectivePolicy> {
    const body = JSON.stringify({
      principal: { uid: principal.uid, user: principal.user, groups: principal.groups },
      project: key.project,
      domain: key.domain,
      role: key.role,
      agent_type: key.agentType,
    });
    let token = await this.#options.tokens.get();
    let response = await this.#post(token, body, principal);
    if (response.status === HTTP_UNAUTHORIZED) {
      await response.body?.cancel().catch(() => {});
      this.#options.tokens.invalidate(token);
      token = await this.#options.tokens.get();
      response = await this.#post(token, body, principal);
    }
    if (response.status !== HTTP_OK) {
      await response.body?.cancel().catch(() => {});
      throw new PolicyRequestError(PolicyMessage.Status(response.status));
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) > POLICY_MAX_BODY_BYTES) {
      await response.body?.cancel();
      throw new PolicyRequestError(PolicyMessage.TooLarge);
    }
    const text = await readCapped(response);
    const parsed = EffectivePolicySchema.safeParse(parseJson(text));
    if (!parsed.success) throw new PolicyRequestError(PolicyMessage.Invalid);
    return parsed.data;
  }

  #post(token: string, body: string, principal: Identity): Promise<Response> {
    const headers: Record<string, string> = {
      [PolicyHeader.ContentType]: POLICY_JSON_CONTENT_TYPE,
      [PolicyHeader.Caller]: this.#options.caller,
      [PolicyHeader.Authorization]: `${BEARER_PREFIX}${token}`,
      [PolicyHeader.Uid]: principal.uid,
    };
    if (principal.user !== null) headers[PolicyHeader.User] = principal.user;
    if (principal.groups.length > 0) headers[PolicyHeader.Groups] = principal.groups.join(",");
    if (principal.locale !== null) headers[PolicyHeader.Locale] = principal.locale;
    return fetch(`${this.#options.url}${POLICY_RESOLVE_PATH}`, {
      method: "POST",
      headers,
      body,
      redirect: POLICY_FETCH_REDIRECT,
      signal: AbortSignal.timeout(this.#options.timeoutMs),
    });
  }
}

async function readCapped(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > POLICY_MAX_BODY_BYTES) {
      await reader.cancel();
      throw new PolicyRequestError(PolicyMessage.TooLarge);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
