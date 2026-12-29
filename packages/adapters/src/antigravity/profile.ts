import { EvidenceKind, measured, type EvidenceRef } from "../core/evidence.ts";
import { deepFreeze, type Profile } from "../core/profile.ts";
import { LINUX_ARGV_EVIDENCE, LINUX_MAX_ARG_BYTES, LINUX_MAX_ARGV_BYTES } from "../core/limits.ts";
import { ANTIGRAVITY_BINARY, ANTIGRAVITY_ID, ANTIGRAVITY_VERSION } from "./id.ts";
import { AntigravityCli, AntigravityEffortName } from "./constants.ts";

const CAPTURED_AT = "2026-12-29";
const CLI_REF = "https://antigravity.google/docs/cli/reference.md";
const HEADLESS_REF = "https://antigravity.google/docs/cli/headless.md";
const INSTALL_REF = "https://antigravity.google/docs/install.md";

const CLI_HELP: EvidenceRef = {
  kind: EvidenceKind.Doc,
  ref: CLI_REF,
  harnessVersion: ANTIGRAVITY_VERSION,
  capturedAt: CAPTURED_AT,
};

const HEADLESS_DOC: EvidenceRef = {
  kind: EvidenceKind.Doc,
  ref: HEADLESS_REF,
  harnessVersion: ANTIGRAVITY_VERSION,
  capturedAt: CAPTURED_AT,
};

const INSTALL_DOC: EvidenceRef = {
  kind: EvidenceKind.Doc,
  ref: INSTALL_REF,
  harnessVersion: ANTIGRAVITY_VERSION,
  capturedAt: CAPTURED_AT,
};

export const ANTIGRAVITY_PROFILE: Profile = deepFreeze({
  id: ANTIGRAVITY_ID,
  binary: ANTIGRAVITY_BINARY,
  nestedEnv: measured([], CLI_HELP),
  model: { syntax: measured("model slug from agy models", HEADLESS_DOC) },
  effort: {
    accepted: measured(
      [
        AntigravityEffortName.Low,
        AntigravityEffortName.Medium,
        AntigravityEffortName.High,
        AntigravityEffortName.XHigh,
      ],
      CLI_HELP,
    ),
  },
  suggested: { headlessModel: null },
  limits: {
    maxArgvBytes: measured(LINUX_MAX_ARGV_BYTES, LINUX_ARGV_EVIDENCE),
    maxArgBytes: measured(LINUX_MAX_ARG_BYTES, LINUX_ARGV_EVIDENCE),
  },
  isolation: {
    homeVar: measured("HOME", INSTALL_DOC),
    worksHeadless: measured(true, {
      kind: EvidenceKind.Capture,
      ref: "scripts/measure/antigravity-cases.ts#closed-env",
      harnessVersion: ANTIGRAVITY_VERSION,
      capturedAt: CAPTURED_AT,
    }),
  },
  quiet: measured({}, {
    kind: EvidenceKind.Capture,
    ref: "scripts/measure/antigravity-cases.ts#closed-env",
    harnessVersion: ANTIGRAVITY_VERSION,
    capturedAt: CAPTURED_AT,
  }),
  cli: {
    flags: measured(
      [
        AntigravityCli.Print,
        AntigravityCli.OutputFormat,
        AntigravityCli.InputFormat,
        AntigravityCli.Model,
        AntigravityCli.Effort,
        AntigravityCli.Agent,
        AntigravityCli.JsonSchema,
        AntigravityCli.DangerouslySkipPermissions,
        AntigravityCli.Sandbox,
        AntigravityCli.Mode,
        AntigravityCli.NoServer,
        AntigravityCli.Server,
        AntigravityCli.Conversation,
        AntigravityCli.Continue,
        AntigravityCli.Settings,
        AntigravityCli.AddDir,
        AntigravityCli.DisableSlashCommands,
        AntigravityCli.PrintTimeout,
        AntigravityCli.LogFile,
      ],
      CLI_HELP,
    ),
    versionArgs: measured([AntigravityCli.Version], CLI_HELP),
    credentialInjection: measured(true, INSTALL_DOC),
  },
});
