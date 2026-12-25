"use client";

import { useContext, useMemo, useState } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Coins } from "@multica/ui/icons";
import type {
  AgentTask,
  IssueUsageSummary,
  RelayRun,
  Workspace,
} from "@multica/core/types";
import { issueUsageOptions } from "@multica/core/issues/queries";
import { workspaceListOptions } from "@multica/core/workspace/queries";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";
import {
  estimateCost,
  formatTokens,
  formatUsd,
  isModelPriced,
  type Priceable,
} from "../../runtimes/utils";
import { buildRelayRoundBreakdown, type RelayRoundRole } from "./issue-relay-meta";

const COST_USD_TICKS_PER_USD = 10_000_000_000;

interface ModelRate {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// Mirrors server/internal/metrics/pricing.go for models not yet listed in
// packages/views/runtimes/utils.ts MODEL_PRICING.
const FALLBACK_MODEL_PRICING: Readonly<Record<string, ModelRate>> = {
  "gemini-helium": {
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    cacheWrite: 1.5,
  },
};

export type BudgetTone = "normal" | "warning" | "danger";

export interface IssueCostSummary {
  hasData: boolean;
  totalCostUsd: number;
  authoritativeCostUsd: number;
  estimatedCostUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  hasFallbackEstimate: boolean;
}

export interface IssueRelayCostRow {
  taskId: string;
  index: number;
  roleKey: RelayRoundRole | "other";
  roleFallback: string | null;
  modelsLabel: string;
  tokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheTokens: number | null;
  costUsd: number | null;
  barWidthPercent: number;
  isPeak: boolean;
}

export interface IssueRelayCostMeterProps {
  issueId: string;
  wsId?: string;
  tasks?: readonly AgentTask[];
  run?: RelayRun;
  usage?: IssueUsageSummary | null;
  maxCostUsd?: number | null;
  defaultExpanded?: boolean;
  className?: string;
}

type RunContext = Pick<
  RelayRun,
  "coder_agent_id" | "reviewer_agent_id" | "lead_agent_id" | "active_task_id" | "created_at" | "stage"
>;

function normalizeFallbackModelKey(model: string): string {
  let id = model.trim().toLowerCase();
  if (!id) return "";
  for (;;) {
    const slash = id.indexOf("/");
    const colon = id.indexOf(":");
    const sep = slash === -1 ? colon : colon === -1 ? slash : Math.min(slash, colon);
    if (sep <= 0 || !/^[a-z][a-z0-9_-]*$/i.test(id.slice(0, sep))) break;
    id = id.slice(sep + 1);
  }
  id = id.replace(/\[[^\]]+\]$/, "");
  id = id.replace(/-(?:20\d{2}-\d{2}-\d{2}|20\d{6}|latest)$/, "");
  const displayMatch = /^gemini\s+(helium)(?:\s+\((?:minimal|low|medium|high|xhigh|extra)\))?$/i.exec(id);
  if (displayMatch) return `gemini-${displayMatch[1]!.toLowerCase()}`;
  const slugMatch = /^(gemini-helium)(?:-(?:minimal|low|medium|high|xhigh|extra))?$/i.exec(id);
  if (slugMatch) return slugMatch[1]!.toLowerCase();
  return id;
}

function uncostedSliceTokens(slice: Priceable, authoritativeUsd: number) {
  if (slice.uncosted_input_tokens === undefined) {
    if (authoritativeUsd > 0) {
      return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    }
    return {
      input: slice.input_tokens,
      output: slice.output_tokens,
      cacheRead: slice.cache_read_tokens,
      cacheWrite: slice.cache_write_tokens,
    };
  }
  return {
    input: slice.uncosted_input_tokens,
    output: slice.uncosted_output_tokens ?? 0,
    cacheRead: slice.uncosted_cache_read_tokens ?? 0,
    cacheWrite: slice.uncosted_cache_write_tokens ?? 0,
  };
}

