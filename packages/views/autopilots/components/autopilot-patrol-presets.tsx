"use client";

import { useId } from "react";
import { CalendarClock, ShieldCheck } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../i18n";
import {
  AUTOPILOT_PATROL_PRESETS,
  buildPatrolPresetDraft,
  isValidCronExpression,
  type AutopilotPatrolPreset,
  type AutopilotPatrolPresetDraft,
  type AutopilotPatrolPresetId,
} from "./autopilot-patrol-presets-data";
import { useDescribeSchedule } from "./schedule-editor/describe";

export {
  AUTOPILOT_PATROL_PRESETS,
  buildPatrolPresetDraft,
  isValidCronExpression,
  type AutopilotPatrolPreset,
  type AutopilotPatrolPresetDraft,
  type AutopilotPatrolPresetId,
};

export interface AutopilotPatrolPresetsProps {
  onUsePreset: (draft: AutopilotPatrolPresetDraft) => void;
  showHeading?: boolean;
}

export function AutopilotPatrolPresets({
  onUsePreset,
  showHeading = true,
}: AutopilotPatrolPresetsProps) {
  const { t } = useT("autopilots");
  const describeSchedule = useDescribeSchedule();
  const idPrefix = useId();

  return (
    <section
      aria-label={t(($) => $.patrol_presets.heading)}
      className="@container"
    >
      {showHeading && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-caption font-medium text-muted-foreground">
              {t(($) => $.patrol_presets.heading)}
            </h2>
            <Badge variant="secondary" className="text-micro">
              <ShieldCheck aria-hidden="true" data-icon="inline-start" />
              {t(($) => $.patrol_presets.read_only_badge)}
            </Badge>
          </div>
          <span className="text-micro text-muted-foreground">
            {t(($) => $.patrol_presets.safety_note)}
          </span>
        </div>
      )}
      <ul
        aria-label={t(($) => $.patrol_presets.list_aria)}
        className={cn(
          showHeading && "mt-3",
          "grid grid-cols-1 gap-3 @xl:grid-cols-2",
        )}
      >
        {AUTOPILOT_PATROL_PRESETS.map((preset) => {
          const Icon = preset.icon;
          const title = t(($) => $.patrol_presets.items[preset.id].title);
          const summary = t(($) => $.patrol_presets.items[preset.id].summary);
          const safetyBoundary = t(($) => $.patrol_presets.items[preset.id].safety_boundary);
          const scheduleLabel = describeSchedule({
            ...preset.schedule,
            timezone: "UTC",
            raw: null,
          });
          const titleId = `${idPrefix}-${preset.id}`;

          return (
            <li
              key={preset.id}
              aria-labelledby={titleId}
              className="flex flex-col rounded-lg bg-surface p-3 shadow-[var(--menu-shadow)] ring-1 ring-surface-border"
            >
              <div className="flex items-start gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
                  <Icon aria-hidden="true" className="size-4" />
                </span>
                <div className="flex min-w-0 flex-1 flex-col">
                  <div className="flex items-start justify-between gap-2">
                    <span id={titleId} className="text-body font-medium">
                      {title}
                    </span>
                    <Badge variant="outline" className="shrink-0 text-micro">
                      {t(($) => $.patrol_presets.read_only_badge)}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-caption text-muted-foreground">{summary}</p>
                </div>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center gap-2 text-micro text-muted-foreground">
                <span className="flex items-center gap-1">
                  <CalendarClock aria-hidden="true" className="size-3 shrink-0" />
                  {scheduleLabel && <span>{scheduleLabel}</span>}
                </span>
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-micro text-foreground">
                  {preset.cron}
                </code>
              </div>

              <div className="mt-2 flex items-start gap-1.5 text-micro text-muted-foreground">
                <ShieldCheck aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
                <span>{safetyBoundary}</span>
              </div>

              <div className="mt-auto flex justify-end pt-3">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    onUsePreset(buildPatrolPresetDraft(preset, title, safetyBoundary))
                  }
                >
                  {t(($) => $.patrol_presets.use_template)}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
