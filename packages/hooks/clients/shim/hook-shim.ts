import { encodeHookOutput, type HookOutputRules } from "../../src/adapters/hook-output.ts";
import { output as claudeOutput } from "../../src/adapters/claude/output.ts";
import { output as codexOutput } from "../../src/adapters/codex/output.ts";
import { Harness } from "../../src/core/event.ts";
import { clientVersion, shimEnv, type ShimEnv } from "../../src/env.ts";
import { envClaimHeaders, forgetHelperHeaders, helperHeaders } from "./headers.ts";
import { BEARER_PREFIX, CLIENT_PRODUCT, HEADER_AUTHORIZATION, HEADER_CLIENT, HEADER_CONTENT_TYPE, HELPER_FAILED, JSON_CONTENT_TYPE, TIMEOUT_ERROR_NAME } from "./headers-constants.ts";

const HARNESS_FLAG = "--harness";
const HARNESS_PATTERN = /^[a-z0-9-]+$/;
const OK = 200;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const EMPTY = "{}";
const USAGE = `usage: hook-shim.ts ${HARNESS_FLAG} <${Object.values(Harness).join("|")}>`;
const OUTPUT_RULES: Readonly<Record<string, HookOutputRules>> = { [Harness.Claude]: claudeOutput, [Harness.Codex]: codexOutput };

class ShimFailure extends Error {}

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function requestHeaders(env: ShimEnv, deadline: number): Promise<Headers> {
  const headers = new Headers({ [HEADER_CONTENT_TYPE]: JSON_CONTENT_TYPE });
  if (env.token) headers.set(HEADER_AUTHORIZATION, `${BEARER_PREFIX}${env.token}`);
  if (env.headersHelper) {
    const extra = await helperHeaders(env, deadline);
    if (!extra) throw new ShimFailure(HELPER_FAILED);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(envClaimHeaders(env))) headers.set(name, value);
  headers.set(HEADER_CLIENT, `${CLIENT_PRODUCT}/${clientVersion()}`);
  return headers;
}

async function ask(harness: string, env: ShimEnv, body: string, deadline: number): Promise<string> {
  const headers = await requestHeaders(env, deadline);
  let res: Response;
  try {
    res = await fetch(`${env.url}/hook/${harness}`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    });
  } catch (err) {
    throw new ShimFailure(err instanceof Error && err.name === TIMEOUT_ERROR_NAME ? "timeout" : "server unreachable");
  }
  if (res.status === UNAUTHORIZED || res.status === FORBIDDEN) await forgetHelperHeaders(env);
  if (res.status !== OK) throw new ShimFailure(`server answered ${res.status}`);
  const text = (await res.text()).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ShimFailure("server answer is not JSON");
  }
  if (!isObject(parsed)) throw new ShimFailure("server answer is not a JSON object");
  return text;
}

function fallback(harness: string, body: string, env: ShimEnv | undefined): string {
  const rules = OUTPUT_RULES[harness];
  if (!env?.failClosed || !rules) return EMPTY;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return EMPTY;
  }
  const name = isObject(payload) && typeof payload.hook_event_name === "string" ? payload.hook_event_name : undefined;
  return JSON.stringify(encodeHookOutput({ deny: { reason: env.denyReason } }, name, rules));
}

const harness = flag(HARNESS_FLAG);
if (!harness || !HARNESS_PATTERN.test(harness)) {
  console.error(USAGE);
  process.exit(1);
}

let body = "";
let out: string;
let env: ShimEnv | undefined;
try {
  env = shimEnv();
  const deadline = Date.now() + env.timeoutMs;
  body = await readStdin();
  out = await ask(harness, env, body, deadline);
} catch (err) {
  out = fallback(harness, body, env);
  if (env?.debug) console.error(`hook-shim: failing ${env.failClosed ? "closed" : "open"} (${err instanceof ShimFailure ? err.message : "unexpected error"})`);
}
await new Promise<void>((done) => process.stdout.write(`${out}\n`, () => done()));
process.exit(0);
