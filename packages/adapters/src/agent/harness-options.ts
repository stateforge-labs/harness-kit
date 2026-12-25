import type { z } from "zod";
import type { RunFailure } from "../core/failure.ts";
import { fail, ok, type Result } from "../core/result.ts";
import { captureThrow } from "../driver/execute.ts";
import { AgentField, AgentMessage } from "./constants.ts";

const UNRECOGNIZED_KEYS = "unrecognized_keys";

function invalidAt(path: readonly PropertyKey[], message: string): RunFailure {
  const field = [AgentField.HarnessOptions, ...path.map(String)].join(".");
  return { kind: "invalid-config", message, field };
}

function firstBadPath(issue: z.core.$ZodIssue): readonly PropertyKey[] {
  return issue.code === UNRECOGNIZED_KEYS ? [...issue.path, ...issue.keys.slice(0, 1)] : issue.path;
}

function isEmptyRecord(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Reflect.ownKeys(value).length === 0;
}

function withoutSchema(value: unknown): Result<unknown, RunFailure> {
  if (value === undefined || isEmptyRecord(value)) {
    return ok({});
  }
  return fail(invalidAt([], AgentMessage.NoHarnessOptions));
}

/** The special options of one harness, checked against its schema; a driver without a schema takes only nothing. */
export function readHarnessOptions<T>(schema: z.ZodType<T> | undefined, value: unknown): Result<T, RunFailure> {
  if (schema === undefined) {
    return withoutSchema(value) as Result<T, RunFailure>;
  }
  const parsed = captureThrow(() => schema.safeParse(value === undefined ? {} : value));
  if (!parsed.ok) {
    return fail(invalidAt([], AgentMessage.BadHarnessOptions));
  }
  if (parsed.value.success) {
    return ok(parsed.value.data);
  }
  const issue = parsed.value.error.issues[0];
  return fail(invalidAt(issue === undefined ? [] : firstBadPath(issue), AgentMessage.BadHarnessOptions));
}
