import { z } from "zod";
import type { JsonObject } from "./json.ts";

const NO_OPTIONS = z.strictObject({});

/** The JSON Schema of the special options a driver accepts, made from the schema that checks them. */
export function harnessOptionsSchema(schema: z.ZodType | undefined): JsonObject {
  return z.toJSONSchema(schema ?? NO_OPTIONS, { io: "input" }) as JsonObject;
}
