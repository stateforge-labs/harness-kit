import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  ASSERTION_TYPE,
  AuthMessage,
  DEFAULT_TOKEN_SCOPE,
  FORM_CONTENT_TYPE,
  FormField,
  GRANT_TYPE,
  HTTP_OK,
  JWT_PARTS,
  JWT_PAYLOAD_INDEX,
  MS_PER_SECOND,
  TOKEN_FETCH_REDIRECT,
  TOKEN_MAX_BODY_BYTES,
  TOKEN_REFRESH_MARGIN_S,
} from "./constants.ts";

export interface TokenSource {
  /** An access token that is valid now. Rejects with a TokenError when none can be had. */
  get(): Promise<string>;
  /** Drops the cached token, but only when it is still the one that the service rejected. */
  invalidate(rejected: string): void;
}

export interface TokenSourceOptions {
  tokenUrl: string;
  clientId: string;
  assertionFile: string;
  /** The OAuth scope of the request. Default: "openid ohs-caller". */
  scope?: string;
  timeoutMs: number;
  now?: () => number;
  fetch?: typeof fetch;
}

/** The message is fixed text and never holds a token, an assertion or a response body. */
export class TokenError extends Error {}

interface Cached {
  token: string;
  usableUntil: number;
}

const TokenAnswer = z.object({ access_token: z.string().min(1), expires_in: z.number().positive().optional() });

function jwtExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== JWT_PARTS) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[JWT_PAYLOAD_INDEX] ?? "", "base64url").toString("utf8"));
    const exp = typeof claims === "object" && claims !== null ? (claims as { exp?: unknown }).exp : undefined;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * MS_PER_SECOND : null;
  } catch {
    return null;
  }
}

export class AuthentikTokenSource implements TokenSource {
  readonly #options: TokenSourceOptions;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  #cached: Cached | undefined;
  #inflight: Promise<string> | undefined;

  constructor(options: TokenSourceOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#fetch = options.fetch ?? fetch;
  }

  get(): Promise<string> {
    const cached = this.#cached;
    if (cached !== undefined && this.#now() < cached.usableUntil) return Promise.resolve(cached.token);
    if (this.#inflight !== undefined) return this.#inflight;
    const request = this.#fetchToken().finally(() => {
      this.#inflight = undefined;
    });
    this.#inflight = request;
    return request;
  }

  invalidate(rejected: string): void {
    if (this.#cached?.token === rejected) this.#cached = undefined;
  }

  async #fetchToken(): Promise<string> {
    const assertion = await this.#readAssertion();
    const body = new URLSearchParams({
      [FormField.GrantType]: GRANT_TYPE,
      [FormField.ClientId]: this.#options.clientId,
      [FormField.AssertionType]: ASSERTION_TYPE,
      [FormField.Assertion]: assertion,
      [FormField.Scope]: this.#options.scope ?? DEFAULT_TOKEN_SCOPE,
    });
    let response: Response;
    try {
      response = await this.#fetch(this.#options.tokenUrl, {
        method: "POST",
        headers: { "content-type": FORM_CONTENT_TYPE },
        body,
        redirect: TOKEN_FETCH_REDIRECT,
        signal: AbortSignal.timeout(this.#options.timeoutMs),
      });
    } catch {
      throw new TokenError(AuthMessage.Network);
    }
    if (response.status !== HTTP_OK) {
      await response.body?.cancel().catch(() => {});
      throw new TokenError(AuthMessage.Status(response.status));
    }
    const text = await this.#readCapped(response);
    const answer = TokenAnswer.safeParse(parseJson(text));
    if (!answer.success) throw new TokenError(AuthMessage.Invalid);
    const token = answer.data.access_token;
    const expiresAt = jwtExpiryMs(token) ?? (answer.data.expires_in === undefined ? null : this.#now() + answer.data.expires_in * MS_PER_SECOND);
    if (expiresAt === null) throw new TokenError(AuthMessage.NoExpiry);
    this.#cached = { token, usableUntil: expiresAt - TOKEN_REFRESH_MARGIN_S * MS_PER_SECOND };
    return token;
  }

  async #readAssertion(): Promise<string> {
    let text: string;
    try {
      text = await readFile(this.#options.assertionFile, "utf8");
    } catch {
      throw new TokenError(AuthMessage.AssertionUnreadable);
    }
    const assertion = text.trim();
    if (assertion === "") throw new TokenError(AuthMessage.AssertionEmpty);
    return assertion;
  }

  async #readCapped(response: Response): Promise<string> {
    try {
      const declared = response.headers.get("content-length");
      if (declared !== null && Number(declared) > TOKEN_MAX_BODY_BYTES) throw new TokenError(AuthMessage.TooLarge);
      const text = await response.text();
      if (text.length > TOKEN_MAX_BODY_BYTES) throw new TokenError(AuthMessage.TooLarge);
      return text;
    } catch (err) {
      throw err instanceof TokenError ? err : new TokenError(AuthMessage.Network);
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
