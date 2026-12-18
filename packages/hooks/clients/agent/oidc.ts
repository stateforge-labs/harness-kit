import { accessClaims } from "./jwt.ts";
import { isSecureUrl } from "./settings.ts";

const HTTP_TIMEOUT_MS = 15_000;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DEFINITIVE_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "invalid_request", "access_denied", "expired_token"]);

export class OidcError extends Error {
  constructor(
    message: string,
    /** The OAuth `error` code when the server sent one. */
    readonly code?: string,
    /** True when the server said the grant is dead (a retry cannot help). */
    readonly definitive = false,
  ) {
    super(message);
  }
}

export interface Discovery {
  issuer: string;
  tokenEndpoint: string;
  authorizationEndpoint?: string;
  deviceEndpoint?: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Epoch seconds. */
  exp: number;
  user?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    return isObject(body) ? body : {};
  } catch {
    return {};
  }
}

function secureEndpoint(name: string, value: unknown): string {
  const url = text(value);
  if (url === undefined || !isSecureUrl(url)) throw new OidcError(`the discovery document has no usable ${name}`);
  return url;
}

export async function discover(issuer: string): Promise<Discovery> {
  let res: Response;
  try {
    res = await fetch(`${issuer}.well-known/openid-configuration`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), headers: { accept: "application/json" }, redirect: "error" });
  } catch (error) {
    throw new OidcError(`cannot reach the identity provider: ${(error as Error).message}`);
  }
  if (!res.ok) throw new OidcError(`the discovery request answered ${res.status}`);
  const doc = await readJson(res);
  const claimed = text(doc.issuer);
  if (claimed === undefined) throw new OidcError("the discovery document names no issuer");
  if (claimed !== issuer && `${claimed}/` !== issuer) throw new OidcError("the discovery document names a different issuer");
  const authorization = text(doc.authorization_endpoint);
  const device = text(doc.device_authorization_endpoint);
  return {
    issuer,
    tokenEndpoint: secureEndpoint("token_endpoint", doc.token_endpoint),
    authorizationEndpoint: authorization !== undefined && isSecureUrl(authorization) ? authorization : undefined,
    deviceEndpoint: device !== undefined && isSecureUrl(device) ? device : undefined,
  };
}

async function postForm(url: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      // A redirect would send the refresh token or the device code to another URL (even an http one).
      redirect: "error",
    });
    return { status: res.status, body: await readJson(res) };
  } catch (error) {
    throw new OidcError(`cannot reach the identity provider: ${(error as Error).message}`);
  }
}

/** The OAuth `error` value, limited to the characters the RFC allows, so a message never echoes anything else. */
const errorCode = (body: Record<string, unknown>): string | undefined => {
  const code = text(body.error);
  return code !== undefined && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : undefined;
};

function failure(status: number, body: Record<string, unknown>): OidcError {
  const code = errorCode(body);
  return new OidcError(`the identity provider answered ${status}${code ? ` (${code})` : ""}`, code, code !== undefined && DEFINITIVE_ERRORS.has(code));
}

function tokenSet(body: Record<string, unknown>, previousRefresh?: string): TokenSet {
  const accessToken = text(body.access_token);
  if (accessToken === undefined) throw new OidcError("the token response has no access_token");
  const claims = accessClaims(accessToken);
  const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
  const exp = claims.exp ?? (expiresIn !== undefined ? nowSeconds() + Math.floor(expiresIn) : undefined);
  if (exp === undefined) throw new OidcError("the token response has no expiry");
  return { accessToken, refreshToken: text(body.refresh_token) ?? previousRefresh, exp, user: claims.user };
}

/** Builds a token set from the fields login hands over (`access_token`, `refresh_token`, `expires_in`). */
export const tokenSetFrom = (body: Record<string, unknown>): TokenSet => tokenSet(body);

export async function refresh(d: Discovery, clientId: string, refreshToken: string): Promise<TokenSet> {
  const { status, body } = await postForm(d.tokenEndpoint, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
  if (status !== 200) throw failure(status, body);
  return tokenSet(body, refreshToken);
}

export interface DeviceGrant {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresInS: number;
  intervalS: number;
}

export async function startDevice(d: Discovery, clientId: string, scope: string): Promise<DeviceGrant> {
  if (d.deviceEndpoint === undefined) throw new OidcError("the identity provider offers no device authorization endpoint; try 'login --browser'");
  const { status, body } = await postForm(d.deviceEndpoint, { client_id: clientId, scope });
  if (status !== 200) throw failure(status, body);
  const deviceCode = text(body.device_code);
  const userCode = text(body.user_code);
  const verificationUri = text(body.verification_uri) ?? text(body.verification_url);
  if (deviceCode === undefined || userCode === undefined || verificationUri === undefined) throw new OidcError("the device authorization response is incomplete");
  const interval = typeof body.interval === "number" && body.interval > 0 ? body.interval : 5;
  const expires = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 600;
  return { deviceCode, userCode, verificationUri, verificationUriComplete: text(body.verification_uri_complete), expiresInS: expires, intervalS: interval };
}

const SLOW_DOWN_STEP_S = 5;

/** Polls the token endpoint at the server's interval; `authorization_pending` waits, `slow_down` adds 5 s. `wait` takes seconds. */
export async function pollDevice(d: Discovery, clientId: string, grant: DeviceGrant, wait: (seconds: number) => Promise<void>): Promise<TokenSet> {
  let interval = grant.intervalS;
  const deadline = Date.now() + grant.expiresInS * 1000;
  for (;;) {
    await wait(interval);
    if (Date.now() > deadline) throw new OidcError("the device code expired before the login finished", "expired_token", true);
    const { status, body } = await postForm(d.tokenEndpoint, { grant_type: DEVICE_GRANT, device_code: grant.deviceCode, client_id: clientId });
    if (status === 200) return tokenSet(body);
    const code = errorCode(body);
    if (code === "authorization_pending") continue;
    if (code === "slow_down") {
      interval += SLOW_DOWN_STEP_S;
      continue;
    }
    throw failure(status, body);
  }
}

export async function exchangeCode(d: Discovery, clientId: string, code: string, redirectUri: string, verifier: string): Promise<TokenSet> {
  const { status, body } = await postForm(d.tokenEndpoint, { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
  if (status !== 200) throw failure(status, body);
  return tokenSet(body);
}
