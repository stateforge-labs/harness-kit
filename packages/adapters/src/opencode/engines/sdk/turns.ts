import { Retry } from "./constants.ts";
import { Asked } from "./parent-constants.ts";

/** The model messages of a run. Another try of a message is no new one, and each message has a bounded number of tries. */
export interface TurnCounter {
  ask(retry: boolean): Asked;
  count(): number;
  spent(): boolean;
  over(): boolean;
}

export function turnCounter(maxTurns: number): TurnCounter {
  let turns = 0;
  let tries = 0;
  let over = false;
  return {
    ask(retry) {
      if (retry && turns > 0) {
        tries += 1;
        return tries > Retry.Max + 1 ? Asked.Overtried : Asked.Send;
      }
      if (turns >= maxTurns) {
        over = true;
        return Asked.Hold;
      }
      turns += 1;
      tries = 1;
      return Asked.Send;
    },
    count: () => turns,
    spent: () => turns >= maxTurns,
    over: () => over,
  };
}
