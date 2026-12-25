/** A signal that is not lost when nobody waits for it yet. */
export function latch(): { fire(): void; next(): Promise<void> } {
  let fired = false;
  let waiting: (() => void) | null = null;
  return {
    fire() {
      if (waiting === null) {
        fired = true;
        return;
      }
      const resolve = waiting;
      waiting = null;
      resolve();
    },
    next() {
      if (fired) {
        fired = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        waiting = resolve;
      });
    },
  };
}
