import { join } from "node:path";
import { Dir } from "../constants.ts";
import { homeFailure, presentNames } from "../core/credential-plan.ts";
import type { RunFailure } from "../core/failure.ts";
import { InspectLimit, InspectPlatform, InspectReason, InspectState, type CredentialInspection, type InspectIo } from "../core/inspect.ts";
import { fail, ok, type Result } from "../core/result.ts";
import { adapterEnv } from "../env.ts";
import { parseRow, str } from "../core/rows.ts";
import { AntigravityDir, AntigravityFile, AntigravityProvider, AntigravitySettingKey } from "./constants.ts";
import { ANTIGRAVITY_CREDENTIAL_VARS } from "./credentials.ts";

export async function inspectAntigravity(io: InspectIo): Promise<Result<CredentialInspection, RunFailure>> {
  const home = homeFailure(io.env);
  if (home !== null) {
    return fail(home);
  }
  if (io.platform !== InspectPlatform.Linux) {
    return ok({ state: InspectState.Unknown, reason: InspectReason.UnsupportedPlatform });
  }
  const settingsPath = join(adapterEnv(io.env).home, Dir.Gemini, AntigravityDir.Cli, AntigravityFile.Settings);
  const settingsText = await io.fs.readText(settingsPath, InspectLimit.SettingsBytes);
  const settings = settingsText === null ? null : parseRow(settingsText);
  const ambientKeys = presentNames(io.env, ANTIGRAVITY_CREDENTIAL_VARS);
  if (settings !== null && str(settings[AntigravitySettingKey.ModelProvider]) === AntigravityProvider.Gemini) {
    return ok({
      state: InspectState.Known,
      loginStore: { present: false, file: settingsPath },
      ambientKeys,
    });
  }
  return ok({ state: InspectState.Unknown, reason: InspectReason.KeyringConfigured });
}
