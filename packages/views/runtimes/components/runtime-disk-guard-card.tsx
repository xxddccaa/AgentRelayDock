"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Info,
  ShieldCheck,
  Terminal,
  type IconComponent,
} from "@multica/ui/icons";
import { toast } from "sonner";
import { Badge } from "@multica/ui/components/ui/badge";
import { TooltipHint } from "@multica/ui/components/common/tooltip-hint";
import { CopyCheckIcon } from "@multica/ui/components/common/copy-check-icon";
import { copyText } from "@multica/ui/lib/clipboard";
import { CODE_LIGATURE_CLASS } from "@multica/ui/lib/code-style";
import { cn } from "@multica/ui/lib/utils";
import { ObjectSectionCard } from "../../layout/object-page";
import { useT } from "../../i18n";

export const DISK_WARNING_THRESHOLD = 70;
export const DISK_CRITICAL_THRESHOLD = 85;

export const DISK_USAGE_COMMAND = "multica daemon disk-usage";
export const DISK_GC_COMMAND = "make gc";

export type DiskGuardLevel = "unknown" | "normal" | "warning" | "critical";

export interface RuntimeDiskMetrics {
  level: DiskGuardLevel;
  usedBytes: number | null;
  totalBytes: number | null;
  availableBytes: number | null;
  usedPercent: number | null;
  worktreeUsedBytes: number | null;
  worktreeCount: number | null;
}

const LEVEL_STYLES: Record<
  DiskGuardLevel,
  { bar: string; badge: string; text: string; icon: IconComponent }
> = {
  unknown: {
    bar: "bg-muted-foreground/40",
    badge: "bg-muted text-muted-foreground",
    text: "text-muted-foreground",
    icon: Info,
  },
  normal: {
    bar: "bg-success",
    badge: "bg-success/10 text-success",
    text: "text-success",
    icon: CheckCircle2,
  },
  warning: {
    bar: "bg-warning",
    badge: "bg-warning/10 text-warning",
    text: "text-warning",
    icon: AlertTriangle,
  },
  critical: {
    bar: "bg-destructive",
    badge: "bg-destructive/10 text-destructive",
    text: "text-destructive",
    icon: AlertTriangle,
  },
};

function readNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

export function classifyDiskUsageLevel(usedPercent: number | null): DiskGuardLevel {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return "unknown";
  if (usedPercent > DISK_CRITICAL_THRESHOLD) return "critical";
  if (usedPercent >= DISK_WARNING_THRESHOLD) return "warning";
  return "normal";
}

export function parseRuntimeDiskMetrics(
  metadata: Record<string, unknown> | null | undefined,
): RuntimeDiskMetrics {
  if (!metadata || typeof metadata !== "object") {
    return {
      level: "unknown",
      usedBytes: null,
      totalBytes: null,
      availableBytes: null,
      usedPercent: null,
      worktreeUsedBytes: null,
      worktreeCount: null,
    };
  }

  const totalBytes = readNonNegativeNumber(metadata.disk_total_bytes);
  const rawUsedBytes = readNonNegativeNumber(metadata.disk_used_bytes);
  const rawAvailableBytes = readNonNegativeNumber(metadata.disk_available_bytes);
  const worktreeUsedBytes = readNonNegativeNumber(metadata.worktree_used_bytes);
  const rawWorktreeCount = readNonNegativeNumber(metadata.worktree_count);
  const worktreeCount =
    rawWorktreeCount !== null ? Math.floor(rawWorktreeCount) : null;

  let usedBytes = rawUsedBytes;
  let availableBytes = rawAvailableBytes;

  if (totalBytes !== null && totalBytes > 0) {
    if (usedBytes === null && availableBytes !== null) {
      usedBytes = Math.max(0, totalBytes - availableBytes);
    }
    if (availableBytes === null && usedBytes !== null) {
      availableBytes = Math.max(0, totalBytes - usedBytes);
    }
  }

  const usedPercent =
    totalBytes !== null && totalBytes > 0 && usedBytes !== null
      ? Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100))
      : null;

  return {
    level: classifyDiskUsageLevel(usedPercent),
    usedBytes,
    totalBytes,
    availableBytes,
    usedPercent,
    worktreeUsedBytes,
    worktreeCount,
  };
}

export function selectMachineDiskMetadata(
  runtimes: ReadonlyArray<{ metadata: Record<string, unknown> }>,
): Record<string, unknown> {
  const reporting = runtimes.find(
    (runtime) => parseRuntimeDiskMetrics(runtime.metadata).level !== "unknown",
  );
  if (reporting) return reporting.metadata;
  const withWorktree = runtimes.find((runtime) => {
    const metrics = parseRuntimeDiskMetrics(runtime.metadata);
    return metrics.worktreeUsedBytes !== null || metrics.worktreeCount !== null;
  });
  return withWorktree?.metadata ?? runtimes[0]?.metadata ?? {};
}

export function formatDiskPercent(percent: number): number {
  const clamped = Math.min(100, Math.max(0, percent));
  const level = classifyDiskUsageLevel(clamped);
  if (level === "normal" && Math.round(clamped) >= DISK_WARNING_THRESHOLD) {
    return Math.min(69.9, Math.floor(clamped * 10) / 10);
  }
  if (level === "critical" && Math.round(clamped) <= DISK_CRITICAL_THRESHOLD) {
    return Math.max(85.1, Math.ceil(clamped * 10) / 10);
  }
  return Math.round(clamped);
}

export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) return `${Math.round(value)} B`;
  const formatted = value >= 100 ? value.toFixed(0) : value.toFixed(1);
  return `${formatted} ${units[unitIndex]}`;
}

