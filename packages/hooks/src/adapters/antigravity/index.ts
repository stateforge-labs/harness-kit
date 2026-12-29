import { jsonSchemasOf, type Validation } from "../shared.ts";
import { schemas } from "./schemas.ts";

export type { Validation };

export const hasSchema = (event: string): boolean => schemas.has(event);

const at = (root: unknown, path: PropertyKey[]): unknown =>
  path.reduce<unknown>((v, k) => (v !== null && typeof v === "object" ? (v as Record<PropertyKey, unknown>)[k] : undefined), root);

export function validate(payload: Record<string, unknown>): Validation | null {
  const name = payload.hookEventName;
  const schema = typeof name === "string" ? schemas.get(name) : undefined;
  if (!schema) return null;
  const result = schema.safeParse(payload);
  const out: Validation = { missing: [], wrong_type: [] };
  if (result.success) return out;
  for (const issue of result.error.issues) {
    const path = issue.path.join(".") || "(payload)";
    if (at(payload, issue.path) === undefined) out.missing.push(path);
    else out.wrong_type.push(`${path}: ${issue.code === "invalid_type" ? `expected ${issue.expected}` : issue.code}`);
  }
  return out;
}

export const jsonSchemas = (): Record<string, unknown> => jsonSchemasOf(schemas);
