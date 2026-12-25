export const Parrot = {
  Id: "parrot",
  Binary: "parrot",
  Protocol: "parrot-chat",
  Model: "parrot-1",
  Tool: "peck",
  SessionPrefix: "parrot-session-",
  CheckpointPrefix: "squawk-",
  ProjectKey: "parrot",
  HomeVar: "PARROT_HOME",
  QuietVar: "PARROT_QUIET",
  StripVar: "PARROT_KEY",
  Evidence: "src/testing/fake-harness.ts",
  EvidenceDate: "2026-12-25",
  MinFeathers: 1,
  MaxFeathers: 9,
} as const;

export const ParrotText = {
  Squawk: "squawk",
  Cancelled: "the parrot was cancelled",
  NoSuchSession: "the parrot does not know this session",
  StoreFailed: "the parrot could not write to the store",
  HeadlessNotBuilt: "the parrot has no command line",
  Inspect: "the parrot has no login to inspect",
  Unmeasured: "does the parrot run with a private home?",
} as const;
