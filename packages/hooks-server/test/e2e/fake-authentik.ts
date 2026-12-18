import { generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvVar } from "@stateforge-labs/harness-hooks";

export const TOKEN_PATH = "/application/o/token/";
export const CLIENT_ID = "hooks-server-test";
export const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const ISSUER = "https://authentik.test/application/o/ohs/";
const AUDIENCE = "ohs-test";
const DEFAULT_TTL_S = 300;
const MS_PER_SECOND = 1000;
const ALG = "ES256";

export interface RecordedTokenRequest {
  method: string;
  path: string;
  contentType: string | null;
  form: Record<string, string>;
  at: number;
}

export interface FakeAuthentikOptions {
  ttlS?: number;
}

const b64 = (value: object | Buffer): string => Buffer.from(value instanceof Buffer ? value : JSON.stringify(value)).toString("base64url");

/** A fake Authentik token endpoint. It signs real ES256 JWTs with a test key and records every request. */
export class FakeAuthentik {
  readonly requests: RecordedTokenRequest[] = [];
  readonly issued: string[] = [];
  ttlS: number;
  failStatus: number | null = null;
  delayMs = 0;
  readonly #dir = mkdtempSync(join(tmpdir(), "fake-authentik-"));
  readonly #assertionFile = join(this.#dir, "assertion");
  readonly #privateKey: KeyObject;
  readonly #publicKey: KeyObject;
  readonly #server: ReturnType<typeof Bun.serve>;

  constructor(options: FakeAuthentikOptions = {}) {
    this.ttlS = options.ttlS ?? DEFAULT_TTL_S;
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#privateKey = pair.privateKey;
    this.#publicKey = pair.publicKey;
    this.writeAssertion(`test-assertion-${crypto.randomUUID()}`);
    this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => this.#handle(req) });
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.port}`;
  }

  get tokenUrl(): string {
    return `${this.url}${TOKEN_PATH}`;
  }

  get assertionFile(): string {
    return this.#assertionFile;
  }

  /** Replaces the content of the assertion file, as the kubelet does when it rotates the projected token. */
  writeAssertion(text: string): string {
    writeFileSync(this.#assertionFile, `${text}\n`);
    return text;
  }

  /** The scope of each token request, in order (undefined when a request had none). */
  get scopes(): (string | undefined)[] {
    return this.requests.map((r) => r.form.scope);
  }

  /** The three settings that point a hooks-server at this endpoint. */
  env(): Record<string, string> {
    return {
      [EnvVar.PolicyTokenUrl]: this.tokenUrl,
      [EnvVar.PolicyClientId]: CLIENT_ID,
      [EnvVar.PolicyAssertionFile]: this.#assertionFile,
    };
  }

  /** The same three settings under other variable names, for the middleware modules that read them. */
  envAs(names: { tokenUrl: string; clientId: string; assertionFile: string }): Record<string, string> {
    return { [names.tokenUrl]: this.tokenUrl, [names.clientId]: CLIENT_ID, [names.assertionFile]: this.#assertionFile };
  }

  /** Signs a token with the test key. `exp` is in seconds since the epoch. */
  mint(claims: Record<string, unknown> = {}): string {
    const now = Math.floor(Date.now() / MS_PER_SECOND);
    const header = b64({ alg: ALG, typ: "JWT", kid: "test-key" });
    const payload = b64({ iss: ISSUER, aud: AUDIENCE, sub: CLIENT_ID, iat: now, exp: now + this.ttlS, jti: crypto.randomUUID(), ...claims });
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key: this.#privateKey, dsaEncoding: "ieee-p1363" });
    return `${header}.${payload}.${b64(signature)}`;
  }

  /** True when the token is a JWT that this fake signed and that has not expired. */
  isValid(token: string): boolean {
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [header, payload, signature] = parts as [string, string, string];
    const signed = verify("sha256", Buffer.from(`${header}.${payload}`), { key: this.#publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
    if (!signed) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: number };
    return typeof claims.exp === "number" && claims.exp * MS_PER_SECOND > Date.now();
  }

  stop(): void {
    this.#server.stop(true);
    rmSync(this.#dir, { recursive: true, force: true });
  }

  async #handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const form = Object.fromEntries(new URLSearchParams(await req.text()).entries());
    this.requests.push({ method: req.method, path: url.pathname, contentType: req.headers.get("content-type"), form, at: Date.now() });
    if (this.delayMs > 0) await Bun.sleep(this.delayMs);
    if (req.method !== "POST" || url.pathname !== TOKEN_PATH) return new Response("{}", { status: 404 });
    if (this.failStatus !== null) return Response.json({ error: "server_error" }, { status: this.failStatus });
    if (form.grant_type !== "client_credentials" || form.client_assertion_type !== ASSERTION_TYPE || form.client_id !== CLIENT_ID || !form.client_assertion) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const token = this.mint();
    this.issued.push(token);
    return Response.json({ access_token: token, token_type: "Bearer", expires_in: this.ttlS });
  }
}

let shared: FakeAuthentik | undefined;

/** One fake endpoint for the whole test process, for tests that only need a working token. */
export function sharedAuthentik(): FakeAuthentik {
  shared ??= new FakeAuthentik();
  return shared;
}

export function stopSharedAuthentik(): void {
  shared?.stop();
  shared = undefined;
}
