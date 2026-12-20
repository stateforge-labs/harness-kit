import { createHash, createPublicKey, createSign, createVerify, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from "node:crypto";

// A fake Authentik for the login and agent tests: OIDC discovery, device authorization (RFC 8628), a token endpoint with the
// device_code, authorization_code + PKCE S256 and refresh_token grants (the refresh token rotates), an authorize endpoint that
// redirects at once, and JWTs signed with a test key. Tokens are real JWTs with `preferred_username`, `eng_uid`, `groups`, `exp`.

const PROVIDER_PATH = "/application/o/mcp-gateway/";
const DEVICE_PATH = "/application/o/device/";
const TOKEN_PATH = "/application/o/token/";
const AUTHORIZE_PATH = "/application/o/authorize/";
const REDIRECT_PATTERN = /^http:\/\/(localhost|127\.0\.0\.1):[0-9]+\/callback$/;
const KEY_ID = "test-key";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export interface FakeAuthentikOptions {
  clientId?: string;
  user?: string;
  uid?: string;
  groups?: string[];
  /** Lifetime of the access tokens it issues; change `accessTtlS` on the running fake to change later ones. */
  accessTtlS?: number;
  /** A rotating refresh token (the default) invalidates the old one at each refresh. */
  rotate?: boolean;
  /** The device `interval` it announces, in seconds. */
  deviceIntervalS?: number;
  /** How many polls of a device code answer `authorization_pending` before it succeeds. */
  pendingPolls?: number;
  /** The 1-based poll that answers `slow_down` (once). */
  slowDownAtPoll?: number;
  /** `deny` answers `access_denied` once the pending polls are done. */
  deviceOutcome?: "approve" | "deny";
}

export interface RecordedRequest {
  method: string;
  path: string;
  /** The form fields or query parameters. They can hold tokens: assert on them, never print them. */
  params: Record<string, string>;
  /** `Date.now()` when the request arrived. */
  at: number;
}

export interface FakeAuthentik {
  /** The server origin, `http://127.0.0.1:<port>`. */
  readonly base: string;
  /** `<base>/application/o/mcp-gateway/`, the value for `HOOK_AUTH_ISSUER`. */
  readonly issuer: string;
  readonly clientId: string;
  /** The public JWK of the signing key (as the provider's `jwks/` serves it). */
  readonly jwk: Record<string, unknown>;
  accessTtlS: number;
  rotate: boolean;
  deviceIntervalS: number;
  pendingPolls: number;
  slowDownAtPoll: number | undefined;
  deviceOutcome: "approve" | "deny";
  /** The token endpoint waits this long before it answers a refresh_token grant (a refresh that is in flight). */
  refreshDelayMs: number;
  /** The next this-many refresh_token grants answer 503 (a provider that is briefly down); then it answers as usual. */
  refreshFailures: number;
  /** The token endpoint answers every POST with a 307 to this URL (a provider that redirects the token request). */
  tokenRedirectTo: string | undefined;
  /** The discovery document has no `issuer` field. */
  omitIssuer: boolean;
  /** The access tokens it issues carry no `iat` claim. */
  omitIat: boolean;
  readonly requests: RecordedRequest[];
  /** Every token it issued, in order. */
  readonly issued: { access: string[]; refresh: string[] };
  /** Requests that reached the token endpoint with this grant type. */
  grants(grantType: string): RecordedRequest[];
  /** Every refresh token it knows answers `invalid_grant` from now on. */
  killRefreshTokens(): void;
  /** Mints a token response body as the token endpoint would (for a test that plays the bootstrap's login file). */
  mint(): { access_token: string; refresh_token: string; expires_in: number };
  stop(): Promise<void>;
}

const b64 = (value: string | Buffer): string => Buffer.from(value).toString("base64url");

interface TestKey {
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

let testKey: TestKey | undefined;
function signingKey(): TestKey {
  if (testKey === undefined) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    testKey = { privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid: KEY_ID, alg: "RS256", use: "sig" } };
  }
  return testKey;
}

