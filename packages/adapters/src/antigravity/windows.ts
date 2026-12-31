import { AntigravityWindow, AntigravityWindowBasis } from "./constants.ts";

export interface AntigravityContextWindow {
  readonly window: number;
  readonly basis: AntigravityWindowBasis;
}

export function antigravityContextWindow(model: string): AntigravityContextWindow | null {
  const id = model.toLowerCase();
  if (AntigravityWindow.Family2x.test(id) || AntigravityWindow.Family15Flash.test(id)) {
    return { window: AntigravityWindow.OneMillion, basis: AntigravityWindowBasis.Family };
  }
  if (AntigravityWindow.Family15Pro.test(id)) {
    return { window: AntigravityWindow.TwoMillion, basis: AntigravityWindowBasis.Family };
  }
  return null;
}
