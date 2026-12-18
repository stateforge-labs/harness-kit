import type { Claims } from "../core/pipeline.ts";
import { CLAIM_HEADER_PREFIX, CLAIM_NAME, CLAIM_VALUE, Failure } from "./constants.ts";

export function checkClaimNames(names: readonly string[]): readonly string[] {
  for (const name of names) if (!CLAIM_NAME.test(name)) throw new TypeError(Failure.BadClaimName);
  return names;
}

export function readClaims(req: Request, names: readonly string[]): Claims {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = (req.headers.get(`${CLAIM_HEADER_PREFIX}${name}`) ?? "").trim();
      return CLAIM_VALUE.test(value) ? [[name, value] as const] : [];
    }),
  );
}