/** Verifies an RS256 JWT signed by the fake; returns its claims, or undefined when the signature or `exp` is wrong. */
export function verifyJwt(token: string, jwk: Record<string, unknown>): Record<string, unknown> | undefined {
  const [header, payload, signature] = token.split(".");
  if (header === undefined || payload === undefined || signature === undefined) return undefined;
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  if (!verifier.verify(createPublicKey({ key: jwk as never, format: "jwk" }), Buffer.from(signature, "base64url"))) return undefined;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  return typeof claims.exp === "number" && claims.exp > Date.now() / 1000 ? claims : undefined;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const oauthError = (error: string, status = 400): Response => json({ error, error_description: error }, status);

export function startFakeAuthentik(options: FakeAuthentikOptions = {}): FakeAuthentik {
  const clientId = options.clientId ?? "mcp-gateway";
  const user = options.user ?? "alice";
  const uid = options.uid ?? "7f3c1c52-6c0e-4f0e-9d0b-1f9a5a3b1a11";
  const groups = options.groups ?? ["eng", "platform"];
  const key = signingKey();
  const requests: RecordedRequest[] = [];
  const issued = { access: [] as string[], refresh: [] as string[] };
  const refreshTokens = new Map<string, { alive: boolean }>();
  const devices = new Map<string, { polls: number; slowed: boolean }>();
  const codes = new Map<string, { challenge: string; redirectUri: string }>();
  let origin = "";

  const accessToken = (): string => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KEY_ID }));
    const payload = b64(
      JSON.stringify({
        iss: `${origin}${PROVIDER_PATH}`,
        aud: clientId,
        sub: createHash("sha256").update(uid).digest("hex"),
        preferred_username: user,
        eng_uid: uid,
        groups,
        ...(fake.omitIat ? {} : { iat: now }),
        exp: now + fake.accessTtlS,
        jti: randomUUID(),
      }),
    );
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${payload}`);
    const token = `${header}.${payload}.${b64(signer.sign(key.privateKey))}`;
    issued.access.push(token);
    return token;
  };

  const newRefresh = (): string => {
    const token = `rt-${randomBytes(24).toString("hex")}`;
    refreshTokens.set(token, { alive: true });
    issued.refresh.push(token);
    return token;
  };

  const tokenBody = (refreshToken: string): Record<string, unknown> => ({
    access_token: accessToken(),
    token_type: "Bearer",
    expires_in: fake.accessTtlS,
    refresh_token: refreshToken,
    scope: "openid profile email offline_access",
  });

  const tokenEndpoint = (p: Record<string, string>): Response => {
    if (p.client_id !== clientId) return oauthError("invalid_client", 401);
    switch (p.grant_type) {
      case DEVICE_GRANT: {
        const device = devices.get(p.device_code ?? "");
        if (device === undefined) return oauthError("invalid_grant");
        device.polls += 1;
        if (fake.slowDownAtPoll === device.polls && !device.slowed) {
          device.slowed = true;
          return oauthError("slow_down");
        }
        if (device.polls <= fake.pendingPolls) return oauthError("authorization_pending");
        if (fake.deviceOutcome === "deny") return oauthError("access_denied");
        devices.delete(p.device_code!);
        return json(tokenBody(newRefresh()));
      }
      case "authorization_code": {
        const pending = codes.get(p.code ?? "");
        codes.delete(p.code ?? "");
        if (pending === undefined || p.redirect_uri !== pending.redirectUri) return oauthError("invalid_grant");
        const challenge = createHash("sha256")
          .update(p.code_verifier ?? "")
          .digest("base64url");
        if (challenge !== pending.challenge) return oauthError("invalid_grant");
        return json(tokenBody(newRefresh()));
      }
      case "refresh_token": {
        const known = refreshTokens.get(p.refresh_token ?? "");
        if (known === undefined || !known.alive) return oauthError("invalid_grant");
        if (!fake.rotate) return json(tokenBody(p.refresh_token!));
        known.alive = false;
        return json(tokenBody(newRefresh()));
      }
      default:
        return oauthError("unsupported_grant_type");
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const params: Record<string, string> = Object.fromEntries(url.searchParams);
      if (req.method === "POST") Object.assign(params, Object.fromEntries(new URLSearchParams(await req.text())));
      requests.push({ method: req.method, path: url.pathname, params, at: Date.now() });

      if (req.method === "GET" && url.pathname === `${PROVIDER_PATH}.well-known/openid-configuration`) {
        return json({
          ...(fake.omitIssuer ? {} : { issuer: `${origin}${PROVIDER_PATH}` }),
          authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
          token_endpoint: `${origin}${TOKEN_PATH}`,
          device_authorization_endpoint: `${origin}${DEVICE_PATH}`,
          jwks_uri: `${origin}${PROVIDER_PATH}jwks/`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT],
          code_challenge_methods_supported: ["plain", "S256"],
          scopes_supported: ["openid", "profile", "email", "offline_access"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      if (req.method === "GET" && url.pathname === `${PROVIDER_PATH}jwks/`) return json({ keys: [key.jwk] });
      if (req.method === "POST" && url.pathname === DEVICE_PATH) {
        if (params.client_id !== clientId) return oauthError("invalid_client", 401);
        const deviceCode = `dc-${randomBytes(16).toString("hex")}`;
        devices.set(deviceCode, { polls: 0, slowed: false });
        return json({
          device_code: deviceCode,
          user_code: "ABCD-EFGH",
          verification_uri: `${origin}/if/device/`,
          verification_uri_complete: `${origin}/if/device/?code=ABCD-EFGH`,
          expires_in: 600,
          interval: fake.deviceIntervalS,
        });
      }
      if (req.method === "POST" && url.pathname === TOKEN_PATH) {
        if (fake.tokenRedirectTo !== undefined) return new Response(null, { status: 307, headers: { location: fake.tokenRedirectTo } });
        if (params.grant_type === "refresh_token" && fake.refreshDelayMs > 0) await Bun.sleep(fake.refreshDelayMs);
        if (params.grant_type === "refresh_token" && fake.refreshFailures > 0) {
          fake.refreshFailures -= 1;
          return new Response("unavailable", { status: 503 });
        }
        return tokenEndpoint(params);
      }
      if (req.method === "GET" && url.pathname === AUTHORIZE_PATH) {
        const redirectUri = params.redirect_uri ?? "";
        if (params.client_id !== clientId || params.response_type !== "code" || !REDIRECT_PATTERN.test(redirectUri)) return new Response("bad authorize request", { status: 400 });
        if (params.code_challenge_method !== "S256" || !params.code_challenge) return new Response("PKCE S256 is required", { status: 400 });
        const code = `ac-${randomBytes(16).toString("hex")}`;
        codes.set(code, { challenge: params.code_challenge, redirectUri });
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        if (params.state) target.searchParams.set("state", params.state);
        return new Response(null, { status: 302, headers: { location: target.toString() } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;

  const fake: FakeAuthentik = {
    base: origin,
    issuer: `${origin}${PROVIDER_PATH}`,
    clientId,
    jwk: key.jwk,
    accessTtlS: options.accessTtlS ?? 3600,
    rotate: options.rotate ?? true,
    deviceIntervalS: options.deviceIntervalS ?? 1,
    pendingPolls: options.pendingPolls ?? 0,
    slowDownAtPoll: options.slowDownAtPoll,
    deviceOutcome: options.deviceOutcome ?? "approve",
    refreshDelayMs: 0,
    refreshFailures: 0,
    tokenRedirectTo: undefined,
    omitIssuer: false,
    omitIat: false,
    requests,
    issued,
    grants: (grantType) => requests.filter((r) => r.path === TOKEN_PATH && r.params.grant_type === grantType),
    killRefreshTokens() {
      for (const entry of refreshTokens.values()) entry.alive = false;
    },
    mint() {
      const body = tokenBody(newRefresh());
      return { access_token: body.access_token as string, refresh_token: body.refresh_token as string, expires_in: fake.accessTtlS };
    },
    async stop() {
      await server.stop(true);
    },
  };
  return fake;
}
