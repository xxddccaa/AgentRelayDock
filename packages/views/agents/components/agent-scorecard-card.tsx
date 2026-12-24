"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Gauge, RotateCcw } from "@multica/ui/icons";
import { api } from "@multica/core/api";
import type { Agent, AgentScorecardResponse } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@multica/ui/components/ui/card";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { useT } from "../../i18n";
import { formatDurationMs } from "./tabs/activity-tab";

const COST_USD_TICKS_PER_USD = 10_000_000_000;

export function agentScorecardQueryKey(wsId: string, agentId: string) {
  return ["agents", wsId, "scorecard", agentId] as const;
}

export function formatScorecardPercent(rate: number): string {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(rate) ? rate : 0));
  return `${Math.round(clamped * 100)}%`;
}

export function formatScorecardCostUsd(ticks: number): string {
  if (!Number.isFinite(ticks) || ticks <= 0) return "$0.00";
  const usd = ticks / COST_USD_TICKS_PER_USD;
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

export function formatScorecardTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function isEmptyScorecard(s: AgentScorecardResponse): boolean {
  return (
    s.total_tasks === 0 &&
    s.relay_coder_runs === 0 &&
    s.relay_reviewer_runs === 0 &&
    s.lead_b1_decisions === 0 &&
    s.total_input_tokens === 0 &&
    s.total_output_tokens === 0 &&
    s.total_cache_read_tokens === 0 &&
    s.total_cost_usd_ticks === 0
  );
}

interface MetricCellProps {
  label: string;
  value: string;
  sub?: string;
}

function MetricCell({ label, value, sub }: MetricCellProps) {
  return (
    <div className="min-w-0 rounded-md bg-muted/40 px-3 py-2.5">
      <div className="truncate text-caption text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-title-sm font-medium tabular-nums text-foreground">
        {value}
      </div>
      {sub ? (
        <div className="mt-0.5 truncate text-caption tabular-nums text-muted-foreground">
          {sub}
        </div>
      ) : null}
    </div>
  );
}

export interface AgentScorecardCardProps {
  agent: Agent;
  wsId: string;
}

export function AgentScorecardCard({ agent, wsId }: AgentScorecardCardProps) {
  const { t } = useT("agents");
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: agentScorecardQueryKey(wsId, agent.id),
    queryFn: () => api.getAgentScorecard(agent.id),
    enabled: !!wsId && !!agent.id,
    staleTime: 30_000,
  });

  return (
    <Card className="gap-3 py-4" data-testid="agent-scorecard-card">
      <CardHeader className="px-4">
        <CardTitle className="flex items-center gap-1.5 text-body font-medium">
          <Gauge className="size-4 text-muted-foreground" aria-hidden="true" />
          <span>{t(($) => $.scorecard.title)}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4">
        {isLoading ? (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            {Array.from({ length: 6 }).map((_, idx) => (
              <Skeleton key={idx} className="h-16 w-full rounded-md" />
            ))}
          </div>
        ) : isError || !data ? (
          <div className="flex items-center justify-between gap-3 rounded-md bg-muted/40 px-3 py-2.5 text-caption text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
              {t(($) => $.scorecard.load_failed)}
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void refetch()}
            >
              <RotateCcw className="size-3" />
              {t(($) => $.scorecard.retry)}
            </Button>
          </div>
        ) : isEmptyScorecard(data) ? (
          <p className="rounded-md bg-muted/40 px-3 py-3 text-caption text-muted-foreground">
            {t(($) => $.scorecard.empty)}
          </p>
        ) : (
          <ScorecardBody scorecard={data} />
        )}
      </CardContent>
    </Card>
  );
}