function estimateSliceBreakdown(slice: Priceable): {
  authoritativeUsd: number;
  estimatedUsd: number;
  usedFallback: boolean;
} {
  const authoritativeUsd = (slice.cost_usd_ticks ?? 0) / COST_USD_TICKS_PER_USD;
  if (slice.model_pricing || isModelPriced(slice.model, slice.provider)) {
    const total = estimateCost(slice);
    return {
      authoritativeUsd,
      estimatedUsd: Math.max(0, total - authoritativeUsd),
      usedFallback: false,
    };
  }
  const fallbackRate = FALLBACK_MODEL_PRICING[normalizeFallbackModelKey(slice.model)];
  if (!fallbackRate) {
    return { authoritativeUsd, estimatedUsd: 0, usedFallback: false };
  }
  const uncosted = uncostedSliceTokens(slice, authoritativeUsd);
  const estimatedUsd =
    (uncosted.input * fallbackRate.input +
      uncosted.output * fallbackRate.output +
      uncosted.cacheRead * fallbackRate.cacheRead +
      uncosted.cacheWrite * fallbackRate.cacheWrite) /
    1_000_000;
  return { authoritativeUsd, estimatedUsd, usedFallback: estimatedUsd > 0 };
}

/**
 * Computes a task's USD spend using the authoritative tick total when present
 * and estimating uncosted tokens via runtimes pricing plus local fallback rates.
 */
export function estimateTaskRoundCost(
  usage: readonly Priceable[] | undefined,
): number | null {
  if (!usage || usage.length === 0) return null;
  let total = 0;
  for (const slice of usage) {
    const part = estimateSliceBreakdown(slice);
    total += part.authoritativeUsd + part.estimatedUsd;
  }
  return total;
}

/** Maps spend against a positive budget limit into normal, warning, or danger. */
export function resolveBudgetTone(costUsd: number, maxCostUsd: number): BudgetTone {
  const ratio = maxCostUsd > 0 ? costUsd / maxCostUsd : 0;
  if (ratio >= 0.9) return "danger";
  if (ratio >= 0.7) return "warning";
  return "normal";
}

/** Safely reads the optional workspace guardrail budget limit. */
export function readMaxCostUsdFromWorkspace(
  workspace: Pick<Workspace, "settings"> | null | undefined,
): number | null {
  const guardrails = workspace?.settings?.relay_guardrails;
  if (!guardrails || typeof guardrails !== "object") return null;
  const raw = (guardrails as { max_cost_usd?: unknown }).max_cost_usd;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
}

function selectRelevantTasks(
  tasks: readonly AgentTask[],
  run?: RunContext,
): { task: AgentTask; roleKey: RelayRoundRole | "other"; roleFallback: string | null }[] {
  if (run) {
    return buildRelayRoundBreakdown(tasks, run).items.map((item) => ({
      task: item.task,
      roleKey: item.role,
      roleFallback: null,
    }));
  }
  return tasks
    .filter((task) => !task.restricted)
    .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .map((task) => ({
      task,
      roleKey: "other" as const,
      roleFallback: task.workflow_step?.trim() || null,
    }));
}

/**
 * Aggregates issue-level authoritative cost with uncosted token estimates from
 * per-task model slices without double-counting provider-priced usage.
 */
