import { z } from "zod";
import { common, toolCallSchema } from "../common.ts";

export const schema = z.object({
  ...common,
  stepIdx: z.number().int(),
  toolCall: toolCallSchema,
});
