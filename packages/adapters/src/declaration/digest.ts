import { createHash } from "node:crypto";

const DIGEST_ALGORITHM = "sha256";
const DIGEST_ENCODING = "hex";

function sortedByKey(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortedByKey);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const record = value as Readonly<Record<string, unknown>>;
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, sortedByKey(record[key])]));
}

/** The sha256, in hex, of the JSON of `value` with the members of every object in code unit order and no white space. */
export function canonicalDigest(value: unknown): string {
  return createHash(DIGEST_ALGORITHM).update(JSON.stringify(sortedByKey(value))).digest(DIGEST_ENCODING);
}
