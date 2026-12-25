import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UnavailableReason, type RunFailure } from "../../../core/failure.ts";
import { obj, parseJson } from "../../../core/rows.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { OPENCODE_SDK_VERSION } from "./constants.ts";
import { InstallMessage, InstallPath } from "./parent-constants.ts";

/** The library as the child imports it. */
export interface OpenCodeInstall {
  readonly entry: string;
}

function refused(message: string): Result<OpenCodeInstall, RunFailure> {
  return fail({ kind: "unavailable", message, reason: UnavailableReason.SpawnFailed });
}

function manifestText(dir: string): Promise<string> {
  return Promise.resolve()
    .then(() => readFileSync(join(dir, InstallPath.Manifest), "utf8"))
    .then(undefined, () => "");
}

function ancestors(dir: string): string[] {
  const parent = dirname(dir);
  return parent === dir ? [dir] : [dir, ...ancestors(parent)];
}

/** Finds the library in the directory the consumer names, or else the way our own package would resolve it. */
export async function findOpenCode(installDir: string | null): Promise<Result<OpenCodeInstall, RunFailure>> {
  const roots = installDir === null ? ancestors(dirname(fileURLToPath(import.meta.url))) : [installDir];
  for (const root of roots) {
    const dir = join(root, ...InstallPath.Package);
    const manifest = obj(parseJson(await manifestText(dir)));
    const version = manifest["version"];
    const main = obj(obj(manifest["exports"])["."])["import"];
    if (typeof version !== "string" || typeof main !== "string") {
      continue;
    }
    if (version !== OPENCODE_SDK_VERSION) {
      return refused(`${InstallMessage.OtherVersion} ${version}; ${InstallMessage.Expected}`);
    }
    return ok({ entry: pathToFileURL(join(dir, main)).href });
  }
  return refused(`${InstallMessage.Missing}; ${InstallMessage.Expected}`);
}
