// The locks this process holds, so a hook that ends at its deadline can remove them at once instead of leaving them to go stale.
import { rmSync } from "node:fs";

const held = new Set<string>();

export const holdLock = (path: string): void => void held.add(path);
export const dropLock = (path: string): void => void held.delete(path);

/** Removes every lock still held. Synchronous: the process is about to exit. Never throws. */
export function dropHeldLocks(): void {
  for (const path of held) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // nothing more to do
    }
  }
  held.clear();
}
