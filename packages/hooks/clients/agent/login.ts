import { emitter } from "./emitter.ts";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exchangeCode, OidcError, pollDevice, startDevice, type Discovery, type TokenSet } from "./oidc.ts";
import { isSecureUrl, pollScale, type AuthSettings } from "./settings.ts";

const CALLBACK_PATH = "/callback";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const LOOPBACK = "127.0.0.1";

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

const scaledWait = (seconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, seconds * 1000 * pollScale()));

/** Best effort: asks the desktop to open the URL. Never throws, never waits. */
export function openBrowser(url: string): void {
  if (!isSecureUrl(url)) return;
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    const child = spawn(command, [url], { detached: true, stdio: "ignore" });
    emitter(child).on("error", () => undefined);
    child.unref();
  } catch {
    // No opener: the URL is printed anyway.
  }
}

export async function deviceLogin(d: Discovery, settings: AuthSettings, io: Io, noBrowser: boolean): Promise<TokenSet> {
  const grant = await startDevice(d, settings.clientId, settings.scope);
  const target = grant.verificationUriComplete ?? grant.verificationUri;
  io.out(`Open ${target}`);
  io.out(`and confirm the code ${grant.userCode}`);
  if (!noBrowser) openBrowser(target);
  return pollDevice(d, settings.clientId, grant, scaledWait);
}

const base64url = (bytes: Buffer): string => bytes.toString("base64url");

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => resolve((server.address() as AddressInfo).port));
  });
}

const PAGE = (text: string): string => `<!doctype html><meta charset="utf-8"><title>harness-hooks</title><p>${text}</p>`;

/** Authorization code with PKCE S256 and a one-shot listener on 127.0.0.1. */
export async function browserLogin(d: Discovery, settings: AuthSettings, io: Io, noBrowser: boolean): Promise<TokenSet> {
  if (d.authorizationEndpoint === undefined) throw new OidcError("the identity provider offers no authorization endpoint");
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(16));

  let deliver: (value: { code: string } | { error: string }) => void = () => undefined;
  const result = new Promise<{ code: string } | { error: string }>((resolve) => (deliver = resolve));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${LOOPBACK}`);
    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }
    if (url.searchParams.get("state") !== state) {
      res.writeHead(400, { "content-type": "text/html" }).end(PAGE("This sign-in link does not match the running login."));
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    if (error !== null || code === null) {
      res.writeHead(400, { "content-type": "text/html" }).end(PAGE("The sign-in failed. Return to the terminal."));
      deliver({ error: error !== null && /^[A-Za-z0-9_.-]{1,64}$/.test(error) ? error : "no_code" });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(PAGE("Signed in. You can close this tab."));
    deliver({ code });
  });
  const port = await listen(server);
  const redirectUri = `http://${LOOPBACK}:${port}${CALLBACK_PATH}`;
  const timer = setTimeout(() => deliver({ error: "timeout" }), LOGIN_TIMEOUT_MS);
  try {
    const url = new URL(d.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", settings.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", settings.scope);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    io.out(`Open ${url.toString()}`);
    if (!noBrowser) openBrowser(url.toString());
    const got = await result;
    if ("error" in got) throw new OidcError(`the sign-in did not finish (${got.error})`);
    return await exchangeCode(d, settings.clientId, got.code, redirectUri, verifier);
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}
