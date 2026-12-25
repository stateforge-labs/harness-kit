import { OPENCODE_SDK_VERSION } from "./constants.ts";

export const InstallPath = {
  Package: ["node_modules", "@opencode", "sdk"],
  Manifest: "package.json",
} as const;

export const InstallMessage = {
  Missing: "OpenCode could not be loaded",
  OtherVersion: "OpenCode has the version",
  Expected: `install @opencode/sdk at exactly ${OPENCODE_SDK_VERSION} and give its directory as installDir`,
} as const;

export const LaunchMessage = {
  NeedsNode: "the OpenCode child runs on Node: give the Node program as binary.path",
} as const;

export const LaunchPath = {
  Child: "./child/main",
  BinaryField: "binary.path",
  Bun: "bun",
  Version: "/v1",
  Slash: "/",
  OwnSettings: "OPENCODE",
} as const;
