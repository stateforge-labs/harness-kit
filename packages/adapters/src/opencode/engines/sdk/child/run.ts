import type { JsonObject, JsonValue } from "../../../../core/json.ts";
import { parseJson } from "../../../../core/rows.ts";
import { ChildMessage as Text, CLOSE_LIMIT_MS, FailedReason, LINE_LIMIT, Message } from "../constants.ts";
import { lineReader } from "../lines.ts";
import { joiner, type Piece } from "../pieces.ts";
import type { ChildMessage, InitMessage, ParentMessage } from "../protocol.ts";
import { asks } from "./asks.ts";
import { readParentLine } from "./check.ts";
import type { Guards, RunTool } from "./guards.ts";
import { startHost, type Host, type HostLink } from "./host.ts";
import type { SessionMessage } from "./keeping.ts";
import { turnGate } from "./turn-gate.ts";

/** The three ends of the child process, so that nothing here touches the process itself. */
export interface ChildIo {
  readonly input: { setEncoding(encoding: "utf8"): unknown; on(event: "data", listener: (chunk: string) => void): unknown; on(event: "end" | "error", listener: () => void): unknown };
  write(line: string): void;
  release(code: number): void;
  exit(code: number): void;
}

const EXIT_CLEAN = 0;
const EXIT_BROKEN = 1;

function sessionMessage(text: string): SessionMessage | null {
  const value = parseJson(text);
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as SessionMessage) : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Answers the parent's lines with the library behind the given locks, until the input ends. */
export function runChild(io: ChildIo, guards: Guards): void {
  const pending = asks();
  let initialised = false;
  let busy = false;
  let over = false;
  let leaving = false;
  let host: Host | null = null;

  const send = (message: ChildMessage): void => io.write(`${JSON.stringify(message)}\n`);

  const failed = (reason: FailedReason, message: string, error: unknown): void => {
    if (!over) {
      over = true;
      send({ type: Message.Failed, reason, message, error: (error ?? null) as JsonObject | null });
    }
  };

  const leave = (code: number): void => {
    if (leaving) {
      return;
    }
    leaving = true;
    const closed = Promise.resolve()
      .then(() => host?.close())
      .then(undefined, () => undefined);
    const limit = setTimeout(() => io.exit(code), CLOSE_LIMIT_MS);
    closed.then(() => {
      clearTimeout(limit);
      io.release(code);
    });
  };

  const broken = (message: string): void => {
    failed(FailedReason.Protocol, message, null);
    leave(EXIT_BROKEN);
  };

  const restored: SessionMessage[] = [];
  const whole = joiner();

  const restore = (part: Piece): void => {
    const text = whole(part);
    if (text === null) {
      return;
    }
    const message = sessionMessage(text);
    if (message === null) {
      broken(Text.BadRestore);
    } else {
      restored.push(message);
    }
  };

  const gate = turnGate((ask, retry) => send({ type: Message.Request, ask, retry }));

  const runTool: RunTool = (tool, input, context) => {
    gate.ran();
    const tell = (ask: number): void => send({ type: Message.ToolCall, ask, name: tool.name, callId: context.id, input: (input ?? null) as JsonValue });
    const give = (ask: number): void => send({ type: Message.CancelCall, ask });
    return pending.wait(context.signal, tell, give);
  };

  const link: HostLink = {
    runTool,
    mayGo: () => gate.mayGo(),
    retrying: () => gate.retrying(),
    event: (event, data) => {
      if (!over) {
        send({ type: Message.Event, event, data: data as JsonObject });
      }
    },
    kept: (message) => {
      if (!over) {
        send(message);
      }
    },
    ended: () => {
      if (!over && busy) {
        busy = false;
        send({ type: Message.Ended });
      }
    },
    failed,
  };

  const start = (init: InitMessage): void => {
    startHost(init, restored, guards, link).then(
      (started) => {
        host = started;
        if (!over) {
          send({ type: Message.Ready, tools: started.tools, session: started.session });
        }
      },
      (error: unknown) => failed(FailedReason.Start, `${Text.Failed}: ${messageOf(error)}`, null),
    );
  };

  const handle = (message: ParentMessage): void => {
    if (message.type === Message.Restore && !initialised) {
      restore(message);
    } else if (message.type === Message.Init && !initialised) {
      initialised = true;
      start(message);
    } else if (message.type === Message.Prompt && host !== null && !busy && !over) {
      busy = true;
      host.prompt(message.text).then(undefined, (error: unknown) => failed(FailedReason.Execution, messageOf(error), null));
    } else if (message.type === Message.Go) {
      gate.answer(message.ask, message.send);
    } else if (message.type === Message.Answer) {
      pending.answer(message);
    } else if (message.type === Message.Interrupt) {
      host?.interrupt().then(undefined, () => undefined);
    } else if (message.type === Message.Close) {
      leave(EXIT_CLEAN);
    } else {
      broken(Text.OutOfOrder);
    }
  };

  const read = (line: string): void => {
    const message = readParentLine(line);
    if (message === null) {
      broken(Text.BadLine);
    } else {
      handle(message);
    }
  };

  const feed = lineReader(LINE_LIMIT, read, () => broken(Text.BadLine));
  io.input.setEncoding("utf8");
  io.input.on("data", feed);
  io.input.on("end", () => leave(EXIT_CLEAN));
  io.input.on("error", () => leave(EXIT_CLEAN));
}
