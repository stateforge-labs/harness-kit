import { AntigravityMatch, AntigravityTranscriptStatusName } from "./constants.ts";
import type { AntigravityRecord } from "./records.ts";

export interface AntigravityActiveTask {
  readonly taskId: string;
  readonly stepIndex: number | null;
  readonly startedAt: number | null;
}

export interface AntigravityInFlightScan {
  readonly activeSteps: readonly number[];
  readonly backgroundTasks: readonly AntigravityActiveTask[];
  readonly completedTaskIds: readonly string[];
  readonly hasInFlightWork: boolean;
}

const isLiveStatus = (status: string | null): boolean =>
  status === AntigravityTranscriptStatusName.Active || status === AntigravityTranscriptStatusName.Running;

function completionIds(content: string): string[] {
  const ids: string[] = [];
  const sender = AntigravityMatch.SenderTaskId.exec(content)?.[1];
  if (sender !== undefined) {
    ids.push(sender);
  }
  const task = AntigravityMatch.CompletedTaskId.exec(content)?.[1];
  if (task !== undefined && !ids.includes(task)) {
    ids.push(task);
  }
  return ids;
}

export function scanAntigravityInFlight(records: readonly AntigravityRecord[]): AntigravityInFlightScan {
  const activeSteps: number[] = [];
  const openTasks = new Map<string, AntigravityActiveTask>();
  const completedTaskIds: string[] = [];
  for (const record of records) {
    if (record.kind === "generic" && isLiveStatus(record.status)) {
      const taskId = AntigravityMatch.TaskId.exec(record.content)?.[1];
      if (taskId !== undefined) {
        openTasks.set(taskId, { taskId, stepIndex: record.stepIndex, startedAt: record.at });
        continue;
      }
      if (record.stepIndex !== null) {
        activeSteps.push(record.stepIndex);
      }
      continue;
    }
    if (record.kind === "system-message") {
      for (const taskId of completionIds(record.content)) {
        if (openTasks.delete(taskId)) {
          completedTaskIds.push(taskId);
        }
      }
      continue;
    }
    if (isLiveStatus(record.status) && record.stepIndex !== null) {
      activeSteps.push(record.stepIndex);
    }
  }
  const backgroundTasks = [...openTasks.values()];
  return {
    activeSteps,
    backgroundTasks,
    completedTaskIds,
    hasInFlightWork: activeSteps.length > 0 || backgroundTasks.length > 0,
  };
}
