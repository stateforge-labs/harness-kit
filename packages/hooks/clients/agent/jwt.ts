export interface AccessClaims {
  exp?: number;
  user?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads `exp` and `preferred_username` from a JWT payload. It checks no signature: the token came from the token endpoint, and the gateway verifies it. */
export function accessClaims(jwt: string): AccessClaims {
  const parts = jwt.split(".");
  if (parts.length !== 3) return {};
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    if (!isObject(claims)) return {};
    return {
      exp: typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp : undefined,
      user: typeof claims.preferred_username === "string" && claims.preferred_username !== "" ? claims.preferred_username : undefined,
    };
  } catch {
    return {};
  }
}
