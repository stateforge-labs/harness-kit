import { EnvVar, installEnv, processEnv, withClientFile, type EnvSource } from "../../src/env.ts";

export const DEFAULT_CLIENT_ID = "mcp-gateway";
export const DEFAULT_SCOPE = "openid profile email offline_access";
export const DEFAULT_IDLE_S = 28_800;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export class SettingsError extends Error {}

export interface AuthSettings {
  /** The OIDC issuer, always with a trailing slash. */
  issuer: string;
  clientId: string;
  scope: string;
}

export interface SettingsOverrides {
  issuer?: string;
  clientId?: string;
}

/** True for https, and for http only on a loopback host (the developer setup and the tests). */
export function isSecureUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  } catch {
    return false;
  }
}

/** `HOOK_AUTH_ISSUER`, `HOOK_AUTH_CLIENT_ID`, `HOOK_AUTH_SCOPE` from the process environment, then `client.env`; flags win over both. */
export function authSettings(overrides: SettingsOverrides = {}, source: EnvSource = withClientFile()): AuthSettings {
  const raw = overrides.issuer || source[EnvVar.AuthIssuer] || "";
  if (raw === "") throw new SettingsError(`${EnvVar.AuthIssuer} is not set (client.env or the environment), and no --issuer was given`);
  if (!isSecureUrl(raw)) throw new SettingsError(`${EnvVar.AuthIssuer} must be an https URL (http only on a loopback host)`);
  return {
    issuer: raw.endsWith("/") ? raw : `${raw}/`,
    clientId: overrides.clientId || source[EnvVar.AuthClientId] || DEFAULT_CLIENT_ID,
    scope: source[EnvVar.AuthScope] || DEFAULT_SCOPE,
  };
}

/** Seconds of silence before the agent exits. */
export function idleSeconds(source: EnvSource = processEnv()): number {
  const n = Number(source[EnvVar.AgentIdleS]);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_IDLE_S;
}

/** Test seam: scales the device flow's waits (interval, slow_down). Default 1. */
export function pollScale(source: EnvSource = processEnv()): number {
  const n = Number(source[EnvVar.AuthPollScale]);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

export const configDir = (source: EnvSource = processEnv()): string => `${installEnv(source).configHome}/harness-hooks`;