function ScorecardBody({ scorecard }: { scorecard: AgentScorecardResponse }) {
  const { t } = useT("agents");
  const decidedTasks = scorecard.completed_tasks + scorecard.failed_tasks;
  // avg_approved_rounds is > 0 iff at least one coder relay run was approved.
  const hasApprovedCoderRun =
    scorecard.avg_approved_rounds > 0 || scorecard.relay_first_pass_runs > 0;
  const b1OverrideRate =
    scorecard.lead_b1_decisions > 0
      ? scorecard.lead_b1_overridden / scorecard.lead_b1_decisions
      : 0;
  const hasUsage =
    scorecard.total_cost_usd_ticks > 0 ||
    scorecard.total_input_tokens > 0 ||
    scorecard.total_output_tokens > 0 ||
    scorecard.total_cache_read_tokens > 0;

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        <MetricCell
          label={t(($) => $.scorecard.metrics.success_rate)}
          value={
            decidedTasks > 0
              ? formatScorecardPercent(scorecard.success_rate)
              : "—"
          }
          sub={
            decidedTasks > 0
              ? t(($) => $.scorecard.sub.tasks_decided, {
                  completed: scorecard.completed_tasks,
                  failed: scorecard.failed_tasks,
                })
              : t(($) => $.scorecard.sub.tasks_total, {
                  count: scorecard.total_tasks,
                })
          }
        />
        <MetricCell
          label={t(($) => $.scorecard.metrics.first_pass_rate)}
          value={
            hasApprovedCoderRun
              ? formatScorecardPercent(scorecard.relay_first_pass_rate)
              : "—"
          }
          sub={
            scorecard.relay_coder_runs > 0
              ? t(($) => $.scorecard.sub.first_pass_count, {
                  firstPass: scorecard.relay_first_pass_runs,
                  runs: scorecard.relay_coder_runs,
                })
              : undefined
          }
        />
        <MetricCell
          label={t(($) => $.scorecard.metrics.avg_rounds)}
          value={
            hasApprovedCoderRun
              ? scorecard.avg_approved_rounds.toFixed(1)
              : "—"
          }
          sub={
            scorecard.relay_coder_runs > 0
              ? t(($) => $.scorecard.sub.coder_runs, {
                  count: scorecard.relay_coder_runs,
                })
              : undefined
          }
        />
        <MetricCell
          label={t(($) => $.scorecard.metrics.revisions_caught)}
          value={
            scorecard.relay_reviewer_runs > 0
              ? String(scorecard.reviewer_revisions_caught)
              : "—"
          }
          sub={
            scorecard.relay_reviewer_runs > 0
              ? t(($) => $.scorecard.sub.reviewer_runs, {
                  count: scorecard.relay_reviewer_runs,
                })
              : undefined
          }
        />
        <MetricCell
          label={t(($) => $.scorecard.metrics.b1_override_rate)}
          value={
            scorecard.lead_b1_decisions > 0
              ? formatScorecardPercent(b1OverrideRate)
              : "—"
          }
          sub={
            scorecard.lead_b1_decisions > 0
              ? t(($) => $.scorecard.sub.b1_count, {
                  overridden: scorecard.lead_b1_overridden,
                  decisions: scorecard.lead_b1_decisions,
                })
              : t(($) => $.scorecard.sub.no_decisions)
          }
        />
        <MetricCell
          label={t(($) => $.scorecard.metrics.avg_duration)}
          value={
            scorecard.avg_duration_seconds > 0
              ? formatDurationMs(scorecard.avg_duration_seconds * 1000)
              : "—"
          }
          sub={
            scorecard.total_tasks > 0
              ? t(($) => $.scorecard.sub.tasks_total, {
                  count: scorecard.total_tasks,
                })
              : undefined
          }
        />
      </div>

      {hasUsage ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-caption tabular-nums text-muted-foreground">
          <span>
            {t(($) => $.scorecard.footer.total_cost)}{" "}
            <span className="font-medium text-foreground">
              {formatScorecardCostUsd(scorecard.total_cost_usd_ticks)}
            </span>
          </span>
          <span>
            {t(($) => $.scorecard.footer.tokens_in)}{" "}
            <span className="text-foreground">
              {formatScorecardTokens(scorecard.total_input_tokens)}
            </span>
          </span>
          <span>
            {t(($) => $.scorecard.footer.tokens_out)}{" "}
            <span className="text-foreground">
              {formatScorecardTokens(scorecard.total_output_tokens)}
            </span>
          </span>
          <span>
            {t(($) => $.scorecard.footer.tokens_cache)}{" "}
            <span className="text-foreground">
              {formatScorecardTokens(scorecard.total_cache_read_tokens)}
            </span>
          </span>
        </div>
      ) : null}
    </div>
  );
}
