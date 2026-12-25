/** Asks the parent before each model request of the run, and knows a new message from another try of the last one. */
export interface TurnGate {
  retrying(): void;
  ran(): void;
  mayGo(): Promise<boolean>;
  answer(ask: number, send: boolean): void;
}

export function turnGate(ask: (ask: number, retry: boolean) => void): TurnGate {
  const waiting = new Map<number, (send: boolean) => void>();
  let count = 0;
  let retried = false;
  let toolRan = false;
  return {
    retrying() {
      retried = true;
    },
    ran() {
      toolRan = true;
    },
    mayGo() {
      const retry = retried && !toolRan;
      retried = false;
      toolRan = false;
      count += 1;
      const number = count;
      return new Promise((resolve) => {
        waiting.set(number, resolve);
        ask(number, retry);
      });
    },
    answer(number, send) {
      waiting.get(number)?.(send);
      waiting.delete(number);
    },
  };
}
