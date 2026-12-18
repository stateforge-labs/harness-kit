import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvVar } from "@stateforge-labs/harness-hooks";
import { sharedAuthentik, type FakeAuthentik } from "./fake-authentik.ts";
import { hookEnvNames } from "./harness.ts";
import { POLICY_MAX_BODY_BYTES, POLICY_RESOLVE_PATH } from "../../src/policy/constants.ts";
import type { EffectivePolicy } from "../../src/policy/index.ts";

export const SERVER_ROOT = join(import.meta.dir, "..", "..");
export const MIDDLEWARE_MODULE = join(import.meta.dir, "middleware-modules", "policy-identity.ts");
export const USAGE_PATH = "/internal/v1/agent-usage";
export const TEST_AUTH_NAMES = { tokenUrl: "TEST_POLICY_TOKEN_URL", clientId: "TEST_POLICY_CLIENT_ID", assertionFile: "TEST_POLICY_ASSERTION_FILE" } as const;
export const uidOf = (name: string): string => {
  const h = createHash("sha256").update(name).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
export const SHA_A = "3d707b5adc84a93272fd10a6cc6a2c6999762e88afda31c5a16e533d32a11e96";
export const SHA_B = "eb73e5d14a704070a84ab047f31c8b729bdd71e5b0c5bec90e69faae9bb6f137";

const BASE: EffectivePolicy = JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", "effective-policy.json"), "utf8"));

export function policyDoc(patch: Partial<EffectivePolicy> & { sessionText?: string } = {}): Record<string, unknown> {
  const { sessionText, ...rest } = patch;
  const doc = { ...BASE, ...rest };
  if (sessionText !== undefined) doc.contexts = { ...BASE.contexts, session_start: sessionText };
  return doc;
}

export interface RecordedRequest {
  path: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

export class FakePolicyService {
  readonly requests: RecordedRequest[] = [];
  readonly documents = new Map<string, unknown>();
  failStatus: number | null = null;
  declareOversize = false;
  delayMs = 0;
  /** While above zero, the next requests are answered 401 before anything else, as an OHS does with a rejected token. */
  unauthorizedNext = 0;
  readonly authentik: FakeAuthentik;
  #server: ReturnType<typeof Bun.serve> | undefined;

  constructor(authentik: FakeAuthentik = sharedAuthentik()) {
    this.authentik = authentik;
  }

  async start(): Promise<FakePolicyService> {
    this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => this.#handle(req) });
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server?.port}`;
  }

  countFor(uid: string): number {
    return this.requests.filter((r) => r.body.principal?.uid === uid).length;
  }

  stop(): void {
    this.#server?.stop(true);
  }

  async #handle(req: Request): Promise<Response> {
    const body = (await req.json()) as Record<string, any>;
    this.requests.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers.entries()), body });
    if (this.delayMs > 0) await Bun.sleep(this.delayMs);
    const bearer = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (this.unauthorizedNext > 0) {
      this.unauthorizedNext--;
      return new Response("unauthorized", { status: 401 });
    }
    if (bearer === undefined || !this.authentik.isValid(bearer)) return new Response("unauthorized", { status: 401 });
    if (this.failStatus !== null) return new Response("upstream detail", { status: this.failStatus });
    if (new URL(req.url).pathname === USAGE_PATH) return Response.json({ stored: body.records?.length ?? 0 });
    if (new URL(req.url).pathname !== POLICY_RESOLVE_PATH) return new Response("{}", { status: 404 });
    if (this.declareOversize) return new Response("{}", { status: 200, headers: { "content-length": String(POLICY_MAX_BODY_BYTES + 1) } });
    const doc = this.documents.get(body.principal?.uid);
    return doc === undefined ? new Response("{}", { status: 404 }) : Response.json(doc);
  }
}

export async function closedUrl(): Promise<string> {
  const service = await new FakePolicyService().start();
  const url = service.url;
  service.stop();
  return url;
}

export function policyEnv(service: FakePolicyService | string, extra: Record<string, string> = {}): Record<string, string> {
  const url = typeof service === "string" ? service : service.url;
  const authentik = typeof service === "string" ? sharedAuthentik() : service.authentik;
  return { [EnvVar.HookMiddleware]: MIDDLEWARE_MODULE, TEST_POLICY_URL: url, ...authentik.envAs(TEST_AUTH_NAMES), ...extra };
}

export function asUser(uid: string, claims: Record<string, string> = {}): Record<string, unknown> {
  return {
    __test_uid: uid,
    __test_user: `user-${uid}`,
    __test_groups: ["ops", "dev"],
    __test_locale: "en-GB",
    __test_claims: claims,
  };
}

export async function postHook(base: string, harness: string, body: unknown): Promise<Response> {
  return fetch(`${base}/hook/${harness}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

export async function answerOf(base: string, harness: string, body: unknown): Promise<Record<string, any>> {
  return (await (await postHook(base, harness, body)).json()) as Record<string, any>;
}

export interface CapturedServer {
  base: string;
  stop(): Promise<{ stdout: string; stderr: string }>;
}

export async function startCapturingServer(env: Record<string, string>): Promise<CapturedServer> {
  const dir = mkdtempSync(join(tmpdir(), "policy-capture-"));
  const inherited: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(inherited)) if (k === EnvVar.Port || hookEnvNames.has(k)) delete inherited[k];
  const proc = Bun.spawn(["bun", "src/server.ts"], {
    cwd: SERVER_ROOT,
    env: { ...inherited, [EnvVar.Port]: "0", [EnvVar.HookLogFile]: join(dir, "events.jsonl"), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderrText = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  let base = "";
  while (!base) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited before listening; output: ${seen}`);
    seen += decoder.decode(value);
    const m = /listening on (\S*):(\d+)/.exec(seen);
    if (m) base = `http://127.0.0.1:${m[2]}`;
  }
  return {
    base,
    async stop() {
      proc.kill();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += decoder.decode(value);
      }
      await proc.exited;
      const stdout = seen;
      const stderr = await stderrText;
      rmSync(dir, { recursive: true, force: true });
      return { stdout, stderr };
    },
  };
}
