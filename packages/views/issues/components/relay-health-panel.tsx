"use client";

import { useState } from "react";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import type { WorkspaceRelayHealth } from "@multica/core/types";
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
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
  const { t } = useT("issues");
  const timeAgo = useTimeAgo();
  const paths = useWorkspacePaths();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const { summary, runtimes, directory_locks: locks } = health;
  const dotClass = healthDotClass(health);

  return (
    <section
      className="min-w-0 rounded-md border bg-background/60"
      data-testid="relay-health-panel"
    >
      <button
        type="button"
        aria-expanded={expanded}
        data-testid="relay-health-toggle"
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-caption transition-colors hover:bg-muted/40"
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

      {expanded && (
        <div
          className="min-w-0 space-y-3 border-t px-3 py-2.5 text-caption"
          data-testid="relay-health-details"
        >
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
                      <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
                        {t(($) => $.relay.overview.health.active_tasks, {
                          count: rt.active_task_count,
                        })}
                      </span>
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
