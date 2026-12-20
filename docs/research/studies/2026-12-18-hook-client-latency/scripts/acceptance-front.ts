// G13 acceptance: the real hooks-server serving an install bundle, a fake Authentik, and a one-hop front that plays the gateway
// (removes /hooks, sets the identity headers, drops Authorization) and records the server's Server-Timing per hook request.
// Run from the repository root with BUN_OPTIONS=--conditions=stateforge-source:
//   bun acceptance-front.ts <bundle-dir> <info.json> <timing.tsv>
// info.json gets {hooksUrl, issuer, serverBase, mint}; GET <front>/__mint answers a fresh login file body (loopback only, tokens are never logged).
import { appendFileSync, writeFileSync } from "node:fs";
import { EnvDefault, EnvVar } from "../../../../../packages/hooks/src/index.ts";
import { startFakeAuthentik } from "../../../../../packages/hooks-server/test/e2e/fake-authentik.ts";
import { startServer } from "../../../../../packages/hooks-server/test/e2e/harness.ts";

const [bundle, infoFile, timingFile] = process.argv.slice(2);
if (!bundle || !infoFile || !timingFile) throw new Error("usage: acceptance-front.ts <bundle-dir> <info.json> <timing.tsv>");
const PREFIX = "/hooks";
const IDENTITY = { uid: "00000000-0000-4000-8000-0000000000a1", user: "acceptance", groups: "eng", locale: "en" };
const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "authorization"]);
const IDENTITY_HEADERS = [EnvDefault.IdentityUidHeader, EnvDefault.IdentityUserHeader, EnvDefault.IdentityGroupsHeader, EnvDefault.IdentityLocaleHeader];

const authentik = startFakeAuthentik({ deviceIntervalS: 1 });
const server = await startServer({ [EnvVar.HookAdmission]: "trusted-proxy", [EnvVar.HookInstallDir]: bundle });
writeFileSync(timingFile, "wall_ms\tpath\tstatus\tserver_total_ms\tfront_rtt_ms\trecv_ms\tevent\ttool_use_id\n");

const front = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/__mint") return Response.json(authentik.mint());
    // controls for round 2 (loopback only): the token endpoint's delay for refresh grants, a refused refresh token, the refresh grants seen
    if (url.pathname === "/__delay") {
      authentik.refreshDelayMs = Number(url.searchParams.get("ms") ?? 0);
      return new Response("ok");
    }
    if (url.pathname === "/__kill") {
      authentik.killRefreshTokens();
      return new Response("ok");
    }
    if (url.pathname === "/__refreshes") return Response.json(authentik.grants("refresh_token").map((r) => r.at));
    if (!url.pathname.startsWith(`${PREFIX}/`)) return new Response("no route", { status: 404 });
    const headers = new Headers();
    for (const [name, value] of req.headers) if (!HOP.has(name) && !IDENTITY_HEADERS.includes(name as never)) headers.set(name, value);
    headers.set(IDENTITY_HEADERS[0]!, IDENTITY.uid);
    headers.set(IDENTITY_HEADERS[1]!, IDENTITY.user);
    headers.set(IDENTITY_HEADERS[2]!, IDENTITY.groups);
    headers.set(IDENTITY_HEADERS[3]!, IDENTITY.locale);
    const path = url.pathname.slice(PREFIX.length);
    const bodyless = req.method === "GET" || req.method === "HEAD";
    const recvMs = Date.now();
    const reqBody = bodyless ? undefined : await req.arrayBuffer();
    // round 4: the hook event and the tool call id of the payload go into two more columns (no other field of the payload is kept)
    let evName = "";
    let toolId = "";
    try {
      const doc = JSON.parse(new TextDecoder().decode(reqBody)) as Record<string, unknown>;
      evName = String(doc.hook_event_name ?? "");
      toolId = String(doc.tool_use_id ?? "");
    } catch {}
    const t0 = performance.now();
    const upstream = await fetch(`${server.base}${path}${url.search}`, { method: req.method, headers, body: reqBody, redirect: "manual" });
    const bytes = await upstream.arrayBuffer();
    const rtt = performance.now() - t0;
    if (path.startsWith("/hook/")) {
      const total = /total;dur=([0-9.]+)/.exec(upstream.headers.get("server-timing") ?? "")?.[1] ?? "";
      appendFileSync(timingFile, `${Date.now()}\t${path.split("?")[0]}\t${upstream.status}\t${total}\t${rtt.toFixed(3)}\t${recvMs}\t${evName}\t${toolId}\n`);
    }
    const answer = new Headers(upstream.headers);
    answer.delete("content-encoding");
    answer.delete("content-length");
    return new Response(req.method === "HEAD" ? null : bytes, { status: upstream.status, headers: answer });
  },
});
writeFileSync(infoFile, JSON.stringify({ hooksUrl: `http://127.0.0.1:${front.port}${PREFIX}`, issuer: authentik.issuer, serverBase: server.base, front: `http://127.0.0.1:${front.port}` }));
const stop = async () => {
  await front.stop(true);
  await server.stop();
  await authentik.stop();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
console.log("ready");
