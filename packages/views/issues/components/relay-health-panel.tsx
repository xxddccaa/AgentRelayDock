"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { checkQuickCreateCliVersion } from "@multica/core/runtimes";
import type { WorkspaceRelayHealth } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Lock,
  Server,
  Shield,
} from "@multica/ui/icons";
import { AppLink } from "../../navigation";
import { useT, useTimeAgo } from "../../i18n";

function healthDotClass(health: WorkspaceRelayHealth): string {
  const { summary } = health;
  if (
    summary.orphaned_relays > 0 ||
    (summary.total_runtimes > 0 && summary.online_runtimes === 0)
  ) {
    return "bg-destructive";
  }
  if (
    summary.waiting_directory_tasks > 0 ||
    summary.pending_b2_decisions > 0 ||
    summary.online_runtimes < summary.total_runtimes
  ) {
    return "bg-warning";
  }
  return "bg-success";
}

function redactAbsolutePath(value: string): string {
  return value
    .replace(
      /\/(?:Users|home|var|tmp|opt|etc|root|private|Volumes)\/[^\s]+/g,
      "[redacted-path]",
    )
    .replace(/[A-Za-z]:\\[^\s]+/g, "[redacted-path]");
}

function sanitizeDiagText(value: string | null | undefined, fallback = "none"): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return fallback;
  return redactAbsolutePath(trimmed);
}

interface LocalDockReleaseInfo {
  current_release: string;
  previous_release?: string;
  commit?: string;
  active_sandboxes?: string[];
}

const RELEASE_ROLLBACK_COMMAND = "bash scripts/dock-engine.sh release rollback";
const RELEASE_STATUS_COMMAND = "bash scripts/dock-engine.sh release status";

function readReleaseInfo(health: WorkspaceRelayHealth): LocalDockReleaseInfo | null {
  const raw = (health as WorkspaceRelayHealth & { release_info?: unknown }).release_info;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.current_release !== "string" || !candidate.current_release.trim()) {
    return null;
  }
  return {
    current_release: candidate.current_release,
    previous_release:
      typeof candidate.previous_release === "string" ? candidate.previous_release : undefined,
    commit: typeof candidate.commit === "string" ? candidate.commit : undefined,
    active_sandboxes: Array.isArray(candidate.active_sandboxes)
      ? candidate.active_sandboxes.filter((item): item is string => typeof item === "string")
      : undefined,
  };
}

function buildHealthDiagnosticsSnapshot(health: WorkspaceRelayHealth): string {
  const { summary, runtimes, directory_locks: locks } = health;
  const lines: string[] = [
    "Dock Relay Health Diagnostics",
    `Summary: runtimes=${summary.online_runtimes}/${summary.total_runtimes} online, active_tasks=${summary.active_tasks}, waiting_directory_tasks=${summary.waiting_directory_tasks}, orphaned_relays=${summary.orphaned_relays}, pending_b2_decisions=${summary.pending_b2_decisions}`,
    `Runtimes (${runtimes.length}):`,
  ];

  if (runtimes.length === 0) {
    lines.push("  - none");
  } else {
    for (const rt of runtimes) {
      const versionRaw = rt.cli_version.trim();
      const version = versionRaw ? `v${versionRaw.replace(/^v/, "")}` : "missing";
      const compat = checkQuickCreateCliVersion(rt.cli_version).state;
      lines.push(
        `  - ${sanitizeDiagText(rt.name, "unnamed")} | provider=${sanitizeDiagText(rt.provider, "unknown")} | status=${rt.status} | cli_version=${version} | compat=${compat} | active_tasks=${rt.active_task_count}`,
      );
    }
  }

  lines.push(`Directory Locks (${locks.length}):`);
  if (locks.length === 0) {
    lines.push("  - none");
  } else {
    for (const lock of locks) {
      const holder = lock.restricted
        ? "restricted"
        : sanitizeDiagText(lock.holder_issue_identifier, "none");
      const holderStatus = lock.restricted
        ? "restricted"
        : sanitizeDiagText(lock.holder_task_status, "none");
      const waitingCount = Math.max(
        lock.waiting_issue_identifiers.length,
        lock.waiting_issue_ids.length,
      );
      const waitingList =
        lock.waiting_issue_identifiers.length > 0
          ? lock.waiting_issue_identifiers
              .map((ident) => sanitizeDiagText(ident, "unknown"))
              .join(", ")
          : "none";
      lines.push(
        `  - ${sanitizeDiagText(lock.label, "unnamed")} | mode=${lock.execution_mode} | restricted=${lock.restricted ? "true" : "false"} | holder=${holder} | holder_status=${holderStatus} | waiting=${waitingCount} [${waitingList}]`,
      );
    }
  }

  return lines.join("\n");
}

