import { Harness } from "../core/event.ts";

export const HOOK_ROUTE = /^\/hook(?:\/([^/]+))?$/;
export const HEALTH_PATH = "/healthz";
export const INSTALL_ROUTE = /^\/install(?:\/(.*))?$/;
export const DEFAULT_HARNESS = Harness.Claude;
export const LOOPBACK_NAME = "localhost";
export const JSON_CONTENT_TYPE = /^application\/json\b/i;
export const BEARER_PREFIX = "Bearer ";
export const PLACEHOLDER_ORIGIN = "http://hook.invalid";
export const UID_PATTERN = /^[A-Za-z0-9._:@\/-]{1,256}$/;
export const USER_MAX_LENGTH = 256;
export const LOCALE_PATTERN = /^[A-Za-z0-9_-]{1,35}$/;
export const GROUP_SEPARATOR = ",";
export const GROUPS_MAX_COUNT = 64;
export const GROUP_MAX_LENGTH = 256;
export const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
export const CLAIM_HEADER_PREFIX = "x-hook-";
export const CLAIM_NAME = /^[a-z0-9_-]{1,32}$/;
export const CLAIM_VALUE = /^[A-Za-z0-9._:@\/-]{1,128}$/;

export const Header = {
  Authorization: "authorization",
  ContentType: "content-type",
  ContentLength: "content-length",
  Host: "host",
  Connection: "connection",
  CacheControl: "cache-control",
  ETag: "etag",
  IfNoneMatch: "if-none-match",
  ContentTypeOptions: "x-content-type-options",
} as const;

export const Status = {
  Ok: 200,
  NotModified: 304,
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  MethodNotAllowed: 405,
  PayloadTooLarge: 413,
  UnsupportedMediaType: 415,
  Internal: 500,
} as const;

export const Reply = {
  Ok: "ok",
  BadRequest: "bad request",
  Unauthorized: "unauthorized",
  ForbiddenHost: "forbidden host",
  NotFound: "not found",
  MethodNotAllowed: "method not allowed",
  PayloadTooLarge: "payload too large",
  ExpectedJsonContentType: "expected content-type application/json",
  InvalidJson: "invalid JSON",
  ExpectedObject: "expected a JSON object",
  Internal: "internal error",
} as const;

export const AdmissionMode = { Token: "token", Loopback: "loopback", TrustedProxy: "trusted-proxy" } as const;

export const Failure = {
  EmptyToken: "createHookHandler: a token admission needs a non-empty token",
  MaxBodyBytes: "createHookHandler: maxBodyBytes must be a positive whole number",
  NoBun: "serveBun: this runtime has no Bun global; use serveNode",
  NoListen: "serve: listen needs a port and host, or a socketPath",
  BadAddress: "serve: the server did not report a TCP address",
  BadClaimName: "createHookHandler: a claim name must be 1 to 32 characters of a-z, 0-9, _ or -",
  BadBudget: "createHookHandler: budgetMs must be a whole number of 0 or more (0 turns the budget off)",
} as const;

export const InstallReply = {
  NotFound: "not found",
  BadManifest: (why: string) => `install manifest: ${why}`,
  Mismatch: (path: string) => `install bundle: ${path} differs from manifest.json`,
  NotRegular: (path: string) => `install bundle: ${path} is not a regular file`,
  TooLarge: (path: string) => `install bundle: ${path} is too large`,
  BadQuery: (name: string) => `bad query: ${name}`,
} as const;
