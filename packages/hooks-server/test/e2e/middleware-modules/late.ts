import type { Middleware } from "@stateforge-labs/harness-hooks";

const LATE_MS = 20_000;

const late: Middleware = async () => {
  await Bun.sleep(LATE_MS);
  return { context: "late" };
};
export default late;