function getHealthCopy(isZh: boolean) {
  return {
    copyDiag: isZh ? "复制健康诊断" : "Copy Diagnostics",
    copied: isZh ? "已复制" : "Copied",
    clipboardUnavailable: isZh
      ? "当前环境不支持剪贴板复制"
      : "Clipboard is unavailable in this environment",
    copySuccess: isZh ? "已复制健康诊断快照" : "Health diagnostics copied",
    copyFailed: (detail: string) =>
      isZh
        ? `复制健康诊断失败${detail}`
        : `Failed to copy health diagnostics${detail}`,
    cliCompatibleTitle: (min: string) =>
      isZh
        ? `CLI 版本兼容（最低 v${min}）`
        : `CLI compatible (min v${min})`,
    cliUpgradeTitle: (min: string) =>
      isZh
        ? `需升级守护进程至最低 v${min}`
        : `Upgrade daemon to at least v${min}`,
    cliMissingLabel: isZh ? "缺少版本·需升级" : "Missing · upgrade",
    cliTooOldLabel: isZh ? "需升级守护进程" : "Upgrade daemon",
    runtimeQuota: (active: number, cap: number) =>
      isZh ? `${active} / ${cap} 活跃` : `${active} / ${cap} active`,
    runtimeUnlimited: isZh ? "无上限" : "no cap",
    daemonCap: (cap: number) =>
      isZh ? `守护上限 ${cap}` : `daemon cap ${cap}`,
    daemonCapTitle: (cap: number) =>
      isZh
        ? `守护进程全局并发上限：${cap}`
        : `Daemon global concurrency limit: ${cap}`,
    rateLimitRejected: isZh ? "已限流" : "Rate limited",
    rateLimitWarning: isZh ? "接近限流" : "Near limit",
    rateLimitResetTitle: (resetsAt: string) =>
      isZh ? `预计重置时间：${resetsAt}` : `Resets at: ${resetsAt}`,
    releaseSection: isZh ? "本地发行版与沙箱" : "Local Release & Sandboxes",
    releaseCurrent: isZh ? "当前版本" : "Current",
    releasePrevious: isZh ? "上一版本" : "Previous",
    releaseNone: isZh ? "无" : "none",
    releaseSandboxes: (count: number) =>
      isZh ? `活跃沙箱 (${count})` : `Active Sandboxes (${count})`,
    releaseNoSandboxes: isZh ? "无活跃沙箱" : "No active sandboxes",
    copyRollback: isZh ? "复制回滚命令" : "Copy rollback",
    copyRollbackTitle: isZh
      ? "复制发行版回滚命令"
      : "Copy release rollback command",
    copyRollbackSuccess: isZh
      ? "已复制回滚命令"
      : "Rollback command copied",
    copyRollbackFailed: (detail: string) =>
      isZh
        ? `复制回滚命令失败${detail}`
        : `Failed to copy rollback command${detail}`,
    copyStatus: isZh ? "复制状态命令" : "Copy status",
    copyStatusTitle: isZh
      ? "复制发行版状态命令"
      : "Copy release status command",
    copyStatusSuccess: isZh
      ? "已复制状态命令"
      : "Status command copied",
    copyStatusFailed: (detail: string) =>
      isZh
        ? `复制状态命令失败${detail}`
        : `Failed to copy status command${detail}`,
  };
}

