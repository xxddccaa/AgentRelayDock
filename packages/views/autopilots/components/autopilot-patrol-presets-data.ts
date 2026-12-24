import {
  Activity,
  Clock,
  Scan,
  ShieldCheck,
  type IconComponent,
} from "@multica/ui/icons";
import { parseCron } from "./schedule-editor/cron-mapping";
import type { ScheduleConfig } from "./schedule-editor/model";

// Dock scheduled patrol presets (read-only safety boundary: never auto-push).
// User-visible localized copy lives in packages/views/locales/{en,zh-Hans}/autopilots.json
// under `patrol_presets`.

export type AutopilotPatrolPresetId =
  | "daily_dependency_security"
  | "nightly_core_regression"
  | "board_stale_b2_reminder"
  | "weekly_dead_code_cleanup";

export interface AutopilotPatrolPreset {
  id: AutopilotPatrolPresetId;
  cron: string;
  icon: IconComponent;
  readOnly: true;
  schedule: Pick<ScheduleConfig, "time" | "days">;
  prompt: string;
}

export interface AutopilotPatrolPresetDraft {
  id: AutopilotPatrolPresetId;
  title: string;
  description: string;
  cron: string;
  schedule: Pick<ScheduleConfig, "time" | "days">;
}

interface CronFieldBounds {
  min: number;
  max: number;
  names?: Record<string, number>;
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const CRON_FIELDS: readonly CronFieldBounds[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: MONTH_NAMES },
  { min: 0, max: 6, names: DOW_NAMES },
];

function parseCronToken(token: string, bounds: CronFieldBounds): number | null {
  const named = bounds.names?.[token.toUpperCase()];
  if (named !== undefined) return named;
  if (!/^\d+$/.test(token)) return null;
  const value = Number(token);
  if (!Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) {
    return null;
  }
  return value;
}

function isValidCronPart(part: string, bounds: CronFieldBounds): boolean {
  if (!part) return false;
  const slashParts = part.split("/");
  if (slashParts.length > 2) return false;
  const [range, stepStr] = slashParts;
  if (!range) return false;
  if (stepStr !== undefined) {
    if (!/^\d+$/.test(stepStr)) return false;
    const step = Number(stepStr);
    if (!Number.isSafeInteger(step) || step < 1) return false;
  }
  if (range === "*") return true;
  const dashParts = range.split("-");
  if (dashParts.length > 2) return false;
  const [loStr, hiStr] = dashParts;
  if (!loStr) return false;
  const lo = parseCronToken(loStr, bounds);
  if (lo === null) return false;
  if (hiStr === undefined) return true;
  const hi = parseCronToken(hiStr, bounds);
  return hi !== null && hi >= lo;
}

/** Validate a standard 5-field cron expression (minute hour dom month dow). */
export function isValidCronExpression(expr: string): boolean {
  const trimmed = expr.trim();
  if (!trimmed || trimmed !== expr) return false;
  if (trimmed.startsWith("TZ=") || trimmed.startsWith("CRON_TZ=")) return false;
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field, idx) => {
    const bounds = CRON_FIELDS[idx];
    if (!bounds || !field) return false;
    const parts = field.split(",");
    return parts.length > 0 && parts.every((part) => isValidCronPart(part, bounds));
  });
}

function scheduleFromCron(cron: string): Pick<ScheduleConfig, "time" | "days"> {
  if (!isValidCronExpression(cron)) {
    throw new Error(`Invalid cron expression for patrol preset: ${cron}`);
  }
  const parsed = parseCron(cron, "UTC");
  if (parsed.raw !== null) {
    throw new Error(`Patrol preset cron must fit the structured schedule editor: ${cron}`);
  }
  return { time: parsed.time, days: parsed.days };
}

export const AUTOPILOT_PATROL_PRESETS: readonly AutopilotPatrolPreset[] = [
  {
    id: "daily_dependency_security",
    cron: "0 9 * * 1-5",
    icon: ShieldCheck,
    readOnly: true,
    schedule: scheduleFromCron("0 9 * * 1-5"),
    prompt: `Safety boundary: Read-only patrol. Do NOT modify repository files, commit, or run git push.

1. Run read-only dependency and security vulnerability checks (e.g., pnpm audit, govulncheck, lockfile inspection)
2. Group findings by severity (critical / high / moderate / low) and affected package
3. Highlight outdated dependencies with known CVEs or breaking upgrade paths
4. Post a concise remediation report as a comment on this issue`,
  },
  {
    id: "nightly_core_regression",
    cron: "0 3 * * *",
    icon: Activity,
    readOnly: true,
    schedule: scheduleFromCron("0 3 * * *"),
    prompt: `Safety boundary: Read-only patrol. Do NOT modify repository files, commit, or run git push.

1. Run the core regression test suites in the foreground and record pass/fail counts and durations
2. Flag any newly failing tests with concise error excerpts
3. Highlight tests whose runtime exceeds normal thresholds (slow-test warning)
4. Post the nightly regression and timing summary as a comment on this issue`,
  },
  {
    id: "board_stale_b2_reminder",
    cron: "0 */4 * * *",
    icon: Clock,
    readOnly: true,
    schedule: scheduleFromCron("0 */4 * * *"),
    prompt: `Safety boundary: Read-only patrol. Do NOT close issues, approve B2 gates, modify code, or run git push.

1. Scan active board issues for items stuck without progress beyond expected SLA
2. Identify B2 human-redline approvals that have been waiting without a decision
3. Summarize issue identifier, status, age, and blocking reason for each item
4. Post a concise reminder digest as a comment on this issue`,
  },
  {
    id: "weekly_dead_code_cleanup",
    cron: "0 10 * * 1",
    icon: Scan,
    readOnly: true,
    schedule: scheduleFromCron("0 10 * * 1"),
    prompt: `Safety boundary: Read-only patrol. Do NOT delete code, modify repository files, commit, or run git push.

1. Run dead-code and lint diagnostics in read-only mode (e.g., knip, lint unused checks)
2. List unused files, exports, dependencies, and stale lint suppressions with file paths
3. Estimate cleanup risk (safe / needs review) for each candidate
4. Post a structured cleanup proposal as a comment on this issue`,
  },
];

export function buildPatrolPresetDraft(
  preset: AutopilotPatrolPreset,
  title: string,
  safetyBoundary: string,
): AutopilotPatrolPresetDraft {
  return {
    id: preset.id,
    title,
    description: `${safetyBoundary}\n\n${preset.prompt}`,
    cron: preset.cron,
    schedule: preset.schedule,
  };
}
