import type { Autopilot, AutopilotTrigger } from "@multica/core/types";
import type { AutopilotInitial } from "./autopilot-dialog";
import { parseCron } from "./schedule-editor/cron-mapping";
import type { ScheduleConfig } from "./schedule-editor/model";

export interface AutopilotDuplicatePreset {
  initial: AutopilotInitial;
  initialSchedule?: ScheduleConfig;
}

export function buildAutopilotDuplicatePreset(
  autopilot: Autopilot,
  triggers: AutopilotTrigger[],
): AutopilotDuplicatePreset {
  const primarySchedule = triggers.find(
    (trigger) => trigger.kind === "schedule" && !!trigger.cron_expression,
  );

  return {
    initial: {
      title: `${autopilot.title} (Copy)`,
      description: autopilot.description ?? "",
      project_id: autopilot.project_id ?? null,
      assignee_type: autopilot.assignee_type,
      assignee_id: autopilot.assignee_id,
      execution_mode: autopilot.execution_mode,
      subscriber_user_ids:
        autopilot.subscribers
          ?.filter((subscriber) => subscriber.user_type === "member")
          .map((subscriber) => subscriber.user_id) ?? [],
    },
    initialSchedule: primarySchedule?.cron_expression
      ? parseCron(primarySchedule.cron_expression, primarySchedule.timezone ?? "UTC")
      : undefined,
  };
}