export function computeIssueCostSummary(
  usage: IssueUsageSummary | null | undefined,
  tasks: readonly AgentTask[] = [],
  run?: RunContext,
): IssueCostSummary {
  const relevant = selectRelevantTasks(tasks, run);
  let taskAuthUsd = 0;
  let taskEstimatedUsd = 0;
  let taskInput = 0;
  let taskOutput = 0;
  let taskCacheRead = 0;
  let taskCacheWrite = 0;
  let hasTaskSlices = false;
  let hasFallbackEstimate = false;

  for (const { task } of relevant) {
    const slices = task.usage;
    if (!slices || slices.length === 0) continue;
    hasTaskSlices = true;
    for (const slice of slices) {
      taskInput += slice.input_tokens;
      taskOutput += slice.output_tokens;
      taskCacheRead += slice.cache_read_tokens;
      taskCacheWrite += slice.cache_write_tokens;
      const part = estimateSliceBreakdown(slice);
      taskAuthUsd += part.authoritativeUsd;
      taskEstimatedUsd += part.estimatedUsd;
      if (part.usedFallback) hasFallbackEstimate = true;
    }
  }

  const taskTokens = taskInput + taskOutput + taskCacheRead + taskCacheWrite;

  if (!usage) {
    return {
      hasData: hasTaskSlices && (taskTokens > 0 || taskAuthUsd > 0 || taskEstimatedUsd > 0),
      totalCostUsd: taskAuthUsd + taskEstimatedUsd,
      authoritativeCostUsd: taskAuthUsd,
      estimatedCostUsd: taskEstimatedUsd,
      totalTokens: taskTokens,
      inputTokens: taskInput,
      outputTokens: taskOutput,
      cacheReadTokens: taskCacheRead,
      cacheWriteTokens: taskCacheWrite,
      hasFallbackEstimate,
    };
  }

  const usageInput = usage.total_input_tokens ?? 0;
  const usageOutput = usage.total_output_tokens ?? 0;
  const usageCacheRead = usage.total_cache_read_tokens ?? 0;
  const usageCacheWrite = usage.total_cache_write_tokens ?? 0;
  const usageTokens = usageInput + usageOutput + usageCacheRead + usageCacheWrite;
  const usageAuthUsd = (usage.cost_usd_ticks ?? 0) / COST_USD_TICKS_PER_USD;

  const hasExplicitUncosted = usage.uncosted_input_tokens !== undefined;
  const usageUncostedSum = hasExplicitUncosted
    ? (usage.uncosted_input_tokens ?? 0) +
      (usage.uncosted_output_tokens ?? 0) +
      (usage.uncosted_cache_read_tokens ?? 0) +
      (usage.uncosted_cache_write_tokens ?? 0)
    : 0;

  const useTaskTokens = taskTokens > usageTokens;
  const authoritativeCostUsd =
    usage.cost_usd_ticks !== undefined ? Math.max(usageAuthUsd, taskAuthUsd) : taskAuthUsd;
  // Skip task estimates when the aggregate explicitly marks every token as
  // priced, or when an older aggregate carries authoritative cost without a
  // split and none of the task slices report their own authoritative cost.
  const estimatedCostUsd =
    (hasExplicitUncosted && usageUncostedSum === 0 && !useTaskTokens) ||
    (!hasExplicitUncosted && usageAuthUsd > 0 && taskAuthUsd === 0 && !useTaskTokens)
      ? 0
      : taskEstimatedUsd;

  const inputTokens = useTaskTokens ? taskInput : usageInput;
  const outputTokens = useTaskTokens ? taskOutput : usageOutput;
  const cacheReadTokens = useTaskTokens ? taskCacheRead : usageCacheRead;
  const cacheWriteTokens = useTaskTokens ? taskCacheWrite : usageCacheWrite;
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const totalCostUsd = authoritativeCostUsd + estimatedCostUsd;

  return {
    hasData: totalTokens > 0 || totalCostUsd > 0 || hasTaskSlices,
    totalCostUsd,
    authoritativeCostUsd,
    estimatedCostUsd,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    hasFallbackEstimate: hasFallbackEstimate && estimatedCostUsd > 0,
  };
}

