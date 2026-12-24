"use client";

import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ShieldCheck,
} from "@multica/ui/icons";
import { useQuery } from "@tanstack/react-query";
import { runtimeFailoverAdvisoryOptions } from "@multica/core/runtimes/queries";
import type {
  RuntimeFailoverAdvisory,
  RuntimeFailoverAdvisoryResponse,
} from "@multica/core/runtimes";
import { Badge } from "@multica/ui/components/ui/badge";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";

export interface RuntimeFailoverCardProps {
  workspaceId: string;
}

export function RuntimeFailoverCard({ workspaceId }: RuntimeFailoverCardProps) {
  const { data, isLoading, isError } = useQuery(
    runtimeFailoverAdvisoryOptions(workspaceId),
  );

  if (isLoading || isError || !data) {
    return null;
  }

  return <RuntimeFailoverCardView data={data} />;
}

export function RuntimeFailoverCardView({
  data,
}: {
  data: RuntimeFailoverAdvisoryResponse;
}) {
  const { t } = useT("runtimes");

  if (data.total_runtimes === 0 && data.advisories.length === 0) {
    return null;
  }

  const hasAlerts = data.advisories.length > 0;
  const hasOffline = data.advisories.some(
    (item) => item.reason === "runtime_offline",
  );

  return (
    <section
      aria-label={t(($) => $.failover.title)}
      className={cn(
        "rounded-xl border bg-card px-4 py-3.5",
        hasAlerts
          ? hasOffline
            ? "border-destructive/30"
            : "border-warning/40"
          : "border-success/30",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {hasAlerts ? (
            <AlertTriangle
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0",
                hasOffline ? "text-destructive" : "text-warning",
              )}
            />
          ) : (
            <CheckCircle2
              aria-hidden="true"
              className="size-4 shrink-0 text-success"
            />
          )}
          <h2 className="truncate text-label font-medium text-foreground">
            {t(($) => $.failover.title)}
          </h2>
        </div>

        <Badge
          variant="secondary"
          className={cn(
            "shrink-0 gap-1",
            hasAlerts
              ? hasOffline
                ? "bg-destructive/10 text-destructive"
                : "bg-warning/10 text-warning"
              : "bg-success/10 text-success",
          )}
        >
          {hasAlerts
            ? t(($) => $.failover.status_alerts, {
                count: data.advisories.length,
              })
            : t(($) => $.failover.status_healthy)}
        </Badge>
      </div>

      {hasAlerts ? (
        <div className="mt-3 space-y-2">
          <ul className="space-y-2">
            {data.advisories.map((advisory) => (
              <FailoverAdvisoryRow
                key={advisory.runtime_id}
                advisory={advisory}
              />
            ))}
          </ul>

          <div className="flex items-start gap-2 pt-1 text-caption text-muted-foreground">
            <ShieldCheck
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0 text-success"
            />
            <span>{t(($) => $.failover.safety_note)}</span>
          </div>
        </div>
      ) : (
        <p className="mt-1.5 text-caption text-muted-foreground">
          {t(($) => $.failover.summary_healthy, {
            online: data.online_runtimes,
            total: data.total_runtimes,
            threshold: data.threshold,
          })}
        </p>
      )}
    </section>
  );
}

function FailoverAdvisoryRow({
  advisory,
}: {
  advisory: RuntimeFailoverAdvisory;
}) {
  const { t } = useT("runtimes");
  const isOffline = advisory.reason === "runtime_offline";

  return (
    <li className="flex flex-col gap-2 rounded-lg border bg-muted/30 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="truncate text-body font-medium text-foreground">
          {advisory.runtime_name || advisory.runtime_id}
        </span>
        {advisory.provider && (
          <Badge variant="outline" className="shrink-0">
            {advisory.provider}
          </Badge>
        )}
        <Badge
          variant="secondary"
          className={cn(
            "shrink-0",
            isOffline
              ? "bg-destructive/10 text-destructive"
              : "bg-warning/10 text-warning",
          )}
        >
          {isOffline
            ? t(($) => $.failover.reason_offline)
            : t(($) => $.failover.reason_consecutive_failures, {
                count: advisory.consecutive_failures,
              })}
        </Badge>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-caption">
        {advisory.recommended ? (
          <>
            <ArrowRight
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span className="text-muted-foreground">
              {t(($) => $.failover.recommended_label)}
            </span>
            <span className="truncate font-medium text-foreground">
              {advisory.recommended.name || advisory.recommended.id}
            </span>
            <Badge
              variant="secondary"
              className={cn(
                "shrink-0",
                advisory.recommended.same_provider
                  ? "bg-success/10 text-success"
                  : "bg-muted text-muted-foreground",
              )}
            >
              {advisory.recommended.same_provider
                ? t(($) => $.failover.same_provider)
                : t(($) => $.failover.cross_provider)}
            </Badge>
          </>
        ) : (
          <span className="text-muted-foreground">
            {t(($) => $.failover.no_backup)}
          </span>
        )}
      </div>
    </li>
  );
}
