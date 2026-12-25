import { arr, obj, str, type Row } from "../../../core/rows.ts";
import { FILE_MIMES, Part } from "./constants.ts";
import { McpBlock, McpMessage, McpOutput } from "./parent-constants.ts";
import type { AnswerPart } from "./protocol.ts";
import type { ToolAnswer } from "./tool-host.ts";

type Read = { readonly part: AnswerPart } | { readonly refused: string };

const textPart = (text: string): AnswerPart => ({ type: Part.Text, text });
const carried = (part: AnswerPart): Read => ({ part });
const refused = (kind: string): Read => ({ refused: kind });

function fileOf(mime: string, data: string | null): Read {
  return data !== null && FILE_MIMES.includes(mime) ? carried({ type: Part.File, mime, data }) : refused(mime);
}

function embedded(resource: Row): Read {
  const text = str(resource["text"]);
  if (text !== null) {
    return carried(textPart(text));
  }
  const mime = str(resource["mimeType"]) ?? McpMessage.UnknownFile;
  const data = str(resource["blob"]);
  if (mime === McpBlock.PlainText && data !== null) {
    return carried(textPart(Buffer.from(data, "base64").toString("utf8")));
  }
  return fileOf(mime, data);
}

function linked(block: Row): Read {
  const said = [McpMessage.Link, str(block["name"]), str(block["uri"]), str(block["description"])];
  return carried(textPart(said.filter((line) => line !== null).join("\n")));
}

function blockOf(block: Row): Read {
  const type = str(block["type"]) ?? McpMessage.UnknownBlock;
  if (type === McpBlock.Text) {
    return carried(textPart(str(block["text"]) ?? ""));
  }
  if (type === McpBlock.Image) {
    return fileOf(str(block["mimeType"]) ?? McpMessage.UnknownFile, str(block["data"]));
  }
  if (type === McpBlock.Resource) {
    return embedded(obj(block["resource"]));
  }
  if (type === McpBlock.Link) {
    return linked(block);
  }
  return refused(str(block["mimeType"]) ?? type);
}

function cut(parts: readonly AnswerPart[], limit: number | undefined): readonly AnswerPart[] {
  const total = parts.reduce((sum, part) => sum + (part.type === Part.Text ? part.text.length : 0), 0);
  if (limit === undefined || total <= limit * McpOutput.CharsPerToken) {
    return parts;
  }
  let left = limit * McpOutput.CharsPerToken;
  const kept: AnswerPart[] = [];
  for (const part of parts) {
    if (part.type !== Part.Text) {
      kept.push(part);
    } else if (left > 0) {
      kept.push(textPart(part.text.slice(0, left)));
      left -= part.text.length;
    }
  }
  return [...kept, textPart(`[cut here: the text had ${total} characters and the limit of ${limit} tokens keeps the first ${limit * McpOutput.CharsPerToken}]`)];
}

const isFilled = (part: AnswerPart): boolean => part.type !== Part.Text || part.text !== "";

/** The answer of a result: never empty, as good as the server said, and an error carries text only. */
export function answerOf(ok: boolean, parts: readonly AnswerPart[], notCarried: readonly string[], limit: number | undefined): ToolAnswer {
  const files = parts.flatMap((part) => (part.type === Part.File ? [part.mime] : []));
  const lost = ok ? notCarried : [...notCarried, ...files];
  const shown = cut(parts.filter(isFilled), limit).filter((part) => ok || part.type === Part.Text);
  const said = ok ? `${McpMessage.CallWentWell} ${McpMessage.CannotCarry}` : McpMessage.CannotCarry;
  const note = lost.length === 0 ? [] : [textPart(`${said}: ${lost.join(", ")}`)];
  const content = [...shown, ...note];
  return { ok, content: content.length === 0 ? [textPart(McpMessage.NoContent)] : content };
}

/** What `tools/call` gave, made safe for the library before the child sees it. */
export function answerOfResult(result: unknown, limit: number | undefined): ToolAnswer {
  const row = obj(result);
  const read = arr(row["content"]).map(blockOf);
  const parts = read.flatMap((one) => ("part" in one ? [one.part] : []));
  const notCarried = read.flatMap((one) => ("refused" in one ? [one.refused] : []));
  const structured = row["structuredContent"];
  const whole = read.length === 0 && structured !== undefined ? [textPart(JSON.stringify(structured))] : parts;
  return answerOf(row["isError"] !== true, whole, notCarried, limit);
}

export const answerOfFailure = (message: string, limit: number | undefined): ToolAnswer => answerOf(false, [textPart(message)], [], limit);
