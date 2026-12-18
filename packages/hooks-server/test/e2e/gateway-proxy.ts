import { EnvDefault } from "@stateforge-labs/harness-hooks";

export interface GatewayIdentity {
  uid: string;
  user?: string;
  groups?: string;
  locale?: string;
}

export interface GatewayProxyOptions {
  /** The server's base URL, for example `http://127.0.0.1:1234`. */
  target: string;
  /** What the gateway writes after a good login. `null` plays a request that reached the server with no identity. */
  identity?: GatewayIdentity | null;
  /** The public prefix the gateway removes; default `/hooks`. */
  prefix?: string;
  /** The gateway removes `Authorization` before it forwards; set this to let it through, to test that the server ignores it. */
  keepAuthorization?: boolean;
}

export interface GatewayProxy {
  /** The proxy's own origin; use `${base}/hooks/...` as `HOOK_URL` does behind the gateway. */
  readonly base: string;
  /** `identity` can be changed between requests. */
  identity: GatewayIdentity | null;
  stop(): Promise<void>;
}

const IDENTITY_HEADERS = {
  uid: EnvDefault.IdentityUidHeader,
  user: EnvDefault.IdentityUserHeader,
  groups: EnvDefault.IdentityGroupsHeader,
  locale: EnvDefault.IdentityLocaleHeader,
} as const;

const HOP_BY_HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade"]);

/**
 * Plays the gateway's part in front of a real server: it removes the public prefix, replaces any client copy of the
 * identity headers with its own (or with none), and drops `Authorization`. It checks no token; the test chooses the identity.
 */
export function startGatewayProxy(options: GatewayProxyOptions): GatewayProxy {
  const prefix = options.prefix ?? "/hooks";
  const state: { identity: GatewayIdentity | null } = { identity: options.identity === undefined ? { uid: "00000000-0000-4000-8000-000000000001", user: "gateway-user", groups: "eng", locale: "en" } : options.identity };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return new Response("no route", { status: 404 });
      const headers = new Headers();
      for (const [name, value] of req.headers) {
        if (HOP_BY_HOP.has(name) || Object.values(IDENTITY_HEADERS).includes(name as never)) continue;
        if (name === "authorization" && options.keepAuthorization !== true) continue;
        headers.set(name, value);
      }
      const { identity } = state;
      if (identity !== null) {
        headers.set(IDENTITY_HEADERS.uid, identity.uid);
        if (identity.user !== undefined) headers.set(IDENTITY_HEADERS.user, identity.user);
        if (identity.groups !== undefined) headers.set(IDENTITY_HEADERS.groups, identity.groups);
        if (identity.locale !== undefined) headers.set(IDENTITY_HEADERS.locale, identity.locale);
      }
      const bodyless = req.method === "GET" || req.method === "HEAD";
      const upstream = await fetch(`${options.target}${url.pathname.slice(prefix.length) || "/"}${url.search}`, {
        method: req.method,
        headers,
        body: bodyless ? undefined : await req.arrayBuffer(),
        redirect: "manual",
      });
      const answer = new Headers(upstream.headers);
      answer.delete("content-encoding");
      return new Response(req.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers: answer });
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}`,
    get identity() {
      return state.identity;
    },
    set identity(value) {
      state.identity = value;
    },
    stop: () => server.stop(true),
  };
}
