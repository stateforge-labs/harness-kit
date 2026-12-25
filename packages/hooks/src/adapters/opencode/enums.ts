import { z } from "zod";

export const PermissionEffect = z.enum(["allow"]);

export const PermissionSourceType = z.enum(["tool"]);

export const PromptDelivery = z.enum(["steer"]);

export const ToolStatus = z.enum(["completed", "error"]);

/** What a layer reads as the error of a failed call that names none. */
export const UNNAMED_TOOL_ERROR = "the tool call did not complete";

export const InterruptReason = z.enum(["user"]);