/** Builds chronological per-round comparison bars weighted by cost, falling back to tokens. */
export function buildIssueRelayCostRows(
  tasks: readonly AgentTask[],
  run?: RunContext,
): IssueRelayCostRow[] {
  const relevant = selectRelevantTasks(tasks, run);
  const raw = relevant.map(({ task, roleKey, roleFallback }, idx) => {
    const slices = task.usage ?? [];
    const models: string[] = [];
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    for (const slice of slices) {
      input += slice.input_tokens;
      output += slice.output_tokens;
      cacheRead += slice.cache_read_tokens;
      cacheWrite += slice.cache_write_tokens;
      if (slice.model && !models.includes(slice.model)) models.push(slice.model);
    }
    const hasUsage = slices.length > 0;
    const tokens = hasUsage ? input + output + cacheRead + cacheWrite : null;
    const costUsd = hasUsage ? estimateTaskRoundCost(slices) : null;
    return {
      taskId: task.id,
      index: idx + 1,
      roleKey,
      roleFallback,
      modelsLabel: models.length > 0 ? models.join(", ") : "—",
      tokens,
      inputTokens: hasUsage ? input : null,
      outputTokens: hasUsage ? output : null,
      cacheReadTokens: hasUsage ? cacheRead : null,
      cacheWriteTokens: hasUsage ? cacheWrite : null,
      cacheTokens: hasUsage ? cacheRead + cacheWrite : null,
      costUsd,
    };
  });

  const maxCost = raw.reduce((max, row) => Math.max(max, row.costUsd ?? 0), 0);
  const maxTokens = raw.reduce((max, row) => Math.max(max, row.tokens ?? 0), 0);
  const rankByCost = maxCost > 0;
  const maxMetric = rankByCost ? maxCost : maxTokens;

  return raw.map((row) => {
    const metric = rankByCost ? (row.costUsd ?? 0) : (row.tokens ?? 0);
    const barWidthPercent =
      maxMetric > 0 ? Math.max(0, Math.min(100, (metric / maxMetric) * 100)) : 0;
    return {
      ...row,
      barWidthPercent,
      isPeak: maxMetric > 0 && metric === maxMetric,
    };
  });
}

const COST_METER_COPY = {
  zh: {
    regionLabel: "单据费用计量",
    toggleAriaLabel: "展开或收起每轮费用与 Token 对比",
    breakdownTitle: "每轮费用与 Token 对比",
    tokUnit: "tok",
    inLabel: "输入",
    outLabel: "输出",
    cacheLabel: "缓存",
    peakBadge: "最高",
    includesEstimate: "含估算",
    overBudget: "已超预算",
    noData: "—",
    noUsage: "暂无用量",
    emptyRows: "暂无每轮用量明细",
    roles: {
      coding: "编码",
      review: "评审",
      lead: "负责人",
      full_test: "全量测试",
      other: "任务",
    },
  },
  en: {
    regionLabel: "Issue cost meter",
    toggleAriaLabel: "Toggle per-round cost and token breakdown",
    breakdownTitle: "Per-round cost & tokens",
    tokUnit: "tok",
    inLabel: "In",
    outLabel: "Out",
    cacheLabel: "Cache",
    peakBadge: "Peak",
    includesEstimate: "Est.",
    overBudget: "Over budget",
    noData: "—",
    noUsage: "No usage",
    emptyRows: "No per-round usage recorded yet",
    roles: {
      coding: "Coding",
      review: "Review",
      lead: "Lead",
      full_test: "Full Test",
      other: "Task",
    },
  },
} as const;

const BAR_TONE_CLASS: Readonly<Record<BudgetTone, string>> = {
  normal: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
};

