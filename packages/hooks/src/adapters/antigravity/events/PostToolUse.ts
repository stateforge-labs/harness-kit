import { z } from "zod";
import { common, toolCallSchema } from "../common.ts";

export const schema = z.object({
  ...common,
  error: z.string().optional(),
  result: z.string().optional(),
  stepIdx: z.number().int(),
  toolCall: toolCallSchema,
});
