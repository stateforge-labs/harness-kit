import { z } from "zod";
import {
  AntigravityEffortName,
  AntigravityCli,
  AntigravityModeName,
  AntigravityResultStatusName,
  AntigravityStepStateName,
  AntigravityStepTypeName,
  AntigravityStreamEventName,
  AntigravityTranscriptSourceName,
  AntigravityTranscriptStatusName,
  AntigravityTranscriptTypeName,
} from "./constants.ts";

export const AntigravityStreamEvent = z.enum([
  AntigravityStreamEventName.Init,
  AntigravityStreamEventName.StepUpdate,
  AntigravityStreamEventName.Result,
]);
export type AntigravityStreamEvent = z.infer<typeof AntigravityStreamEvent>;

export const AntigravityStepType = z.enum([
  AntigravityStepTypeName.UserInput,
  AntigravityStepTypeName.AgentResponse,
  AntigravityStepTypeName.Tool,
  AntigravityStepTypeName.Checkpoint,
  AntigravityStepTypeName.SystemMessage,
  AntigravityStepTypeName.Finish,
]);
export type AntigravityStepType = z.infer<typeof AntigravityStepType>;

export const AntigravityStepState = z.enum([
  AntigravityStepStateName.Active,
  AntigravityStepStateName.Done,
  AntigravityStepStateName.Error,
]);
export type AntigravityStepState = z.infer<typeof AntigravityStepState>;

export const AntigravityResultStatus = z.enum([
  AntigravityResultStatusName.Success,
  AntigravityResultStatusName.Error,
  AntigravityResultStatusName.Canceled,
  AntigravityResultStatusName.Interrupted,
  AntigravityResultStatusName.Invalid,
  AntigravityResultStatusName.Waiting,
  AntigravityResultStatusName.Running,
]);
export type AntigravityResultStatus = z.infer<typeof AntigravityResultStatus>;

export const AntigravityEffort = z.enum([
  AntigravityEffortName.None,
  AntigravityEffortName.Low,
  AntigravityEffortName.Medium,
  AntigravityEffortName.High,
  AntigravityEffortName.XHigh,
  AntigravityEffortName.Max,
]);
export type AntigravityEffort = z.infer<typeof AntigravityEffort>;

export const AntigravityMode = z.enum([
  AntigravityModeName.AcceptEdits,
  AntigravityModeName.Auto,
  AntigravityModeName.Plan,
]);
export type AntigravityMode = z.infer<typeof AntigravityMode>;

export const AntigravityOutputFormat = z.enum([
  AntigravityCli.FormatText,
  AntigravityCli.FormatJson,
  AntigravityCli.FormatStreamJson,
]);
export type AntigravityOutputFormat = z.infer<typeof AntigravityOutputFormat>;

export const AntigravityInputFormat = z.enum([
  AntigravityCli.FormatText,
  AntigravityCli.FormatStreamJson,
]);
export type AntigravityInputFormat = z.infer<typeof AntigravityInputFormat>;

export const AntigravityTranscriptSource = z.enum([
  AntigravityTranscriptSourceName.UserExplicit,
  AntigravityTranscriptSourceName.Model,
  AntigravityTranscriptSourceName.System,
]);
export type AntigravityTranscriptSource = z.infer<typeof AntigravityTranscriptSource>;

export const AntigravityTranscriptType = z.enum([
  AntigravityTranscriptTypeName.UserInput,
  AntigravityTranscriptTypeName.PlannerResponse,
  AntigravityTranscriptTypeName.Generic,
  AntigravityTranscriptTypeName.SystemMessage,
]);
export type AntigravityTranscriptType = z.infer<typeof AntigravityTranscriptType>;

export const AntigravityTranscriptStatus = z.enum([
  AntigravityTranscriptStatusName.Done,
  AntigravityTranscriptStatusName.Running,
  AntigravityTranscriptStatusName.Active,
  AntigravityTranscriptStatusName.Error,
]);
export type AntigravityTranscriptStatus = z.infer<typeof AntigravityTranscriptStatus>;
