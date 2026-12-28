import type { AgentEvent } from "../agent/types.ts";
import { REDACTED } from "../core/redact.ts";
import { ToolOutcome } from "../core/run.ts";
import { AgentContractText, ContractSubject, LiveContract } from "./agent-constants.ts";

const SPLIT_AT = Math.floor(ContractSubject.SecretKey.length / 2);

/** One block of text in pieces, with a secret of the run split over two of them. */
export const SPLIT_SECRET_PIECES: readonly string[] = [LiveContract.Before, ContractSubject.SecretKey.slice(0, SPLIT_AT), ContractSubject.SecretKey.slice(SPLIT_AT), LiveContract.After];

const OUTCOMES_OF_CALLS: readonly ToolOutcome[] = [ToolOutcome.Done, ToolOutcome.Failed];

/** What is wrong with the pieces of a run: a block number that falls, or pieces that are not the text that follows them. */
export function pieceProblems(events: readonly AgentEvent[]): readonly string[] {
  const out: string[] = [];
  let block = 0;
  let joined = "";
  for (const event of events) {
    if (event.kind === "text-delta") {
      if (event.block < block) {
        out.push(AgentContractText.BlockFalls);
      }
      joined = event.block === block ? `${joined}${event.text}` : event.text;
      block = event.block;
    } else if (event.kind === "text") {
      if (joined !== "" && joined !== event.text) {
        out.push(AgentContractText.PiecesDiffer);
      }
      joined = "";
    }
  }
  return out;
}

/** What is wrong with a run whose engine wrote `SPLIT_SECRET_PIECES`. */
export function splitSecretProblems(events: readonly AgentEvent[]): readonly string[] {
  const pieces = events.flatMap((event) => (event.kind === "text-delta" ? [event.text] : []));
  const joined = pieces.join("");
  const out: string[] = [];
  if (pieces.length < LiveContract.FewestPieces) {
    out.push(`${AgentContractText.TooFewPieces}${pieces.length}`);
  }
  if (!joined.includes(REDACTED) || joined.includes(ContractSubject.SecretKey)) {
    out.push(AgentContractText.SplitSecret);
  }
  if (!events.some((event) => event.kind === "text" && event.text === joined)) {
    out.push(AgentContractText.PiecesDiffer);
  }
  return out;
}

/** What is wrong with the ends of the tool calls of a run; `endsCalls` is false for a harness that says it gives none. */
export function toolEndProblems(events: readonly AgentEvent[], endsCalls: boolean): readonly string[] {
  const out: string[] = [];
  const open = new Set<string>();
  const refused = new Set<string>();
  for (const event of events) {
    if (event.kind === "tool") {
      open.add(event.id);
    } else if (event.kind === "refused") {
      refused.add(event.id);
    } else if (event.kind === "tool-end") {
      if (!open.delete(event.id)) {
        out.push(AgentContractText.EndWithoutStart);
      }
      if (refused.has(event.id) && event.outcome !== ToolOutcome.Refused) {
        out.push(AgentContractText.RefusedEndsElse);
      }
    }
  }
  if (endsCalls && open.size > 0) {
    out.push(AgentContractText.StartWithoutEnd);
  }
  return out;
}

/** What is wrong with a run of two tool calls, the first of which goes well while the second fails. */
export function outcomeProblems(events: readonly AgentEvent[]): readonly string[] {
  const outcomes = new Map(events.flatMap((event) => (event.kind === "tool-end" ? [[event.id, event.outcome] as const] : [])));
  const seen = events.flatMap((event) => (event.kind === "tool" ? [outcomes.get(event.id)] : []));
  const same = seen.length === OUTCOMES_OF_CALLS.length && seen.every((outcome, at) => outcome === OUTCOMES_OF_CALLS[at]);
  return same ? [] : [`${AgentContractText.WrongOutcomes}${seen.join(AgentContractText.Separator)}`];
}
