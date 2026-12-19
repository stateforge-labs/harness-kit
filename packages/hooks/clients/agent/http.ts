// The only HTTP the agent speaks (contract C8): strict HTTP/1.1 requests for the relay. No chunked bodies, no folded headers, no
// duplicate security-relevant headers; anything unclear is a 400 and the connection closes.

export const HttpStatus = {
  Ok: 200,
  BadRequest: 400,
  Forbidden: 403,
  NotFound: 404,
  MethodNotAllowed: 405,
  LengthRequired: 411,
  TooLarge: 413,
  HeadTooLarge: 431,
  NotImplemented: 501,
  VersionNotSupported: 505,
} as const;

const REASONS: Readonly<Record<number, string>> = {
  [HttpStatus.Ok]: "OK",
  [HttpStatus.BadRequest]: "Bad Request",
  [HttpStatus.Forbidden]: "Forbidden",
  [HttpStatus.NotFound]: "Not Found",
  [HttpStatus.MethodNotAllowed]: "Method Not Allowed",
  [HttpStatus.LengthRequired]: "Length Required",
  [HttpStatus.TooLarge]: "Content Too Large",
  [HttpStatus.HeadTooLarge]: "Request Header Fields Too Large",
  [HttpStatus.NotImplemented]: "Not Implemented",
  [HttpStatus.VersionNotSupported]: "HTTP Version Not Supported",
};

export const HEAD_END = "\r\n\r\n";
const REQUEST_LINE = /^([A-Z]{1,16}) (\S{1,2048}) HTTP\/(\d\.\d)$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_VALUE_CHARS = /[\0\r\n]/;
const SUPPORTED_VERSION = "1.1";
/** A second copy of one of these is a request smuggling or guard-bypass attempt, not a list. */
const SINGLE_HEADERS: ReadonlySet<string> = new Set(["host", "content-length", "transfer-encoding", "origin", "x-harness-hooks-key"]);

export interface Head {
  method: string;
  target: string;
  headers: Readonly<Record<string, string>>;
  /** The client asked to close after the answer (`connection: close`). */
  close: boolean;
}

/** The parsed head of a request, or the status to refuse it with (400 for anything malformed, 505 for another HTTP version). */
export function parseHead(text: string): Head | { status: number } {
  const lines = text.split("\r\n");
  const line = REQUEST_LINE.exec(lines[0] ?? "");
  if (line === null) return { status: HttpStatus.BadRequest };
  if (line[3] !== SUPPORTED_VERSION) return { status: HttpStatus.VersionNotSupported };
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const raw of lines.slice(1)) {
    const colon = raw.indexOf(":");
    const name = colon < 0 ? "" : raw.slice(0, colon).toLowerCase();
    if (!HEADER_NAME.test(name) || FORBIDDEN_VALUE_CHARS.test(raw)) return { status: HttpStatus.BadRequest };
    const value = raw.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
    if (Object.hasOwn(headers, name)) {
      if (SINGLE_HEADERS.has(name)) return { status: HttpStatus.BadRequest };
      headers[name] += `, ${value}`;
    } else headers[name] = value;
  }
  const tokens = (headers.connection ?? "").toLowerCase().split(",").map((t) => t.trim());
  return { method: line[1]!, target: line[2]!, headers, close: tokens.includes("close") };
}

/** One answer with a body (`content-length` always, so the connection can be kept). An error closes the connection and has no body. */
export function response(status: number, body = "", type?: string): string {
  const head = [`HTTP/1.1 ${status} ${REASONS[status] ?? "Error"}`, ...(type === undefined ? [] : [`content-type: ${type}`]), `content-length: ${Buffer.byteLength(body)}`, ...(status === HttpStatus.Ok ? [] : ["connection: close"])];
  return `${head.join("\r\n")}${HEAD_END}${body}`;
}