function CommandCopyRow({
  label,
  command,
  copyAria,
  copiedAria,
  copyFailedMessage,
}: {
  label: string;
  command: string;
  copyAria: string;
  copiedAria: string;
  copyFailedMessage: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = () => {
    void copyText(command).then((ok) => {
      if (ok) {
        setCopied(true);
      } else {
        toast.error(copyFailedMessage);
      }
    });
  };

  return (
    <div className="space-y-1">
      <span className="text-micro font-medium text-muted-foreground">{label}</span>
      <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-2 font-mono text-caption">
        <Terminal
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <code
          className={cn(
            "min-w-0 flex-1 truncate tabular-nums text-foreground",
            CODE_LIGATURE_CLASS,
          )}
        >
          {command}
        </code>
        <TooltipHint label={copied ? copiedAria : copyAria}>
          <button
            type="button"
            onClick={handleCopy}
            aria-label={copied ? copiedAria : copyAria}
            className="shrink-0 rounded-xs p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <CopyCheckIcon copied={copied} />
          </button>
        </TooltipHint>
      </div>
    </div>
  );
}

export function RuntimeDiskGuardCard({
  metadata,
}: {
  metadata: Record<string, unknown> | null | undefined;
}) {
  const { t } = useT("runtimes");
  const metrics = parseRuntimeDiskMetrics(metadata);
  const style = LEVEL_STYLES[metrics.level];
  const StatusIcon = style.icon;
  const displayPercent =
    metrics.usedPercent !== null ? formatDiskPercent(metrics.usedPercent) : null;

  const hasWorktreeStats =
    metrics.worktreeUsedBytes !== null || metrics.worktreeCount !== null;
  const advice =
    metrics.level === "unknown"
      ? null
      : metrics.level === "normal"
        ? t(($) => $.disk_guard.advice.normal)
        : metrics.level === "warning"
          ? t(($) => $.disk_guard.advice.warning)
          : t(($) => $.disk_guard.advice.critical);

  return (
    <ObjectSectionCard className="divide-y-0">
      <div className="space-y-4 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <HardDrive
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span className="truncate text-label font-medium">
              {t(($) => $.disk_guard.heading)}
            </span>
          </div>
          <Badge variant="secondary" className={cn("gap-1", style.badge)}>
            <StatusIcon aria-hidden="true" className="size-3" />
            {t(($) => $.disk_guard.status[metrics.level])}
          </Badge>
        </div>

        {metrics.level !== "unknown" &&
        metrics.usedPercent !== null &&
        metrics.usedBytes !== null &&
        metrics.totalBytes !== null ? (
          <div className="space-y-2">
            <div
              role="meter"
              aria-label={t(($) => $.disk_guard.meter_label)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={displayPercent ?? 0}
              className="relative h-2 overflow-hidden rounded-full bg-foreground/10"
            >
              <div
                className={cn(
                  "h-full rounded-full transition-[width,background-color] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                  style.bar,
                )}
                style={{ width: `${metrics.usedPercent}%` }}
              />
            </div>

            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-caption">
              <span className={cn("font-medium tabular-nums", style.text)}>
                {t(($) => $.disk_guard.used_summary, {
                  percent: displayPercent ?? 0,
                  used: formatDiskBytes(metrics.usedBytes),
                  total: formatDiskBytes(metrics.totalBytes),
                })}
              </span>
              {metrics.availableBytes !== null && (
                <span className="tabular-nums text-muted-foreground">
                  {t(($) => $.disk_guard.available_summary, {
                    available: formatDiskBytes(metrics.availableBytes),
                  })}
                </span>
              )}
            </div>

            {advice && (
              <p
                className={cn(
                  "text-caption",
                  metrics.level === "normal" ? "text-muted-foreground" : style.text,
                )}
              >
                {advice}
              </p>
            )}
          </div>
        ) : (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.disk_guard.unreported_hint)}
          </p>
        )}

        {hasWorktreeStats && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border bg-muted/30 px-3 py-2 text-caption">
            {metrics.worktreeUsedBytes !== null && (
              <span className="tabular-nums text-foreground">
                {t(($) => $.disk_guard.worktree_usage, {
                  size: formatDiskBytes(metrics.worktreeUsedBytes),
                })}
              </span>
            )}
            {metrics.worktreeCount !== null && (
              <span className="tabular-nums text-muted-foreground">
                {t(($) => $.disk_guard.worktree_count, {
                  count: metrics.worktreeCount,
                })}
              </span>
            )}
          </div>
        )}

        <div className="grid gap-2.5 sm:grid-cols-2">
          <CommandCopyRow
            label={t(($) => $.disk_guard.cmd_inspect_label)}
            command={DISK_USAGE_COMMAND}
            copyAria={t(($) => $.disk_guard.copy_inspect_aria)}
            copiedAria={t(($) => $.disk_guard.copied_aria)}
            copyFailedMessage={t(($) => $.disk_guard.copy_failed)}
          />
          <CommandCopyRow
            label={t(($) => $.disk_guard.cmd_gc_label)}
            command={DISK_GC_COMMAND}
            copyAria={t(($) => $.disk_guard.copy_gc_aria)}
            copiedAria={t(($) => $.disk_guard.copied_aria)}
            copyFailedMessage={t(($) => $.disk_guard.copy_failed)}
          />
        </div>

        <div className="flex items-start gap-2 text-caption text-muted-foreground">
          <ShieldCheck
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0 text-success"
          />
          <span>{t(($) => $.disk_guard.safety_note)}</span>
        </div>
      </div>
    </ObjectSectionCard>
  );
}
