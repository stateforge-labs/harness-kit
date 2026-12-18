import { createHash, timingSafeEqual } from "node:crypto";
import type { Identity } from "../core/pipeline.ts";
import { AdmissionMode, BEARER_PREFIX, CONTROL_CHAR, Failure, GROUP_MAX_LENGTH, GROUP_SEPARATOR, GROUPS_MAX_COUNT, Header, JSON_CONTENT_TYPE, LOCALE_PATTERN, Reply, Status, UID_PATTERN, USER_MAX_LENGTH } from "./constants.ts";
import { isLoopbackHost } from "./loopback.ts";

export interface TrustedHeaders {
  uid: string;
  user: string;
  groups: string;
  locale: string;
}

export type AdmissionConfig =
  | { mode: typeof AdmissionMode.Token; token: string }
  | { mode: typeof AdmissionMode.Loopback }
  | { mode: typeof AdmissionMode.TrustedProxy; headers: TrustedHeaders };

export type Admission = { refused: Response } | { refused: null; identity?: Identity };

export type Admit = (req: Request) => Admission;

const text = (body: string, status: number) => new Response(body, { status });

const refuse = (body: string, status: number): Admission => ({ refused: text(body, status) });

const digest = (value: string) => createHash("sha256").update(value).digest();

const valueOf = (req: Request, name: string): string | null => {
  const value = (req.headers.get(name) ?? "").trim();
  return value === "" ? null : value;
};

/** The JSON content-type check guards a body, so it applies to `POST` only; a `GET` or `HEAD` has none. */
const hasJsonBody = (req: Request): boolean => req.method !== "POST" || JSON_CONTENT_TYPE.test(req.headers.get(Header.ContentType) ?? "");

const boundedUser = (value: string | null): string | null => (value !== null && value.length <= USER_MAX_LENGTH ? value : null);

const boundedLocale = (value: string | null): string | null => (value !== null && LOCALE_PATTERN.test(value) ? value : null);

const groupsOf = (req: Request, name: string): readonly string[] =>
  (req.headers.get(name) ?? "")
    .split(GROUP_SEPARATOR)
    .map((group) => group.trim())
    .filter((group) => group !== "" && group.length <= GROUP_MAX_LENGTH && !CONTROL_CHAR.test(group))
    .slice(0, GROUPS_MAX_COUNT);

function trustedProxy(headers: TrustedHeaders): Admit {
  return (req) => {
    const uid = valueOf(req, headers.uid);
    if (uid === null || !UID_PATTERN.test(uid)) return refuse(Reply.Unauthorized, Status.Unauthorized);
    if (!hasJsonBody(req)) return refuse(Reply.ExpectedJsonContentType, Status.UnsupportedMediaType);
    return {
      refused: null,
      identity: { uid, user: boundedUser(valueOf(req, headers.user)), groups: groupsOf(req, headers.groups), locale: boundedLocale(valueOf(req, headers.locale)) },
    };
  };
}

export function createAdmission(config: AdmissionConfig): Admit {
  if (config.mode === AdmissionMode.Token) {
    if (config.token === "") throw new TypeError(Failure.EmptyToken);
    const want = digest(`${BEARER_PREFIX}${config.token}`);
    return (req) =>
      timingSafeEqual(digest(req.headers.get(Header.Authorization) ?? ""), want) ? { refused: null } : refuse(Reply.Unauthorized, Status.Unauthorized);
  }
  if (config.mode === AdmissionMode.TrustedProxy) return trustedProxy(config.headers);
  return (req) => {
    const host = req.headers.get(Header.Host);
    if (host !== null && !isLoopbackHost(host)) return refuse(Reply.ForbiddenHost, Status.Forbidden);
    if (!hasJsonBody(req)) return refuse(Reply.ExpectedJsonContentType, Status.UnsupportedMediaType);
    return { refused: null };
  };
}
