import { z } from "zod";
import { common } from "../common.ts";
import { TerminationReason } from "../enums.ts";

export const schema = z.object({
  ...common,
  continuationActive: z.boolean(),
  error: z.string().optional(),
  executionNum: z.number().int(),
  fullyIdle: z.boolean(),
  terminationReason: TerminationReason,
});
