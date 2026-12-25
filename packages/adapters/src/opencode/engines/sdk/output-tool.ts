import type { RunFailure } from "../../../core/failure.ts";
import type { JsonObject, JsonValue } from "../../../core/json.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { OPENCODE_TOOL_NAMING } from "../../tool-naming.ts";
import { unavailable } from "./failures.ts";
import { Finishing, McpMessage, RunField, RunMessage } from "./parent-constants.ts";
import type { ChildTool } from "./protocol.ts";

type Checked = { readonly valid: boolean; readonly errorMessage?: string };
type Check = (input: unknown) => Checked;
type ValidatorClass = new () => { getValidator(schema: JsonObject): Check };

/** The tool whose call gives the output of a run with a schema. Its input is checked here, never by the library. */
export interface FinishingTool {
  readonly tool: ChildTool;
  answer(input: JsonValue): { readonly ok: boolean; readonly text: string };
  done(): boolean;
  reopen(): void;
  output(): JsonValue | undefined;
}

function finishingOf(schema: JsonObject, check: Check): FinishingTool {
  let accepted: JsonValue | undefined;
  let done = false;
  return {
    tool: { name: OPENCODE_TOOL_NAMING.finishingTool, description: Finishing.Description, inputSchema: schema },
    answer(input) {
      if (done) {
        return { ok: false, text: Finishing.AlreadyGiven };
      }
      const checked = check(input);
      if (!checked.valid) {
        return { ok: false, text: `${Finishing.Refused}: ${checked.errorMessage ?? ""}` };
      }
      accepted = input;
      done = true;
      return { ok: true, text: Finishing.Accepted };
    },
    done: () => done,
    reopen: () => {
      done = false;
    },
    output: () => accepted,
  };
}

export function finishingTool(schema: JsonObject): Promise<Result<FinishingTool, RunFailure>> {
  const invalid = (): Result<FinishingTool, RunFailure> => fail({ kind: "invalid-config", message: RunMessage.BadSchema, field: RunField.OutputSchema });
  return import("@modelcontextprotocol/sdk/validation/ajv").then(
    (loaded) =>
      Promise.resolve()
        .then(() => new (loaded.AjvJsonSchemaValidator as unknown as ValidatorClass)().getValidator(schema))
        .then((check) => ok(finishingOf(schema, check)), invalid),
    () => fail(unavailable(McpMessage.NoValidator)),
  );
}
