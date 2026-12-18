import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";

/** A lock older than this belongs to a process that died. */
export const STALE_LOCK_MS = 10_000;

const ageOf = (path: string): Promise<number | undefined> => stat(path).then((s) => Date.now() - s.mtimeMs, () => undefined);

/**
 * A lock is a directory made with `mkdir`, which one process wins. A stale lock is taken over with one `rename` to a name only this
 * process uses: of several processes that see the same stale lock, one rename succeeds and the others find nothing to move. The one
 * that moved it checks that what it moved was stale (a faster process may have made a fresh lock in between) and puts it back if not.
 * Then it competes with `mkdir` like everyone else.
 */
export async function takeLock(lock: string, staleMs = STALE_LOCK_MS): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(lock);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    const age = await ageOf(lock);
    if (age === undefined) continue;
    if (age <= staleMs) return false;
    const grave = `${lock}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      await rename(lock, grave);
    } catch {
      continue;
    }
    const moved = await ageOf(grave);
    if (moved !== undefined && moved <= staleMs) {
      await rename(grave, lock).catch(() => rm(grave, { recursive: true, force: true }));
      return false;
    }
    await rm(grave, { recursive: true, force: true });
  }
  return false;
}

export const releaseLock = (lock: string): Promise<void> => rm(lock, { recursive: true, force: true });
