/** The model messages of a run. Another try of a message is no new one. */
export interface TurnCounter {
  allow(retry: boolean): boolean;
  count(): number;
  spent(): boolean;
  over(): boolean;
}

export function turnCounter(maxTurns: number): TurnCounter {
  let turns = 0;
  let over = false;
  return {
    allow(retry) {
      if (retry) {
        return true;
      }
      if (turns >= maxTurns) {
        over = true;
        return false;
      }
      turns += 1;
      return true;
    },
    count: () => turns,
    spent: () => turns >= maxTurns,
    over: () => over,
  };
}