function IssueRelayCostMeterView({
  tasks = [],
  run,
  resolvedUsage,
  resolvedMaxCostUsd,
  defaultExpanded = false,
  className,
}: IssueRelayCostMeterProps & {
  resolvedUsage: IssueUsageSummary | null;
  resolvedMaxCostUsd: number | null;
}) {
  const { i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const copy = isZh ? COST_METER_COPY.zh : COST_METER_COPY.en;
  const [open, setOpen] = useState(defaultExpanded);

  const summary = useMemo(
    () => computeIssueCostSummary(resolvedUsage, tasks, run),
    [resolvedUsage, tasks, run],
  );
  const rows = useMemo(() => buildIssueRelayCostRows(tasks, run), [tasks, run]);

  const maxCost =
    typeof resolvedMaxCostUsd === "number" &&
    Number.isFinite(resolvedMaxCostUsd) &&
    resolvedMaxCostUsd > 0
      ? resolvedMaxCostUsd
      : null;
  const hasBudget = maxCost !== null;
  const rawPct = hasBudget ? (summary.totalCostUsd / maxCost) * 100 : 0;
  const budgetWidthPct = hasBudget ? Math.max(0, Math.min(100, rawPct)) : 0;
  const tone: BudgetTone = hasBudget ? resolveBudgetTone(summary.totalCostUsd, maxCost) : "normal";

  const badgeText = hasBudget
    ? `${formatUsd(summary.totalCostUsd)} / ${formatUsd(maxCost)}`
    : summary.hasData
      ? summary.totalTokens > 0
        ? `${formatUsd(summary.totalCostUsd)} · ${formatTokens(summary.totalTokens)} ${copy.tokUnit}`
        : formatUsd(summary.totalCostUsd)
      : copy.noData;

  const summaryLine = summary.hasData
    ? summary.totalTokens > 0
      ? `${formatUsd(summary.totalCostUsd)} · ${formatTokens(summary.totalTokens)} ${copy.tokUnit}`
      : formatUsd(summary.totalCostUsd)
    : copy.noData;

  const budgetPercentText = hasBudget
    ? rawPct > 100
      ? `${Math.round(rawPct)}% · ${copy.overBudget}`
      : `${Math.round(rawPct)}%`
    : null;

  return (
    <div
      data-testid="issue-relay-cost-meter"
      aria-label={copy.regionLabel}
      className={cn("relative flex min-w-0 flex-col", className)}
    >
      <button
        type="button"
        data-testid="issue-relay-cost-meter-toggle"
        aria-expanded={open}
        aria-label={copy.toggleAriaLabel}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border bg-background/70 px-2 font-mono text-caption tabular-nums transition-colors hover:bg-muted/60",
          tone === "danger" && "border-destructive/40 text-destructive",
          tone === "warning" && "border-warning/40 text-warning",
          tone === "normal" && "border-border text-foreground",
        )}
      >
        <Coins aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        <span data-testid="issue-relay-cost-meter-value">{badgeText}</span>
        {hasBudget && (
          <span
            data-testid="issue-relay-cost-meter-bar"
            data-tone={tone}
            aria-hidden
            className="h-1.5 w-14 overflow-hidden rounded-full bg-muted"
          >
            <span
              data-testid="issue-relay-cost-meter-bar-fill"
              data-tone={tone}
              className={cn("block h-full transition-all", BAR_TONE_CLASS[tone])}
              style={{ width: `${budgetWidthPct}%` }}
            />
          </span>
        )}
        {open ? (
          <ChevronDown aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div
          data-testid="issue-relay-cost-breakdown"
          className="absolute right-0 top-full z-20 mt-1.5 max-h-72 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-md border bg-background/95 p-2.5 text-caption shadow-sm sm:w-96"
        >
          <div className="mb-2 flex items-center justify-between gap-2 border-b pb-1.5">
            <span className="min-w-0 truncate font-medium text-foreground">
              {copy.breakdownTitle}
            </span>
            <span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums text-muted-foreground">
              <span>{summaryLine}</span>
              {summary.hasFallbackEstimate && (
                <span className="rounded-sm border px-1 text-micro">{copy.includesEstimate}</span>
              )}
            </span>
          </div>

          {maxCost !== null && budgetPercentText && (
            <div className="mb-2 flex items-center justify-between gap-2 text-micro">
              <span className="font-mono tabular-nums text-muted-foreground">
                {`${formatUsd(summary.totalCostUsd)} / ${formatUsd(maxCost)}`}
              </span>
              <span
                className={cn(
                  "font-mono tabular-nums font-medium",
                  tone === "danger" && "text-destructive",
                  tone === "warning" && "text-warning",
                  tone === "normal" && "text-success",
                )}
              >
                {budgetPercentText}
              </span>
            </div>
          )}

          {rows.length === 0 ? (
            <p className="py-2 text-center text-muted-foreground">{copy.emptyRows}</p>
          ) : (
            <ul className="space-y-2">
              {rows.map((row) => {
                const roleLabel =
                  row.roleKey !== "other"
                    ? copy.roles[row.roleKey]
                    : row.roleFallback ?? `${copy.roles.other} ${row.index}`;
                const costLabel = row.costUsd !== null ? formatUsd(row.costUsd) : copy.noData;
                const roundTag = `#${row.index}`;
                const tokenSummary =
                  row.inputTokens !== null &&
                  row.outputTokens !== null &&
                  row.cacheTokens !== null
                    ? `${copy.inLabel} ${formatTokens(row.inputTokens)} · ${copy.outLabel} ${formatTokens(row.outputTokens)} · ${copy.cacheLabel} ${formatTokens(row.cacheTokens)}`
                    : copy.noUsage;
                return (
                  <li
                    key={row.taskId}
                    data-testid="issue-relay-cost-row"
                    className="space-y-1 rounded-sm border bg-muted/20 px-2 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 font-mono text-muted-foreground">{roundTag}</span>
                      <span className="shrink-0 rounded-sm border bg-background px-1 text-micro font-medium text-foreground">
                        {roleLabel}
                      </span>
                      <span
                        title={row.modelsLabel}
                        className="min-w-0 flex-1 truncate font-mono text-micro text-muted-foreground"
                      >
                        {row.modelsLabel}
                      </span>
                      {row.isPeak && rows.length > 1 && (
                        <span className="shrink-0 rounded-sm bg-warning/15 px-1 text-micro font-medium text-warning">
                          {copy.peakBadge}
                        </span>
                      )}
                      <span className="shrink-0 font-mono tabular-nums font-medium text-foreground">
                        {costLabel}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        data-testid="issue-relay-cost-row-bar"
                        className={cn(
                          "h-full transition-all",
                          row.isPeak && rows.length > 1 ? "bg-warning" : "bg-primary",
                        )}
                        style={{ width: `${row.barWidthPercent}%` }}
                      />
                    </div>
                    <div className="font-mono text-micro tabular-nums text-muted-foreground">
                      {tokenSummary}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function IssueRelayCostMeterWithQueries(props: IssueRelayCostMeterProps) {
  const { issueId, wsId, usage, maxCostUsd } = props;
  const usageQuery = useQuery({
    ...issueUsageOptions(issueId),
    enabled: Boolean(issueId) && usage === undefined,
  });
  const workspacesQuery = useQuery({
    ...workspaceListOptions(),
    enabled: Boolean(wsId) && maxCostUsd === undefined,
  });
  const workspaceMaxCostUsd = useMemo(() => {
    if (!wsId || !Array.isArray(workspacesQuery.data)) return null;
    const workspace = workspacesQuery.data.find((item) => item.id === wsId);
    return readMaxCostUsdFromWorkspace(workspace);
  }, [wsId, workspacesQuery.data]);

  return (
    <IssueRelayCostMeterView
      {...props}
      resolvedUsage={usage !== undefined ? usage : (usageQuery.data ?? null)}
      resolvedMaxCostUsd={maxCostUsd !== undefined ? maxCostUsd : workspaceMaxCostUsd}
    />
  );
}

/**
 * Compact live cost badge and expandable per-round cost/token breakdown bar
 * chart. Safe to render without a QueryClientProvider (falls back to props).
 */
export function IssueRelayCostMeter(props: IssueRelayCostMeterProps) {
  // Some unit tests render IssueRelayPanel without QueryClientProvider; guard
  // query hooks behind a separate child component to respect Rules of Hooks.
  const queryClient = useContext(QueryClientContext);
  if (
    queryClient &&
    (props.usage === undefined || (Boolean(props.wsId) && props.maxCostUsd === undefined))
  ) {
    return <IssueRelayCostMeterWithQueries {...props} />;
  }
  return (
    <IssueRelayCostMeterView
      {...props}
      resolvedUsage={props.usage ?? null}
      resolvedMaxCostUsd={props.maxCostUsd ?? null}
    />
  );
}
