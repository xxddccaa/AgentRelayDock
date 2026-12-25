"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  workspaceRelayAnalyticsOptions,
  workspaceRelayHealthOptions,
  workspaceRelayMetricsOptions,
  workspaceRelayQueueOptions,
  workspaceRelaysOptions,
} from "@multica/core/issues/queries";
import type { RelayQueueItem, WorkspaceRelaySummary } from "@multica/core/types";

const EMPTY_RELAYS: readonly WorkspaceRelaySummary[] = [];
const EMPTY_QUEUE_ITEMS: readonly RelayQueueItem[] = [];

function isWaitingOnHuman(relay: WorkspaceRelaySummary): boolean {
  return relay.stage === "b2_blocked" || relay.pending_b2_count > 0;
}

/**
 * The workspace relay board, indexed for the surfaces that need it: card
 * badges look up by issue id, the B2 filter needs the blocked issue ids, and
 * the header needs the pending decision count. One query key keeps every
 * consumer on the same cache entry.
 */
export function useWorkspaceRelayMap(wsId: string) {
  const query = useQuery(workspaceRelaysOptions(wsId));
  // `data` stays undefined until the board answers, so a caller that gates a
  // filter on it never mistakes a pending or failed read for "no relays".
  const data = query.data?.relays;
  const relays = data ?? EMPTY_RELAYS;

  const relayByIssueId = useMemo(
    () => new Map(relays.map((relay) => [relay.issue_id, relay])),
    [relays],
  );

  const b2BlockedIssueIds = useMemo(() => {
    const ids = new Set<string>();
    for (const relay of relays) {
      if (isWaitingOnHuman(relay)) ids.add(relay.issue_id);
    }
    return ids;
  }, [relays]);

  const b2BlockedCount = useMemo(
    () =>
      relays.reduce(
        (total, relay) =>
          isWaitingOnHuman(relay)
            ? total + Math.max(relay.pending_b2_count, relay.pending_b2_decision ? 1 : 0)
            : total,
        0,
      ),
    [relays],
  );

  return {
    data,
    relays,
    relayByIssueId,
    b2BlockedIssueIds,
    b2BlockedCount,
    isLoading: query.isLoading,
    isPending: query.isPending,
    isError: query.isError,
    refetch: query.refetch,
  };
}

/**
 * Workspace-wide 8+2 observability totals. `data` stays undefined until the
 * first answer, so the overview renders no zero-filled panel while loading or
 * after a failed read.
 */
export function useWorkspaceRelayMetrics(
  wsId: string,
  options?: { since?: string; enabled?: boolean },
) {
  const query = useQuery({
    ...workspaceRelayMetricsOptions(wsId, options?.since),
    enabled: !!wsId && (options?.enabled ?? true),
  });
  return {
    metrics: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
  };
}

/**
 * Workspace-wide 8+2 failure attribution, rework hotspots, and 14-day trend.
 * `analytics` stays undefined until the first answer so callers render loading
 * or error states rather than zero-filled charts.
 */
export function useWorkspaceRelayAnalytics(
  wsId: string,
  options?: { enabled?: boolean },
) {
  const query = useQuery({
    ...workspaceRelayAnalyticsOptions(wsId),
    enabled: !!wsId && (options?.enabled ?? true),
  });
  return {
    analytics: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
  };
}

/**
 * Workspace-wide Dock runtime, directory lock queue, and alert health.
 * `health` stays undefined until the first response so callers can skip or
 * show a quiet state instead of flashing zeroed counters while loading.
 */
export function useWorkspaceRelayHealth(wsId: string, options?: { enabled?: boolean }) {
  const query = useQuery({
    ...workspaceRelayHealthOptions(wsId),
    enabled: !!wsId && (options?.enabled ?? true),
  });
  return {
    health: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
  };
}

/**
 * Workspace-wide ordered 8+2 relay queue (active head runs followed by
 * queued, paused, failed, or B2-blocked runs in dependency order).
 */
export function useWorkspaceRelayQueue(
  wsId: string,
  options?: { enabled?: boolean; projectId?: string },
) {
  const query = useQuery({
    ...workspaceRelayQueueOptions(wsId, options?.projectId),
    enabled: !!wsId && (options?.enabled ?? true),
  });
  return {
    items: query.data?.items ?? EMPTY_QUEUE_ITEMS,
    data: query.data,
    isLoading: query.isLoading,
    isPending: query.isPending,
    isError: query.isError,
    refetch: query.refetch,
  };
}
