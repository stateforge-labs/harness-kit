import { z } from "zod";
import { common } from "../common.ts";

export const schema = z.object({
  ...common,
  initialNumSteps: z.number().int(),
  invocationNum: z.number().int(),
});
