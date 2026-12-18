import { encodeHookOutput, type HookOutputRules } from "../../src/adapters/hook-output.ts";
import { output as claudeOutput } from "../../src/adapters/claude/output.ts";
import { output as codexOutput } from "../../src/adapters/codex/output.ts";
import { Harness } from "../../src/core/event.ts";
import { clientVersion, shimEnv, type ShimEnv } from "../../src/env.ts";
import { agentForget, agentSettings, agentToken, noticeOnce, type AgentSettings } from "./agent-client.ts";
import { noLoginNotice } from "./agent-constants.ts";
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
/** There is no token to send; `notice` is the one line to show once per session. */
class NoLogin extends ShimFailure {
  readonly notice: string;
  constructor(message: string, notice: string) {
    super(message);
    this.notice = notice;
  }
}

interface Request {
  headers: Headers;
  viaAgent: boolean;
}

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

async function requestHeaders(env: ShimEnv, agent: AgentSettings, deadline: number): Promise<Request> {
  const headers = new Headers({ [HEADER_CONTENT_TYPE]: JSON_CONTENT_TYPE });
  let viaAgent = false;
  if (env.token) headers.set(HEADER_AUTHORIZATION, `${BEARER_PREFIX}${env.token}`);
  if (env.headersHelper) {
    const extra = await helperHeaders(env, deadline);
    if (!extra) throw new ShimFailure(HELPER_FAILED);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  } else if (agent.enabled) {
    const got = await agentToken(agent, deadline);
    if (got.ok) {
      headers.set(HEADER_AUTHORIZATION, got.authorization);
      viaAgent = true;
    } else if (!env.token) {
      throw new NoLogin(`no token (${got.reason})`, noLoginNotice(got));
    }
  }
  for (const [name, value] of Object.entries(envClaimHeaders(env))) headers.set(name, value);
  headers.set(HEADER_CLIENT, `${CLIENT_PRODUCT}/${clientVersion()}`);
  return { headers, viaAgent };
}

async function ask(harness: string, env: ShimEnv, agent: AgentSettings, body: string, deadline: number): Promise<string> {
  const { headers, viaAgent } = await requestHeaders(env, agent, deadline);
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
  if (res.status === UNAUTHORIZED || res.status === FORBIDDEN) {
    if (viaAgent) await agentForget(agent);
    else await forgetHelperHeaders(env);
  }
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

/** Adds the notice to the fallback answer, once per harness session. Claude shows `systemMessage`; Codex gets a stderr line on SessionStart. */
function announce(harness: string, body: string, out: string, agent: AgentSettings, notice: string): string {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    payload = undefined;
  }
  const session = isObject(payload) && typeof payload.session_id === "string" ? payload.session_id : undefined;
  const event = isObject(payload) ? payload.hook_event_name : undefined;
  if (harness === Harness.Codex) {
    // Codex shows a stderr line only at SessionStart: the stamp is taken there, so a first hook of another event does not spend it.
    if (event === "SessionStart" && noticeOnce(agent, harness, session)) process.stderr.write(`${notice}\n`);
    return out;
  }
  if (harness !== Harness.Claude) return out;
  if (!noticeOnce(agent, harness, session)) return out;
  try {
    const answer: unknown = JSON.parse(out);
    return isObject(answer) ? JSON.stringify({ ...answer, systemMessage: notice }) : out;
  } catch {
    return out;
  }
}

const harness = flag(HARNESS_FLAG);
if (!harness || !HARNESS_PATTERN.test(harness)) {
  console.error(USAGE);
  process.exit(1);
}

let body = "";
let out: string;
let env: ShimEnv | undefined;
let agent: AgentSettings | undefined;
try {
  env = shimEnv();
  agent = agentSettings();
  const deadline = Date.now() + env.timeoutMs;
  body = await readStdin();
  out = await ask(harness, env, agent, body, deadline);
} catch (err) {
  out = fallback(harness, body, env);
  if (err instanceof NoLogin && agent) out = announce(harness, body, out, agent, err.notice);
  if (env?.debug) console.error(`hook-shim: failing ${env.failClosed ? "closed" : "open"} (${err instanceof ShimFailure ? err.message : "unexpected error"})`);
}
await new Promise<void>((done) => process.stdout.write(`${out}\n`, () => done()));
process.exit(0);
