"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import type {
  WorkspaceRelayMetrics,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { copyText } from "@multica/ui/lib/clipboard";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  GitBranch,
  GitPullRequest,
  Shield,
  X,
} from "@multica/ui/icons";
import { AppLink } from "../../navigation";
import { useLocale, useT } from "../../i18n";
import { useWorkspaceRelayMetrics } from "../hooks/use-workspace-relays";
import { RelayBoardCleanupBar } from "./relay-board-cleanup-bar";
import {
  buildRelayReleaseNotes,
  type ReleaseNotesFormat,
} from "./relay-release-notes";

export type DigestWindow = "12h" | "24h" | "7d" | "all";

export const DIGEST_WINDOWS: readonly DigestWindow[] = ["12h", "24h", "7d", "all"];

const WINDOW_DURATION_MS: Record<Exclude<DigestWindow, "all">, number> = {
  "12h": 12 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

const WINDOW_SINCE_ROUND_MS = 60_000;

/**
 * Computes a minute-rounded RFC3339 cutoff for windowed metrics queries so
 * re-renders within the same minute share one stable TanStack Query key.
 */
export function computeDigestWindowSince(
  window: DigestWindow,
  now: Date = new Date(),
): string | undefined {
  if (window === "all") return undefined;
  const roundedNowMs = Math.floor(now.getTime() / WINDOW_SINCE_ROUND_MS) * WINDOW_SINCE_ROUND_MS;
  return new Date(roundedNowMs - WINDOW_DURATION_MS[window]).toISOString();
}

export interface RelayDigestData {
  window: DigestWindow;
  filteredRelays: WorkspaceRelaySummary[];
  b2Relays: WorkspaceRelaySummary[];
  approvedRelays: WorkspaceRelaySummary[];
  alertRelays: WorkspaceRelaySummary[];
  failedRelays: WorkspaceRelaySummary[];
  pausedRelays: WorkspaceRelaySummary[];
  approvedCount: number;
  reworkedCount: number;
  pendingB2Count: number;
  pendingDeliveryCount: number;
  failedCount: number;
  pausedCount: number;
}

export interface DigestEfficiencyMetrics {
  avgCostUsdTicks: number | null;
  firstPassApprovedCount: number;
  firstPassRate: number | null;
  avgApprovedRounds: number | null;
  highReworkRelays: WorkspaceRelaySummary[];
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

function sortByUpdatedDesc(relays: readonly WorkspaceRelaySummary[]): WorkspaceRelaySummary[] {
  return [...relays].sort((a, b) => {
    const ta = parseTimestampMs(a.updated_at);
    const tb = parseTimestampMs(b.updated_at);
    if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
    if (Number.isNaN(ta)) return 1;
    if (Number.isNaN(tb)) return -1;
    return tb - ta;
  });
}

function sortByRoundDescThenUpdatedDesc(
  relays: readonly WorkspaceRelaySummary[],
): WorkspaceRelaySummary[] {
  return [...relays].sort((a, b) => {
    if (b.round !== a.round) return b.round - a.round;
    const ta = parseTimestampMs(a.updated_at);
    const tb = parseTimestampMs(b.updated_at);
    if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
    if (Number.isNaN(ta)) return 1;
    if (Number.isNaN(tb)) return -1;
    return tb - ta;
  });
}

function isB2Relay(relay: WorkspaceRelaySummary): boolean {
  return relay.stage === "b2_blocked" || relay.pending_b2_count > 0;
}

function isPendingDelivery(relay: WorkspaceRelaySummary): boolean {
  return relay.stage === "approved" && relay.delivery?.status === "pending_review";
}

function shortCommitSha(sha: string | null | undefined): string {
  const trimmed = sha?.trim() ?? "";
  if (!trimmed) return "";
  return trimmed.slice(0, 7);
}

export function formatDigestTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

export function formatDigestCostUsd(ticks: number): string {
  if (ticks <= 0) return "$0";
  return `$${(ticks / 1e10).toFixed(2)}`;
}

export function filterRelaysByWindow(
  relays: readonly WorkspaceRelaySummary[],
  window: DigestWindow,
  now: Date = new Date(),
): WorkspaceRelaySummary[] {
  if (window === "all") return [...relays];
  const cutoff = now.getTime() - WINDOW_DURATION_MS[window];
  return relays.filter((relay) => {
    const updatedMs = parseTimestampMs(relay.updated_at);
    if (Number.isNaN(updatedMs)) return false;
    return updatedMs >= cutoff;
  });
}

export function computeRelayDigest(
  relays: readonly WorkspaceRelaySummary[],
  window: DigestWindow,
  now: Date = new Date(),
): RelayDigestData {
  const filteredRelays = sortByUpdatedDesc(filterRelaysByWindow(relays, window, now));
  const b2Relays = filteredRelays.filter(isB2Relay);
  const approvedRelays = filteredRelays.filter((relay) => relay.stage === "approved");
  const failedRelays = filteredRelays.filter((relay) => relay.stage === "failed");
  const pausedRelays = filteredRelays.filter((relay) => relay.stage === "paused");
  const alertRelays = [...failedRelays, ...pausedRelays];

  const reworkedCount = filteredRelays.filter((relay) => relay.round > 1).length;
  const pendingB2Count = b2Relays.reduce(
    (sum, relay) => sum + (relay.pending_b2_count > 0 ? relay.pending_b2_count : 1),
    0,
  );
  const pendingDeliveryCount = approvedRelays.filter(isPendingDelivery).length;

  return {
    window,
    filteredRelays,
    b2Relays,
    approvedRelays,
    alertRelays,
    failedRelays,
    pausedRelays,
    approvedCount: approvedRelays.length,
    reworkedCount,
    pendingB2Count,
    pendingDeliveryCount,
    failedCount: failedRelays.length,
    pausedCount: pausedRelays.length,
  };
}

function deliveryStatusText(
  status: string | undefined,
  isZh: boolean,
): string {
  switch (status) {
    case "delivered":
      return isZh ? "已签收" : "Signed off";
    case "pending_review":
      return isZh ? "待签收" : "Awaiting sign-off";
    case "dismissed":
      return isZh ? "已忽略" : "Dismissed";
    default:
      return isZh ? "无交付卡" : "No delivery card";
  }
}

function windowDisplayText(window: DigestWindow, isZh: boolean): string {
  if (isZh) {
    switch (window) {
      case "12h":
        return "近 12 小时";
      case "24h":
        return "近 24 小时";
      case "7d":
        return "近 7 天";
      case "all":
        return "全部";
    }
  }
  switch (window) {
    case "12h":
      return "Last 12h";
    case "24h":
      return "Last 24h";
    case "7d":
      return "Last 7d";
    case "all":
      return "All time";
  }
}

export function buildRelayDigestMarkdown({
  digest,
  metrics,
  locale,
  now = new Date(),
  isWindowMetrics = false,
}: {
  digest: RelayDigestData;
  metrics: WorkspaceRelayMetrics | null;
  locale: string;
  now?: Date;
  isWindowMetrics?: boolean;
}): string {
  const isZh = locale.toLowerCase().startsWith("zh");
  const windowLabel = windowDisplayText(digest.window, isZh);
  const generatedAt = now.toISOString();
  const totalTokens = metrics
    ? formatDigestTokens(metrics.total_input_tokens + metrics.total_output_tokens)
    : null;
  const totalCost = metrics ? formatDigestCostUsd(metrics.total_cost_usd_ticks) : null;

  const lines: string[] = [];

  if (isZh) {
    lines.push(`# 8+2 接力晨报（${windowLabel}）`);
    lines.push(`生成时间：${generatedAt}`);
    lines.push("");
    lines.push("## 战报汇总");
    lines.push(`- 已通过：${digest.approvedCount}`);
    lines.push(`- 评审拦截返工 (R>1)：${digest.reworkedCount}`);
    lines.push(`- 待决 B2 红线：${digest.pendingB2Count}`);
    lines.push(`- 待签收交付：${digest.pendingDeliveryCount}`);
    lines.push(`- 失败 / 暂停：${digest.failedCount} / ${digest.pausedCount}`);
    if (totalCost !== null && totalTokens !== null) {
      const scopeLabel = isWindowMetrics && digest.window !== "all" ? windowLabel : "工作区累计";
      lines.push(`- 费用 / Token（${scopeLabel}）：${totalCost} / ${totalTokens}`);
    }

    lines.push("");
    lines.push("## 待拍板 B2 红线");
    if (digest.b2Relays.length === 0) {
      lines.push("- 无");
    } else {
      for (const relay of digest.b2Relays) {
        const reason =
          relay.pending_b2_decision?.title ||
          relay.blocked_reason ||
          relay.last_summary ||
          "待人工决策";
        lines.push(
          `- **${relay.issue_identifier}** ${relay.issue_title} (R${relay.round}/${relay.max_total_rounds}) — ${reason}`,
        );
      }
    }

    lines.push("");
    lines.push("## 已通过交付");
    if (digest.approvedRelays.length === 0) {
      lines.push("- 无");
    } else {
      for (const relay of digest.approvedRelays) {
        const sha = shortCommitSha(relay.delivery?.commit_sha) || "无提交";
        const branch = relay.delivery?.branch || "—";
        const deliveryLabel = deliveryStatusText(relay.delivery?.status, true);
        lines.push(
          `- **${relay.issue_identifier}** ${relay.issue_title} (R${relay.round}/${relay.max_total_rounds}) · \`${sha}\` · \`${branch}\` · ${deliveryLabel}`,
        );
      }
    }

    lines.push("");
    lines.push("## 失败 / 暂停告警");
    if (digest.alertRelays.length === 0) {
      lines.push("- 无");
    } else {
      for (const relay of digest.alertRelays) {
        const stageText = relay.stage === "failed" ? "已失败" : "已暂停";
        const detail = relay.blocked_reason || relay.last_summary || "";
        const suffix = detail ? ` — ${detail}` : "";
        lines.push(
          `- **${relay.issue_identifier}** ${relay.issue_title} [${stageText}] (R${relay.round}/${relay.max_total_rounds})${suffix}`,
        );
      }
    }
    return lines.join("\n");
  }

  lines.push(`# 8+2 Relay Morning Digest (${windowLabel})`);
  lines.push(`Generated: ${generatedAt}`);
  lines.push("");
  lines.push("## Summary");
  lines.push(`- Approved: ${digest.approvedCount}`);
  lines.push(`- Reworked (R>1): ${digest.reworkedCount}`);
  lines.push(`- Pending B2 redlines: ${digest.pendingB2Count}`);
  lines.push(`- Pending sign-off: ${digest.pendingDeliveryCount}`);
  lines.push(`- Failed / Paused: ${digest.failedCount} / ${digest.pausedCount}`);
  if (totalCost !== null && totalTokens !== null) {
    const scopeLabel = isWindowMetrics && digest.window !== "all" ? windowLabel : "workspace total";
    lines.push(`- Cost / Tokens (${scopeLabel}): ${totalCost} / ${totalTokens}`);
  }

  lines.push("");
  lines.push("## Pending B2 Redlines");
  if (digest.b2Relays.length === 0) {
    lines.push("- None");
  } else {
    for (const relay of digest.b2Relays) {
      const reason =
        relay.pending_b2_decision?.title ||
        relay.blocked_reason ||
        relay.last_summary ||
        "Needs human decision";
      lines.push(
        `- **${relay.issue_identifier}** ${relay.issue_title} (R${relay.round}/${relay.max_total_rounds}) — ${reason}`,
      );
    }
  }

  lines.push("");
  lines.push("## Approved Deliveries");
  if (digest.approvedRelays.length === 0) {
    lines.push("- None");
  } else {
    for (const relay of digest.approvedRelays) {
      const sha = shortCommitSha(relay.delivery?.commit_sha) || "no-commit";
      const branch = relay.delivery?.branch || "—";
      const deliveryLabel = deliveryStatusText(relay.delivery?.status, false);
      lines.push(
        `- **${relay.issue_identifier}** ${relay.issue_title} (R${relay.round}/${relay.max_total_rounds}) · \`${sha}\` · \`${branch}\` · ${deliveryLabel}`,
      );
    }
  }

  lines.push("");
  lines.push("## Failed / Paused Alerts");
  if (digest.alertRelays.length === 0) {
    lines.push("- None");
  } else {
    for (const relay of digest.alertRelays) {
      const stageText = relay.stage === "failed" ? "Failed" : "Paused";
      const detail = relay.blocked_reason || relay.last_summary || "";
      const suffix = detail ? ` — ${detail}` : "";
      lines.push(
        `- **${relay.issue_identifier}** ${relay.issue_title} [${stageText}] (R${relay.round}/${relay.max_total_rounds})${suffix}`,
      );
    }
  }

  return lines.join("\n");
}

function formatFirstPassRate(rate: number | null): string {
  if (rate === null) return "—";
  return `${Math.round(rate * 100)}%`;
}

function formatAvgApprovedRounds(rounds: number | null): string {
  if (rounds === null) return "—";
  return rounds.toFixed(1);
}

export function computeDigestEfficiency(
  digest: RelayDigestData,
  metrics: WorkspaceRelayMetrics | null,
): DigestEfficiencyMetrics {
  const avgCostUsdTicks =
    metrics !== null && digest.approvedCount > 0
      ? metrics.total_cost_usd_ticks / digest.approvedCount
      : null;
  const firstPassApprovedCount = digest.approvedRelays.filter(
    (relay) => relay.round === 1,
  ).length;
  const firstPassRate =
    digest.approvedCount > 0
      ? firstPassApprovedCount / digest.approvedCount
      : null;
  const totalApprovedRounds = digest.approvedRelays.reduce(
    (sum, relay) => sum + relay.round,
    0,
  );
  const avgApprovedRounds =
    digest.approvedCount > 0 ? totalApprovedRounds / digest.approvedCount : null;
  const highReworkRelays = sortByRoundDescThenUpdatedDesc(
    digest.filteredRelays.filter((relay) => relay.round >= 3),
  ).slice(0, 3);

  return {
    avgCostUsdTicks,
    firstPassApprovedCount,
    firstPassRate,
    avgApprovedRounds,
    highReworkRelays,
  };
}

function formatBriefTimestamp(now: Date): string {
  return `${now.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function buildConciseDigestSummary({
  digest,
  metrics,
  locale,
  now = new Date(),
  isWindowMetrics = false,
}: {
  digest: RelayDigestData;
  metrics: WorkspaceRelayMetrics | null;
  locale: string;
  now?: Date;
  isWindowMetrics?: boolean;
}): string {
  const isZh = locale.toLowerCase().startsWith("zh");
  const windowLabel = windowDisplayText(digest.window, isZh);
  const timestamp = formatBriefTimestamp(now);
  const efficiency = computeDigestEfficiency(digest, metrics);

  const avgCostText =
    efficiency.avgCostUsdTicks !== null
      ? formatDigestCostUsd(efficiency.avgCostUsdTicks)
      : "—";
  const firstPassText = formatFirstPassRate(efficiency.firstPassRate);
  const avgRoundsText = formatAvgApprovedRounds(efficiency.avgApprovedRounds);
  const totalCost = metrics
    ? formatDigestCostUsd(metrics.total_cost_usd_ticks)
    : null;
  const totalTokens = metrics
    ? formatDigestTokens(metrics.total_input_tokens + metrics.total_output_tokens)
    : null;

  const lines: string[] = [];

  if (isZh) {
    lines.push(`8+2 接力简报（${windowLabel} · ${timestamp}）`);
    lines.push(
      `汇总：通过 ${digest.approvedCount} · 返工(R>1) ${digest.reworkedCount} · B2 阻塞 ${digest.pendingB2Count} · 待签收 ${digest.pendingDeliveryCount} · 失败 ${digest.failedCount}`,
    );
    if (totalCost !== null && totalTokens !== null) {
      const scopeHint =
        digest.window !== "all" && !isWindowMetrics ? "工作区累计，" : "";
      lines.push(
        `费用：${totalCost} / ${totalTokens}（${scopeHint}单均 ${avgCostText}）`,
      );
    } else {
      lines.push(`费用：—（单均 ${avgCostText}）`);
    }
    lines.push(`效率：一次通过率 ${firstPassText} · 平均通过轮次 ${avgRoundsText}`);

    if (digest.approvedRelays.length === 0) {
      lines.push("关键交付：无");
    } else {
      for (const relay of digest.approvedRelays.slice(0, 3)) {
        const sha = shortCommitSha(relay.delivery?.commit_sha) || "无提交";
        lines.push(`交付：${relay.issue_identifier} ${relay.issue_title} (${sha})`);
      }
    }

    if (efficiency.highReworkRelays.length > 0) {
      const reworkItems = efficiency.highReworkRelays
        .map((relay) => `${relay.issue_identifier} (R${relay.round}/${relay.max_total_rounds})`)
        .join("、");
      lines.push(`高返工关注：${reworkItems}`);
    }

    return lines.join("\n");
  }

  lines.push(`8+2 Relay Brief (${windowLabel} · ${timestamp})`);
  lines.push(
    `Summary: Approved ${digest.approvedCount} · Reworked (R>1) ${digest.reworkedCount} · B2 blocked ${digest.pendingB2Count} · Pending sign-off ${digest.pendingDeliveryCount} · Failed ${digest.failedCount}`,
  );
  if (totalCost !== null && totalTokens !== null) {
    const scopeHint =
      digest.window !== "all" && !isWindowMetrics ? "workspace total, " : "";
    lines.push(
      `Cost: ${totalCost} / ${totalTokens} (${scopeHint}avg ${avgCostText}/approved)`,
    );
  } else {
    lines.push(`Cost: — (avg ${avgCostText}/approved)`);
  }
  lines.push(`Efficiency: First-pass rate ${firstPassText} · Avg rounds ${avgRoundsText}`);

  if (digest.approvedRelays.length === 0) {
    lines.push("Key deliveries: None");
  } else {
    for (const relay of digest.approvedRelays.slice(0, 3)) {
      const sha = shortCommitSha(relay.delivery?.commit_sha) || "no-commit";
      lines.push(`Delivered: ${relay.issue_identifier} ${relay.issue_title} (${sha})`);
    }
  }

  if (efficiency.highReworkRelays.length > 0) {
    const reworkItems = efficiency.highReworkRelays
      .map((relay) => `${relay.issue_identifier} (R${relay.round}/${relay.max_total_rounds})`)
      .join(", ");
    lines.push(`High rework: ${reworkItems}`);
  }

  return lines.join("\n");
}

function deliveryBadgeClass(status: string | undefined): string {
  if (status === "delivered") {
    return "border-success/40 bg-success/10 text-success";
  }
  if (status === "pending_review") {
    return "border-warning/40 bg-warning/10 text-warning";
  }
  return "border-border bg-muted/40 text-muted-foreground";
}

/**
 * Morning Digest view inside the relay overview dialog. Summarizes relay
 * results by `updated_at` window with one-click Markdown/brief copy actions.
 * When `wsId` is supplied in a finite window (`12h`/`24h`/`7d`), fetches
 * matching windowed metrics so cost totals and per-approved averages share the
 * same time range.
 */
export function RelayDigestPanel({
  relays,
  metrics,
  wsId,
  defaultWindow = "24h",
}: {
  relays: readonly WorkspaceRelaySummary[];
  metrics: WorkspaceRelayMetrics | null;
  wsId?: string;
  defaultWindow?: DigestWindow;
}) {
  const { t } = useT("issues");
  const locale = useLocale();
  const isZh = locale.toLowerCase().startsWith("zh");
  const paths = useWorkspacePaths();
  const [window, setWindow] = useState<DigestWindow>(defaultWindow);
  const [copied, setCopied] = useState(false);
  const [briefCopied, setBriefCopied] = useState(false);
  const [showReleaseNotes, setShowReleaseNotes] = useState(false);
  const [releaseNotesFormat, setReleaseNotesFormat] =
    useState<ReleaseNotesFormat>("changelog");
  const [releaseNotesCopied, setReleaseNotesCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const briefResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const releaseNotesResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
      if (briefResetTimerRef.current !== null) {
        clearTimeout(briefResetTimerRef.current);
      }
      if (releaseNotesResetTimerRef.current !== null) {
        clearTimeout(releaseNotesResetTimerRef.current);
      }
    };
  }, []);

  const nowMinuteBucket = Math.floor(Date.now() / WINDOW_SINCE_ROUND_MS);
  const windowSince = useMemo(
    () =>
      window === "all"
        ? undefined
        : new Date(
            nowMinuteBucket * WINDOW_SINCE_ROUND_MS - WINDOW_DURATION_MS[window],
          ).toISOString(),
    [window, nowMinuteBucket],
  );
  const shouldFetchWindowMetrics = Boolean(wsId) && window !== "all";
  const { metrics: fetchedWindowMetrics } = useWorkspaceRelayMetrics(wsId ?? "", {
    since: windowSince,
    enabled: shouldFetchWindowMetrics,
  });
  const effectiveMetrics = shouldFetchWindowMetrics
    ? (fetchedWindowMetrics ?? null)
    : metrics;

  const digest = useMemo(
    () => computeRelayDigest(relays, window),
    [relays, window],
  );
  const efficiency = useMemo(
    () => computeDigestEfficiency(digest, effectiveMetrics),
    [digest, effectiveMetrics],
  );

  const windowLabel = (value: DigestWindow): string => {
    switch (value) {
      case "12h":
        return t(($) => $.relay.overview.digest.windows["12h"]);
      case "24h":
        return t(($) => $.relay.overview.digest.windows["24h"]);
      case "7d":
        return t(($) => $.relay.overview.digest.windows["7d"]);
      case "all":
        return t(($) => $.relay.overview.digest.windows.all);
    }
  };

  const deliveryLabel = (status: string | undefined): string => {
    switch (status) {
      case "delivered":
        return t(($) => $.relay.overview.digest.delivery_status.delivered);
      case "pending_review":
        return t(($) => $.relay.overview.digest.delivery_status.pending_review);
      case "dismissed":
        return t(($) => $.relay.overview.digest.delivery_status.dismissed);
      default:
        return t(($) => $.relay.overview.digest.delivery_status.none);
    }
  };

  const currentWindowLabel = windowLabel(window);
  const releaseNotesMarkdown = useMemo(
    () =>
      buildRelayReleaseNotes(digest.approvedRelays, {
        format: releaseNotesFormat,
        locale: locale.toLowerCase().startsWith("zh") ? "zh" : "en",
        windowLabel: currentWindowLabel,
      }),
    [digest.approvedRelays, releaseNotesFormat, locale, currentWindowLabel],
  );

  const handleCopyBrief = async () => {
    const summary = buildConciseDigestSummary({
      digest,
      metrics: effectiveMetrics,
      locale,
      isWindowMetrics: shouldFetchWindowMetrics,
    });
    const ok = await copyText(summary);
    if (ok) {
      setBriefCopied(true);
      if (briefResetTimerRef.current !== null) {
        clearTimeout(briefResetTimerRef.current);
      }
      briefResetTimerRef.current = setTimeout(() => setBriefCopied(false), 1800);
      const briefCopiedMessage = isZh ? "已复制简版通知" : "Brief copied to clipboard";
      toast.success(briefCopiedMessage);
    } else {
      const briefCopyErrorMessage = isZh ? "复制简版通知失败" : "Could not copy brief";
      toast.error(briefCopyErrorMessage);
    }
  };

  const handleCopyMarkdown = async () => {
    const markdown = buildRelayDigestMarkdown({
      digest,
      metrics: effectiveMetrics,
      locale,
      isWindowMetrics: shouldFetchWindowMetrics,
    });
    const ok = await copyText(markdown);
    if (ok) {
      setCopied(true);
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = setTimeout(() => setCopied(false), 1800);
      toast.success(t(($) => $.relay.overview.digest.copied));
    } else {
      toast.error(t(($) => $.relay.overview.digest.copy_failed));
    }
  };

  const handleCopyReleaseNotes = async () => {
    const ok = await copyText(releaseNotesMarkdown);
    if (ok) {
      setReleaseNotesCopied(true);
      if (releaseNotesResetTimerRef.current !== null) {
        clearTimeout(releaseNotesResetTimerRef.current);
      }
      releaseNotesResetTimerRef.current = setTimeout(
        () => setReleaseNotesCopied(false),
        1800,
      );
      const copiedMessage =
        releaseNotesFormat === "pr"
          ? t(($) => $.relay.overview.digest.release_notes.copied_pr)
          : releaseNotesFormat === "mr"
            ? t(($) => $.relay.overview.digest.release_notes.copied_mr)
            : t(($) => $.relay.overview.digest.release_notes.copied_changelog);
      toast.success(copiedMessage);
    } else {
      toast.error(t(($) => $.relay.overview.digest.release_notes.copy_failed));
    }
  };

  const totalTokens = effectiveMetrics
    ? formatDigestTokens(
        effectiveMetrics.total_input_tokens + effectiveMetrics.total_output_tokens,
      )
    : "—";
  const totalCost = effectiveMetrics
    ? formatDigestCostUsd(effectiveMetrics.total_cost_usd_ticks)
    : "—";
  const avgCostText =
    efficiency.avgCostUsdTicks !== null
      ? formatDigestCostUsd(efficiency.avgCostUsdTicks)
      : "—";
  const firstPassText = formatFirstPassRate(efficiency.firstPassRate);
  const avgRoundsText = formatAvgApprovedRounds(efficiency.avgApprovedRounds);

  return (
    <div className="min-w-0 space-y-4" data-testid="relay-digest-panel">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md border bg-muted/40 p-0.5"
          role="group"
          aria-label={t(($) => $.relay.overview.digest.window_label)}
          data-testid="relay-digest-window-toggle"
        >
          {DIGEST_WINDOWS.map((value) => (
            <Button
              key={value}
              type="button"
              size="xs"
              variant={window === value ? "default" : "ghost"}
              aria-pressed={window === value}
              data-testid={`relay-digest-window-${value}`}
              onClick={() => setWindow(value)}
            >
              {windowLabel(value)}
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <RelayBoardCleanupBar relays={relays} />

          <Button
            type="button"
            size="xs"
            variant={showReleaseNotes ? "secondary" : "outline"}
            aria-expanded={showReleaseNotes}
            data-testid="relay-release-notes-toggle"
            onClick={() => setShowReleaseNotes((prev) => !prev)}
          >
            <FileText className="size-3.5" aria-hidden />
            {t(($) => $.relay.overview.digest.release_notes.toggle)}
          </Button>

          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="relay-digest-copy-brief"
            onClick={handleCopyBrief}
          >
            {briefCopied ? (
              <Check className="size-3.5 text-success" />
            ) : (
              <Copy className="size-3.5" />
            )}
            {isZh ? "复制简版通知" : "Copy Brief"}
          </Button>

          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="relay-digest-copy-btn"
            onClick={handleCopyMarkdown}
          >
            {copied ? (
              <Check className="size-3.5 text-success" />
            ) : (
              <Copy className="size-3.5" />
            )}
            {t(($) => $.relay.overview.digest.copy_markdown)}
          </Button>
        </div>
      </div>

      {showReleaseNotes && (
        <section
          className="min-w-0 space-y-2 rounded-md border bg-background/60 p-3"
          data-testid="relay-release-notes-panel"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div
                className="inline-flex shrink-0 items-center gap-0.5 rounded-md border bg-muted/40 p-0.5"
                role="group"
                aria-label={t(($) => $.relay.overview.digest.release_notes.format_label)}
                data-testid="relay-release-notes-format-toggle"
              >
                <Button
                  type="button"
                  size="xs"
                  variant={releaseNotesFormat === "changelog" ? "default" : "ghost"}
                  aria-pressed={releaseNotesFormat === "changelog"}
                  data-testid="relay-release-notes-format-changelog"
                  onClick={() => {
                    setReleaseNotesFormat("changelog");
                    setReleaseNotesCopied(false);
                  }}
                >
                  <FileText className="size-3.5" aria-hidden />
                  {t(($) => $.relay.overview.digest.release_notes.formats.changelog)}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={releaseNotesFormat === "pr" ? "default" : "ghost"}
                  aria-pressed={releaseNotesFormat === "pr"}
                  data-testid="relay-release-notes-format-pr"
                  onClick={() => {
                    setReleaseNotesFormat("pr");
                    setReleaseNotesCopied(false);
                  }}
                >
                  <GitPullRequest className="size-3.5" aria-hidden />
                  {t(($) => $.relay.overview.digest.release_notes.formats.pr)}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={releaseNotesFormat === "mr" ? "default" : "ghost"}
                  aria-pressed={releaseNotesFormat === "mr"}
                  data-testid="relay-release-notes-format-mr"
                  onClick={() => {
                    setReleaseNotesFormat("mr");
                    setReleaseNotesCopied(false);
                  }}
                >
                  <GitBranch className="size-3.5" aria-hidden />
                  {t(($) => $.relay.overview.digest.release_notes.formats.mr)}
                </Button>
              </div>
              <span className="text-caption text-muted-foreground tabular-nums">
                {t(($) => $.relay.overview.digest.release_notes.approved_count, {
                  count: digest.approvedRelays.length,
                })}
              </span>
            </div>

            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="relay-release-notes-copy-btn"
                onClick={handleCopyReleaseNotes}
              >
                {releaseNotesCopied ? (
                  <Check className="size-3.5 text-success" />
                ) : (
                  <Copy className="size-3.5" />
                )}
                {t(($) => $.relay.overview.digest.release_notes.copy)}
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={t(($) => $.relay.overview.digest.release_notes.close)}
                data-testid="relay-release-notes-close-btn"
                onClick={() => setShowReleaseNotes(false)}
              >
                <X className="size-3.5" />
              </Button>
            </div>
          </div>

          <pre
            className="max-h-72 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-caption leading-relaxed whitespace-pre-wrap break-words text-foreground"
            data-testid="relay-release-notes-preview"
          >
            {releaseNotesMarkdown}
          </pre>
        </section>
      )}

      <section
        className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5"
        data-testid="relay-digest-summary"
      >
        <div
          className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
          data-digest-stat="approved"
        >
          <p className="truncate text-caption text-muted-foreground">
            {t(($) => $.relay.overview.digest.summary.approved)}
          </p>
          <p className="truncate text-body font-semibold tabular-nums text-success">
            {digest.approvedCount}
          </p>
        </div>

        <div
          className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
          data-digest-stat="reworked"
        >
          <p className="truncate text-caption text-muted-foreground">
            {t(($) => $.relay.overview.digest.summary.reworked)}
          </p>
          <p className="truncate text-body font-semibold tabular-nums">
            {digest.reworkedCount}
          </p>
        </div>

        <div
          className={`min-w-0 space-y-0.5 rounded-md border px-3 py-2 ${
            digest.pendingB2Count > 0
              ? "border-destructive/40 bg-destructive/5"
              : "bg-background/60"
          }`}
          data-digest-stat="pending-b2"
        >
          <p className="truncate text-caption text-muted-foreground">
            {t(($) => $.relay.overview.digest.summary.pending_b2)}
          </p>
          <p
            className={`truncate text-body font-semibold tabular-nums ${
              digest.pendingB2Count > 0 ? "text-destructive" : ""
            }`}
          >
            {digest.pendingB2Count}
          </p>
        </div>

        <div
          className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
          data-digest-stat="pending-delivery"
        >
          <p className="truncate text-caption text-muted-foreground">
            {t(($) => $.relay.overview.digest.summary.pending_delivery)}
          </p>
          <p className="truncate text-body font-semibold tabular-nums">
            {digest.pendingDeliveryCount}
          </p>
          {digest.failedCount > 0 && (
            <p className="truncate text-caption text-destructive">
              {t(($) => $.relay.overview.digest.summary.failed_hint, {
                count: digest.failedCount,
              })}
            </p>
          )}
        </div>

        <div
          className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
          data-digest-stat="cost-tokens"
        >
          <p className="truncate text-caption text-muted-foreground">
            {t(($) => $.relay.overview.digest.summary.cost_tokens)}
          </p>
          <p className="truncate text-body font-semibold tabular-nums">
            {totalCost} / {totalTokens}
          </p>
          {window !== "all" && !shouldFetchWindowMetrics && (
            <p className="truncate text-caption text-muted-foreground">
              {t(($) => $.relay.overview.digest.summary.workspace_total_hint)}
            </p>
          )}
        </div>
      </section>

      <section
        className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 rounded-md border bg-background/60 px-3 py-2 text-caption"
        data-testid="relay-digest-efficiency"
      >
        <div
          className="flex items-baseline gap-1.5"
          data-digest-efficiency-stat="avg-cost"
        >
          <span className="text-muted-foreground">
            {isZh ? "单均费用" : "Avg cost/approved"}
          </span>
          <span className="font-mono text-label font-semibold text-foreground tabular-nums">
            {avgCostText}
          </span>
          {window !== "all" &&
            !shouldFetchWindowMetrics &&
            efficiency.avgCostUsdTicks !== null && (
              <span className="text-muted-foreground">
                {isZh ? "(工作区累计)" : "(workspace total)"}
              </span>
            )}
        </div>

        <div
          className="flex items-baseline gap-1.5"
          data-digest-efficiency-stat="first-pass-rate"
        >
          <span className="text-muted-foreground">
            {isZh ? "一次通过率" : "First-pass rate"}
          </span>
          <span className="font-mono text-label font-semibold text-foreground tabular-nums">
            {firstPassText}
          </span>
        </div>

        <div
          className="flex items-baseline gap-1.5"
          data-digest-efficiency-stat="avg-rounds"
        >
          <span className="text-muted-foreground">
            {isZh ? "平均通过轮次" : "Avg rounds"}
          </span>
          <span className="font-mono text-label font-semibold text-foreground tabular-nums">
            {avgRoundsText}
          </span>
        </div>

        {efficiency.highReworkRelays.length > 0 && (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:ml-auto">
            <span className="inline-flex items-center gap-1 text-warning">
              <AlertTriangle className="size-3 shrink-0" aria-hidden />
              <span>{isZh ? "高返工 (R≥3)" : "High rework (R≥3)"}</span>
            </span>
            {efficiency.highReworkRelays.map((relay) => (
              <span
                key={relay.id}
                className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning/5 px-1.5 py-0.5 font-mono text-caption text-foreground tabular-nums"
                data-digest-high-rework-item={relay.issue_id}
              >
                <AppLink
                  href={paths.issueDetail(
                    issueRouteRef({
                      id: relay.issue_id,
                      identifier: relay.issue_identifier,
                    }),
                  )}
                  className="hover:underline"
                >
                  {relay.issue_identifier}
                </AppLink>
                <span className="text-warning">
                  {t(($) => $.relay.overview.round_badge, {
                    round: relay.round,
                    total: relay.max_total_rounds,
                  })}
                </span>
              </span>
            ))}
          </div>
        )}
      </section>

      <section
        className="min-w-0 space-y-2"
        data-testid="relay-digest-b2-section"
      >
        <h3 className="flex items-center gap-1.5 text-label font-medium">
          <Shield
            className={`size-3.5 shrink-0 ${
              digest.b2Relays.length > 0 ? "text-destructive" : "text-muted-foreground"
            }`}
            aria-hidden
          />
          <span>{t(($) => $.relay.overview.digest.sections.b2_title)}</span>
          <span className="rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption text-muted-foreground tabular-nums">
            {digest.b2Relays.length}
          </span>
        </h3>
        {digest.b2Relays.length === 0 ? (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.relay.overview.digest.sections.b2_empty)}
          </p>
        ) : (
          <div className="min-w-0 space-y-1.5">
            {digest.b2Relays.map((relay) => {
              const reason =
                relay.pending_b2_decision?.title ||
                relay.blocked_reason ||
                relay.last_summary;
              return (
                <div
                  key={relay.id}
                  className="min-w-0 space-y-1 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-caption"
                  data-digest-b2-item={relay.issue_id}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <AppLink
                      href={paths.issueDetail(
                        issueRouteRef({
                          id: relay.issue_id,
                          identifier: relay.issue_identifier,
                        }),
                      )}
                      className="shrink-0 font-mono text-muted-foreground hover:text-foreground"
                    >
                      {relay.issue_identifier}
                    </AppLink>
                    <AppLink
                      href={paths.issueDetail(
                        issueRouteRef({
                          id: relay.issue_id,
                          identifier: relay.issue_identifier,
                        }),
                      )}
                      className="min-w-0 truncate text-body font-medium hover:underline"
                    >
                      {relay.issue_title}
                    </AppLink>
                    <span className="ml-auto shrink-0 rounded-full bg-destructive/10 px-1.5 py-0.5 font-mono text-caption text-destructive tabular-nums">
                      {t(($) => $.relay.overview.round_badge, {
                        round: relay.round,
                        total: relay.max_total_rounds,
                      })}
                    </span>
                  </div>
                  {reason && (
                    <p className="min-w-0 break-words text-muted-foreground">{reason}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section
        className="min-w-0 space-y-2"
        data-testid="relay-digest-approved-section"
      >
        <h3 className="flex items-center gap-1.5 text-label font-medium">
          <CheckCircle2
            className={`size-3.5 shrink-0 ${
              digest.approvedRelays.length > 0 ? "text-success" : "text-muted-foreground"
            }`}
            aria-hidden
          />
          <span>{t(($) => $.relay.overview.digest.sections.approved_title)}</span>
          <span className="rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption text-muted-foreground tabular-nums">
            {digest.approvedRelays.length}
          </span>
        </h3>
        {digest.approvedRelays.length === 0 ? (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.relay.overview.digest.sections.approved_empty)}
          </p>
        ) : (
          <div className="min-w-0 space-y-1.5">
            {digest.approvedRelays.map((relay) => {
              const sha = shortCommitSha(relay.delivery?.commit_sha);
              const branch = relay.delivery?.branch;
              return (
                <div
                  key={relay.id}
                  className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border bg-background/60 px-3 py-2 text-caption"
                  data-digest-approved-item={relay.issue_id}
                >
                  <AppLink
                    href={paths.issueDetail(
                      issueRouteRef({
                        id: relay.issue_id,
                        identifier: relay.issue_identifier,
                      }),
                    )}
                    className="shrink-0 font-mono text-muted-foreground hover:text-foreground"
                  >
                    {relay.issue_identifier}
                  </AppLink>
                  <AppLink
                    href={paths.issueDetail(
                      issueRouteRef({
                        id: relay.issue_id,
                        identifier: relay.issue_identifier,
                      }),
                    )}
                    className="min-w-0 flex-1 truncate font-medium hover:underline"
                  >
                    {relay.issue_title}
                  </AppLink>
                  <span className="shrink-0 rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption text-muted-foreground tabular-nums">
                    {t(($) => $.relay.overview.round_badge, {
                      round: relay.round,
                      total: relay.max_total_rounds,
                    })}
                  </span>
                  <span
                    className="shrink-0 font-mono text-caption text-muted-foreground"
                    title={relay.delivery?.commit_sha || undefined}
                  >
                    {sha || t(($) => $.relay.overview.digest.no_commit)}
                  </span>
                  {branch && (
                    <span className="inline-flex max-w-44 shrink-0 items-center gap-1 truncate font-mono text-caption text-muted-foreground">
                      <GitBranch className="size-3 shrink-0" aria-hidden />
                      <span className="truncate">{branch}</span>
                    </span>
                  )}
                  <span
                    className={`shrink-0 rounded-full border px-1.5 py-0.5 text-caption ${deliveryBadgeClass(
                      relay.delivery?.status,
                    )}`}
                  >
                    {deliveryLabel(relay.delivery?.status)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section
        className="min-w-0 space-y-2"
        data-testid="relay-digest-alerts-section"
      >
        <h3 className="flex items-center gap-1.5 text-label font-medium">
          <AlertTriangle
            className={`size-3.5 shrink-0 ${
              digest.alertRelays.length > 0 ? "text-warning" : "text-muted-foreground"
            }`}
            aria-hidden
          />
          <span>{t(($) => $.relay.overview.digest.sections.alerts_title)}</span>
          <span className="rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption text-muted-foreground tabular-nums">
            {digest.alertRelays.length}
          </span>
        </h3>
        {digest.alertRelays.length === 0 ? (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.relay.overview.digest.sections.alerts_empty)}
          </p>
        ) : (
          <div className="min-w-0 space-y-1.5">
            {digest.alertRelays.map((relay) => {
              const isFailed = relay.stage === "failed";
              const detail = relay.blocked_reason || relay.last_summary;
              return (
                <div
                  key={relay.id}
                  className={`min-w-0 space-y-1 rounded-md border px-3 py-2 text-caption ${
                    isFailed
                      ? "border-destructive/40 bg-destructive/5"
                      : "border-warning/40 bg-warning/5"
                  }`}
                  data-digest-alert-item={relay.issue_id}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <AppLink
                      href={paths.issueDetail(
                        issueRouteRef({
                          id: relay.issue_id,
                          identifier: relay.issue_identifier,
                        }),
                      )}
                      className="shrink-0 font-mono text-muted-foreground hover:text-foreground"
                    >
                      {relay.issue_identifier}
                    </AppLink>
                    <AppLink
                      href={paths.issueDetail(
                        issueRouteRef({
                          id: relay.issue_id,
                          identifier: relay.issue_identifier,
                        }),
                      )}
                      className="min-w-0 flex-1 truncate font-medium hover:underline"
                    >
                      {relay.issue_title}
                    </AppLink>
                    <span
                      className={`shrink-0 rounded-full border px-1.5 py-0.5 text-caption ${
                        isFailed
                          ? "border-destructive/40 bg-destructive/10 text-destructive"
                          : "border-warning/40 bg-warning/10 text-warning"
                      }`}
                    >
                      {isFailed
                        ? t(($) => $.relay.stages.failed)
                        : t(($) => $.relay.stages.paused)}
                    </span>
                    <span className="shrink-0 rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption text-muted-foreground tabular-nums">
                      {t(($) => $.relay.overview.round_badge, {
                        round: relay.round,
                        total: relay.max_total_rounds,
                      })}
                    </span>
                  </div>
                  {detail && (
                    <p className="min-w-0 break-words text-muted-foreground">{detail}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
