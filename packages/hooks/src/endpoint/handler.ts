import { handle, type HandleOptions, type Handled } from "../handle.ts";
import type { Pipeline } from "../core/pipeline.ts";
import type { HarnessAdapter } from "../port.ts";
import { createAdmission, type AdmissionConfig } from "./admission.ts";
import { checkClaimNames, readClaims } from "./claims.ts";
import { DEFAULT_HARNESS, Failure, Header, HEALTH_PATH, HOOK_ROUTE, INSTALL_ROUTE, Reply, Status } from "./constants.ts";
import { serveInstallFile, type InstallNegotiation, type InstallOptions } from "./install.ts";
import { serverTimingValue, SERVER_TIMING, withRequestTiming, type RequestTiming } from "./timing.ts";
import { isNegotiatePath, serveNegotiated } from "./negotiate.ts";

/**
 * A web-standard request handler: what `Bun.serve`, `serveNode` or a test can all call. The handler itself imports `node:` modules,
 * so it needs a Node-compatible runtime (Node or Bun), not any web runtime.
 */
export type HookHandler = (req: Request) => Promise<Response>;

/** What `onHandled` receives after a hook was decoded, run through the pipeline and encoded. */
export interface HandledHook {
  payload: Record<string, unknown>;
  handled: Handled;
  /** The request's `x-hook-client` header, untrusted and unvalidated; `undefined` when absent. */
  client?: string;
}

export interface HookHandlerOptions {
  adapters: ReadonlyMap<string, HarnessAdapter>;
  pipeline: Pipeline;
  admission: AdmissionConfig;
  /** Largest request body, in bytes, the handler reads; a larger one is answered 413. */
  maxBodyBytes: number;
  /** Called after each handled hook, before the reply is sent; a throw or a rejection is ignored. */
  onHandled?: (hook: HandledHook) => void | Promise<void>;
  /** Receives a decode, pipeline or encode failure from `handle`; silent when omitted. */
  onError?: HandleOptions["onError"];
  claims?: readonly string[];
  budgetMs?: number;
  /** Serves `GET`/`HEAD /install/<path>` from a checked bundle, with the hook admission; without it `/install` answers 404. */
  install?: InstallOptions;
}

const CLIENT_HEADER = "x-hook-client";
const text = (body: string, status: number) => new Response(body, { status });

const SAFE_METHODS = new Set(["GET", "HEAD"]);

function pathOf(req: Request): string | null {
  try {
    return new URL(req.url).pathname;
  } catch {
    return null;
  }
}

const declaredLength = (req: Request): number => {
  const raw = req.headers.get(Header.ContentLength);
  return raw !== null && /^\d+$/.test(raw) ? Number(raw) : 0;
};

async function readCapped(req: Request, maxBytes: number): Promise<string | null> {
  if (declaredLength(req) > maxBytes) return null;
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function readPayload(req: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
  const raw = await readCapped(req, maxBytes);
  if (raw === null) return text(Reply.PayloadTooLarge, Status.PayloadTooLarge);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return text(Reply.InvalidJson, Status.BadRequest);
  }
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : text(Reply.ExpectedObject, Status.BadRequest);
}

async function notify(onHandled: HookHandlerOptions["onHandled"], hook: HandledHook): Promise<void> {
  if (!onHandled) return;
  try {
    await onHandled(hook);
  } catch {
  }
}

/**
 * Builds the hook endpoint: `POST /hook[/<harness>]` decodes the payload with the named adapter (Claude when
 * omitted), runs the pipeline and answers the encoded reply; `GET /healthz` answers `ok`. Reads no environment and
 * writes no log; everything is an argument.
 */
export function createHookHandler(options: HookHandlerOptions): HookHandler {
  const { adapters, pipeline, maxBodyBytes, onHandled, onError, budgetMs } = options;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new TypeError(Failure.MaxBodyBytes);
  if (budgetMs !== undefined && (!Number.isSafeInteger(budgetMs) || budgetMs < 0)) throw new TypeError(Failure.BadBudget);
  const claimNames = checkClaimNames(options.claims ?? []);
  const admit = createAdmission(options.admission);
  const { install } = options;

  const serveInstall = (req: Request, rest: string): Response => {
    if (install === undefined) return text(Reply.NotFound, Status.NotFound);
    const { bundle, onServed } = install;
    let file: string | null = bundle.files.has(rest) || isNegotiatePath(rest) ? rest : null;
    let response: Response;
    let negotiation: InstallNegotiation | undefined;
    if (!SAFE_METHODS.has(req.method)) response = text(Reply.MethodNotAllowed, Status.MethodNotAllowed);
    else {
      const admission = admit(req);
      if (admission.refused) response = admission.refused;
      else if (isNegotiatePath(rest)) ({ response, negotiation } = serveNegotiated(bundle, rest, req));
      else ({ response, file } = serveInstallFile(bundle, rest, req));
    }
    try {
      onServed?.({ method: req.method, file, status: response.status, version: bundle.version, ...(negotiation === undefined ? {} : { negotiation }) });
    } catch {
    }
    return response;
  };

  const serveHook = async (req: Request, harness: string | undefined, timing: RequestTiming): Promise<Response> => {
    if (req.method !== "POST") return text(Reply.MethodNotAllowed, Status.MethodNotAllowed);

    const admission = admit(req);
    if (admission.refused) return admission.refused;

    const adapter = adapters.get(harness ?? DEFAULT_HARNESS);
    if (!adapter) return text(Reply.NotFound, Status.NotFound);

    const payload = await readPayload(req, maxBodyBytes);
    if (payload instanceof Response) return payload;

    const handled = await withRequestTiming(timing, () =>
      handle(adapter, payload, pipeline, {
        onError,
        identity: admission.identity,
        claims: readClaims(req, claimNames),
        budgetMs,
      }),
    );
    void notify(onHandled, { payload, handled, client: req.headers.get(CLIENT_HEADER) ?? undefined });
    return Response.json(handled.body);
  };

  return async (req) => {
    const started = performance.now();
    const pathname = pathOf(req);
    if (pathname === null) return text(Reply.BadRequest, Status.BadRequest);
    if (pathname === HEALTH_PATH) return new Response(Reply.Ok);
    const installRoute = INSTALL_ROUTE.exec(pathname);
    if (installRoute) return serveInstall(req, installRoute[1] ?? "");
    const route = HOOK_ROUTE.exec(pathname);
    if (!route) return text(Reply.NotFound, Status.NotFound);
    const timing: RequestTiming = {};
    const response = await serveHook(req, route[1], timing);
    response.headers.set(SERVER_TIMING, serverTimingValue(performance.now() - started, timing));
    return response;
  };
}
