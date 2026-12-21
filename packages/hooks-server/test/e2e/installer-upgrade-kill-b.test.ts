import { afterAll, beforeAll } from "bun:test";
import { prepareBinary } from "./installer-binary-kit.ts";
import { useTestScope, cleanupAll } from "./installer-kit.ts";
import { reapAfterAll } from "../reap-children.ts";
import { defineKillTests } from "./installer-upgrade-kit.ts";

reapAfterAll();

// The kill-point scenarios, second half (split from installer-upgrade.test.ts; the first half is installer-upgrade-kill-a.test.ts).
afterAll(cleanupAll);
useTestScope();
beforeAll(prepareBinary, 120_000);

defineKillTests((name) => ["--rollback to a directory without claude-template (a first G13 build)", "--harness codex after a Claude install", "--harness opencode after a full install"].includes(name));
