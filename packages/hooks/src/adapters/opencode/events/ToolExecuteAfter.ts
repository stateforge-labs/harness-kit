import { z } from "zod";
import { common } from "../common.ts";
import { ToolStatus } from "../enums.ts";

const result = z.looseObject({ output: z.unknown().optional(), content: z.array(z.unknown()), metadata: z.unknown().optional() });

const failure = z.looseObject({ message: z.string() });

export const schema = z
  .looseObject({
    ...common,
    agent: z.string(),
    id: z.string(),
    messageID: z.string(),
    tool: z.string(),
    input: z.unknown(),
    status: ToolStatus,
    result: result.optional(),
    error: failure.optional(),
  })
  .superRefine((event, context) => {
    const carried = event.status === ToolStatus.enum.completed ? "result" : "error";
    if (event[carried] === undefined) context.addIssue({ code: "custom", path: [carried] });
  });