/**
 * Compact, collapsible Dock runtime & directory-lock health panel inside the
 * relay overview dialog. All paths and restricted holders arrive pre-redacted
 * from the server; this panel is strictly read-only.
 */
export function RelayHealthPanel({
  health,
  defaultExpanded = false,
}: {
  health: WorkspaceRelayHealth;
  defaultExpanded?: boolean;
}) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const copy = getHealthCopy(isZh);
  const timeAgo = useTimeAgo();
  const paths = useWorkspacePaths();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copiedKey, setCopiedKey] = useState<"diag" | "rollback" | "status" | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { summary, runtimes, directory_locks: locks } = health;
  const releaseInfo = readReleaseInfo(health);
  const dotClass = healthDotClass(health);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const copyText = async (
    text: string,
    key: "diag" | "rollback" | "status",
    successMessage: string,
    failedMessage: (detail: string) => string,
  ) => {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard || typeof clipboard.writeText !== "function") {
      toast.error(copy.clipboardUnavailable);
      return;
    }

    try {
      await clipboard.writeText(text);
      setCopiedKey(key);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
        copiedTimerRef.current = null;
      }, 2000);
      toast.success(successMessage);
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
      toast.error(failedMessage(detail));
    }
  };

  const handleCopyDiagnostics = () =>
    copyText(
      buildHealthDiagnosticsSnapshot(health),
      "diag",
      copy.copySuccess,
      copy.copyFailed,
    );

  const handleCopyRollback = () =>
    copyText(
      RELEASE_ROLLBACK_COMMAND,
      "rollback",
      copy.copyRollbackSuccess,
      copy.copyRollbackFailed,
    );

  const handleCopyStatus = () =>
    copyText(
      RELEASE_STATUS_COMMAND,
      "status",
      copy.copyStatusSuccess,
      copy.copyStatusFailed,
    );

  return (
    <section
      className="min-w-0 rounded-md border bg-background/60"
      data-testid="relay-health-panel"
    >
      <div className="flex min-w-0 items-center gap-1 pr-2">
        <button
          type="button"
          aria-expanded={expanded}
          data-testid="relay-health-toggle"
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-caption transition-colors hover:bg-muted/40"
          onClick={() => setExpanded((value) => !value)}
        >
          <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden />
          <Activity className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="shrink-0 font-medium text-foreground">
            {t(($) => $.relay.overview.health.title)}
          </span>

          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 text-muted-foreground">
            <span className="tabular-nums" data-testid="relay-health-runtime-ratio">
              {t(($) => $.relay.overview.health.runtimes_ratio, {
                online: summary.online_runtimes,
                total: summary.total_runtimes,
              })}
            </span>
            <span className="tabular-nums" data-testid="relay-health-active-tasks">
              {t(($) => $.relay.overview.health.active_tasks, {
                count: summary.active_tasks,
              })}
            </span>
            {summary.waiting_directory_tasks > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-1.5 py-0.5 text-warning tabular-nums"
                data-testid="relay-health-waiting-count"
              >
                <Lock className="size-3" aria-hidden />
                {t(($) => $.relay.overview.health.waiting_locks, {
                  count: summary.waiting_directory_tasks,
                })}
              </span>
            )}
            {summary.orphaned_relays > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-1.5 py-0.5 text-destructive tabular-nums"
                data-testid="relay-health-orphan-count"
              >
                <AlertTriangle className="size-3" aria-hidden />
                {t(($) => $.relay.overview.health.orphaned_count, {
                  count: summary.orphaned_relays,
                })}
              </span>
            )}
            {summary.pending_b2_decisions > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-1.5 py-0.5 text-warning tabular-nums"
                data-testid="relay-health-b2-count"
              >
                <Shield className="size-3" aria-hidden />
                {t(($) => $.relay.overview.health.b2_count, {
                  count: summary.pending_b2_decisions,
                })}
              </span>
            )}
          </div>

          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
        </button>

        {/* Sibling to relay-health-toggle to avoid nested buttons and keep copy usable while collapsed. */}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="shrink-0"
          data-testid="relay-health-copy-diag"
          aria-label={copy.copyDiag}
          title={copy.copyDiag}
          onClick={() => {
            void handleCopyDiagnostics();
          }}
        >
          {copiedKey === "diag" ? (
            <Check className="size-3 text-success" aria-hidden />
          ) : (
            <Copy className="size-3" aria-hidden />
          )}
          <span>{copiedKey === "diag" ? copy.copied : copy.copyDiag}</span>
        </Button>
      </div>

      {expanded && (
        <div
          className="min-w-0 space-y-3 border-t px-3 py-2.5 text-caption"
          data-testid="relay-health-details"
        >
          {releaseInfo && (() => {
            const currentRelease = sanitizeDiagText(releaseInfo.current_release, "");
            const commit = sanitizeDiagText(releaseInfo.commit, "");
            const previousRelease = sanitizeDiagText(
              releaseInfo.previous_release,
              copy.releaseNone,
            );
            const activeSandboxes = (releaseInfo.active_sandboxes ?? [])
              .map((name) => sanitizeDiagText(name, ""))
              .filter((name) => name.length > 0);
            return (
              <div
                className="min-w-0 space-y-1.5 rounded border bg-background px-2 py-1.5"
                data-testid="relay-health-release-card"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <h4 className="flex shrink-0 items-center gap-1.5 text-caption font-medium text-muted-foreground">
                    <Shield className="size-3.5" aria-hidden />
                    {copy.releaseSection}
                  </h4>
                  <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="shrink-0"
                      data-testid="relay-health-copy-status"
                      aria-label={copy.copyStatusTitle}
                      title={copy.copyStatusTitle}
                      onClick={() => {
                        void handleCopyStatus();
                      }}
                    >
                      {copiedKey === "status" ? (
                        <Check className="size-3 text-success" aria-hidden />
                      ) : (
                        <Copy className="size-3" aria-hidden />
                      )}
                      <span>
                        {copiedKey === "status" ? copy.copied : copy.copyStatus}
                      </span>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="shrink-0"
                      data-testid="relay-health-copy-rollback"
                      aria-label={copy.copyRollbackTitle}
                      title={copy.copyRollbackTitle}
                      onClick={() => {
                        void handleCopyRollback();
                      }}
                    >
                      {copiedKey === "rollback" ? (
                        <Check className="size-3 text-success" aria-hidden />
                      ) : (
                        <Copy className="size-3" aria-hidden />
                      )}
                      <span>
                        {copiedKey === "rollback" ? copy.copied : copy.copyRollback}
                      </span>
                    </Button>
                  </div>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                  <span>{copy.releaseCurrent}:</span>
                  <span
                    className="inline-flex min-w-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-foreground"
                    data-testid="relay-health-current-release"
                  >
                    <span className="truncate">{currentRelease}</span>
                    {commit && (
                      <span
                        className="shrink-0 text-muted-foreground"
                        data-testid="relay-health-release-commit"
                      >
                        {commit}
                      </span>
                    )}
                  </span>
                  <span>{copy.releasePrevious}:</span>
                  <span
                    className="min-w-0 truncate font-mono text-foreground"
                    data-testid="relay-health-previous-release"
                  >
                    {previousRelease}
                  </span>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground">
                  <span
                    className="tabular-nums"
                    data-testid="relay-health-sandbox-count"
                  >
                    {copy.releaseSandboxes(activeSandboxes.length)}:
                  </span>
                  {activeSandboxes.length === 0 ? (
                    <span data-testid="relay-health-sandboxes-empty">
                      {copy.releaseNoSandboxes}
                    </span>
                  ) : (
                    activeSandboxes.map((name, idx) => (
                      <span
                        key={`${name}-${idx}`}
                        className="min-w-0 truncate rounded border px-1.5 py-0.5 font-mono text-foreground"
                        data-testid="relay-health-sandbox-item"
                      >
                        {name}
                      </span>
                    ))
                  )}
                </div>
              </div>
            );
          })()}

          <div className="min-w-0 space-y-1.5" data-testid="relay-health-runtimes">
            <h4 className="flex items-center gap-1.5 text-caption font-medium text-muted-foreground">
              <Server className="size-3.5" aria-hidden />
              {t(($) => $.relay.overview.health.runtimes_section)}
            </h4>
            {runtimes.length === 0 ? (
              <p className="text-muted-foreground">
                {t(($) => $.relay.overview.health.empty_runtimes)}
              </p>
            ) : (
              <div className="space-y-1">
                {runtimes.map((rt) => {
                  const online = rt.status === "online";
                  const cliCheck = online
                    ? checkQuickCreateCliVersion(rt.cli_version)
                    : null;
                  return (
                    <div
                      key={rt.id}
                      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded border bg-background px-2 py-1.5"
                      data-relay-health-runtime={rt.id}
                    >
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${
                          online ? "bg-success" : "bg-muted-foreground/50"
                        }`}
                        aria-hidden
                      />
                      <span className="min-w-0 truncate font-medium text-foreground">
                        {rt.name}
                      </span>
                      {rt.provider && (
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-caption text-muted-foreground">
                          {rt.provider}
                        </span>
                      )}
                      <span className="shrink-0 font-mono text-muted-foreground">
                        {rt.cli_version ? `v${rt.cli_version.replace(/^v/, "")}` : "—"}
                      </span>
                      {cliCheck &&
                        (cliCheck.state === "ok" ? (
                          <span
                            className="inline-flex shrink-0 items-center gap-0.5 rounded bg-success/15 px-1.5 py-0.5 text-success"
                            data-testid={`relay-health-cli-badge-${rt.id}`}
                            data-cli-state="ok"
                            title={copy.cliCompatibleTitle(cliCheck.min)}
                          >
                            <Check className="size-3" aria-hidden />
                            <span className="sr-only">{"✓"}</span>
                          </span>
                        ) : (
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 text-warning"
                            data-testid={`relay-health-cli-badge-${rt.id}`}
                            data-cli-state={cliCheck.state}
                            title={copy.cliUpgradeTitle(cliCheck.min)}
                          >
                            <AlertTriangle className="size-3" aria-hidden />
                            {cliCheck.state === "missing"
                              ? copy.cliMissingLabel
                              : copy.cliTooOldLabel}
                          </span>
                        ))}
                      {rt.rate_limit_status &&
                        rt.rate_limit_status !== "allowed" &&
                        (() => {
                          const rejected = rt.rate_limit_status === "rejected";
                          const warning = rt.rate_limit_status === "warning";
                          const label = rejected
                            ? copy.rateLimitRejected
                            : warning
                              ? copy.rateLimitWarning
                              : rt.rate_limit_status;
                          const pct =
                            typeof rt.rate_limit_used_percent === "number" &&
                            Number.isFinite(rt.rate_limit_used_percent)
                              ? ` ${Math.round(rt.rate_limit_used_percent)}%`
                              : "";
                          const tone = rejected
                            ? "bg-destructive/15 text-destructive"
                            : warning
                              ? "bg-warning/15 text-warning"
                              : "bg-muted text-muted-foreground";
                          return (
                            <span
                              className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 tabular-nums ${tone}`}
                              data-testid={`relay-health-rate-limit-${rt.id}`}
                              data-rate-limit-status={rt.rate_limit_status}
                              title={
                                rt.rate_limit_resets_at
                                  ? copy.rateLimitResetTitle(rt.rate_limit_resets_at)
                                  : undefined
                              }
                            >
                              {rejected || warning ? (
                                <AlertTriangle className="size-3" aria-hidden />
                              ) : null}
                              {`${label}${pct}`}
                            </span>
                          );
                        })()}
                      <span
                        className="ml-auto shrink-0 tabular-nums text-muted-foreground"
                        data-testid={`relay-health-runtime-quota-${rt.id}`}
                      >
                        {typeof rt.max_concurrent_tasks === "number" &&
                        rt.max_concurrent_tasks > 0
                          ? copy.runtimeQuota(
                              rt.active_task_count,
                              rt.max_concurrent_tasks,
                            )
                          : `${t(($) => $.relay.overview.health.active_tasks, {
                              count: rt.active_task_count,
                            })} (${copy.runtimeUnlimited})`}
                      </span>
                      {typeof rt.daemon_max_concurrent_tasks === "number" &&
                        rt.daemon_max_concurrent_tasks > 0 && (
                          <span
                            className="shrink-0 rounded bg-muted px-1.5 py-0.5 tabular-nums text-muted-foreground"
                            data-testid={`relay-health-daemon-cap-${rt.id}`}
                            title={copy.daemonCapTitle(rt.daemon_max_concurrent_tasks)}
                          >
                            {copy.daemonCap(rt.daemon_max_concurrent_tasks)}
                          </span>
                        )}
                      <span className="shrink-0 text-muted-foreground">
                        {rt.last_seen_at
                          ? timeAgo(rt.last_seen_at)
                          : t(($) => $.relay.overview.health.never_seen)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="min-w-0 space-y-1.5" data-testid="relay-health-locks">
            <h4 className="flex items-center gap-1.5 text-caption font-medium text-muted-foreground">
              <Lock className="size-3.5" aria-hidden />
              {t(($) => $.relay.overview.health.locks_section)}
            </h4>
            {locks.length === 0 ? (
              <p className="text-muted-foreground">
                {t(($) => $.relay.overview.health.empty_locks)}
              </p>
            ) : (
              <div className="space-y-1.5">
                {locks.map((lock) => (
                  <div
                    key={lock.lock_key}
                    className="min-w-0 space-y-1 rounded border bg-background px-2 py-1.5"
                    data-relay-health-lock={lock.lock_key}
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 truncate font-mono font-medium text-foreground">
                        {lock.label}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
                        {lock.execution_mode}
                      </span>
                      {lock.restricted && (
                        <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-warning">
                          {t(($) => $.relay.overview.health.restricted_badge)}
                        </span>
                      )}
                      {lock.runtime_name && (
                        <span className="ml-auto shrink-0 truncate text-muted-foreground">
                          {lock.runtime_name}
                        </span>
                      )}
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                      <span>{t(($) => $.relay.overview.health.holder_label)}:</span>
                      {lock.holder_issue_id && lock.holder_issue_identifier ? (
                        <AppLink
                          href={paths.issueDetail(
                            issueRouteRef({
                              id: lock.holder_issue_id,
                              identifier: lock.holder_issue_identifier,
                            }),
                          )}
                          className="font-mono text-foreground hover:underline"
                        >
                          {lock.holder_issue_identifier}
                        </AppLink>
                      ) : lock.restricted ? (
                        <span>{t(($) => $.relay.overview.health.restricted_holder)}</span>
                      ) : (
                        <span>{t(($) => $.relay.overview.health.no_holder)}</span>
                      )}
                      {lock.holder_task_status && (
                        <span className="rounded bg-muted px-1 py-0.5 font-mono">
                          {lock.holder_task_status}
                        </span>
                      )}
                    </div>
                    {lock.waiting_issue_identifiers.length > 0 && (
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground">
                        <span>{t(($) => $.relay.overview.health.queue_label)}:</span>
                        {lock.waiting_issue_identifiers.map((ident, idx) => {
                          const issueId = lock.waiting_issue_ids[idx];
                          if (!issueId) {
                            return (
                              <span
                                key={`${lock.lock_key}-${ident}-${idx}`}
                                className="rounded border px-1.5 py-0.5 font-mono text-foreground"
                              >
                                {ident}
                              </span>
                            );
                          }
                          return (
                            <AppLink
                              key={`${lock.lock_key}-${issueId}-${idx}`}
                              href={paths.issueDetail(
                                issueRouteRef({ id: issueId, identifier: ident }),
                              )}
                              className="rounded border px-1.5 py-0.5 font-mono text-foreground hover:bg-muted/50 hover:underline"
                            >
                              {ident}
                            </AppLink>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
