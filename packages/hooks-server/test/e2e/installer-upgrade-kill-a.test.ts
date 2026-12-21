import { afterAll, beforeAll } from "bun:test";
import { prepareBinary } from "./installer-binary-kit.ts";
import { useTestScope, cleanupAll } from "./installer-kit.ts";
import { reapAfterAll } from "../reap-children.ts";
import { releasedGuard, defineKillTests } from "./installer-upgrade-kit.ts";

reapAfterAll();

// The kill-point scenarios, first half (split from installer-upgrade.test.ts; the second half is installer-upgrade-kill-b.test.ts).
afterAll(cleanupAll);
useTestScope();
beforeAll(prepareBinary, 120_000);
beforeAll(releasedGuard);

defineKillTests((name) => ["install over G12", "G13 serial change", "--rollback"].includes(name));
