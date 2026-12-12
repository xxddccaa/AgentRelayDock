"use client";

import {
  Activity,
  CheckCircle2,
  ListChecks,
  Pause,
  Shield,
  Sparkles,
  TriangleAlert,
  Workflow,
} from "@multica/ui/icons";
import type { RelayRun } from "@multica/core/types";
import { useWorkspaceId } from "@multica/core/hooks";
import { useT } from "../../i18n";
import { useWorkspaceRelayMap } from "../hooks/use-workspace-relays";

type RelayBadgeIcon = typeof Shield;

function useStageLabel() {
  const { t } = useT("issues");
  return (stage: RelayRun["stage"]): string => {
    switch (stage) {
      case "coding": return t(($) => $.relay.stages.coding);
      case "reviewing": return t(($) => $.relay.stages.reviewing);
      case "b1_pending": return t(($) => $.relay.stages.b1_pending);
      case "b2_blocked": return t(($) => $.relay.stages.b2_blocked);
      case "full_testing": return t(($) => $.relay.stages.full_testing);
      case "approved": return t(($) => $.relay.stages.approved);
      case "paused": return t(($) => $.relay.stages.paused);
      case "failed": return t(($) => $.relay.stages.failed);
      case "queued_dependency": return t(($) => $.relay.stages.queued_dependency);
      default: return stage;
    }
  };
}

/**
 * Compact 8+2 state for a board card or list row. Renders only when the issue
 * has a relay, so ordinary issues keep their existing layout untouched.
 */
export function IssueRelayBadge({ relay }: { relay: RelayRun }) {
  const { t } = useT("issues");
  const stageLabel = useStageLabel();
  const round = relay.round;
  const total = relay.max_total_rounds;

  let Icon: RelayBadgeIcon = Activity;
  let className = "border-border bg-muted/60 text-muted-foreground";
  let text = t(($) => $.relay.board.active, { round, total });

  switch (relay.stage) {
    case "b2_blocked":
      Icon = Shield;
      className = "border-destructive/40 bg-destructive/10 text-destructive";
      text = t(($) => $.relay.board.b2_blocked, { round, total });
      break;
    case "b1_pending":
      Icon = ListChecks;
      className = "border-info/40 bg-info/10 text-info";
      text = t(($) => $.relay.board.b1_pending, { round, total });
      break;
    case "full_testing":
      Icon = Sparkles;
      className = "border-info/40 bg-info/10 text-info";
      text = t(($) => $.relay.board.full_testing, { round, total });
      break;
    case "approved":
      Icon = CheckCircle2;
      className = "border-success/40 bg-success/10 text-success";
      text = t(($) => $.relay.board.approved);
      break;
    case "paused":
      Icon = Pause;
      className = "border-warning/40 bg-warning/10 text-warning";
      text = t(($) => $.relay.board.stage_round, {
        stage: stageLabel(relay.stage),
        round,
        total,
      });
      break;
    case "failed":
      Icon = TriangleAlert;
      className = "border-warning/40 bg-warning/10 text-warning";
      text = t(($) => $.relay.board.stage_round, {
        stage: stageLabel(relay.stage),
        round,
        total,
      });
      break;
    case "queued_dependency":
      Icon = Workflow;
      className = "border-border bg-muted/60 text-muted-foreground";
      text = t(($) => $.relay.board.queued_dependency, { round, total });
      break;
    case "coding":
    case "reviewing":
      Icon = Activity;
      className = "border-border bg-muted/60 text-muted-foreground";
      text = t(($) => $.relay.board.active, { round, total });
      break;
  }

  return (
    <span
      data-testid="issue-relay-badge"
      data-relay-stage={relay.stage}
      data-relay-round={round}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-micro font-medium ${className}`}
    >
      <Icon aria-hidden className="size-3 shrink-0" />
      <span className="whitespace-nowrap">{text}</span>
    </span>
  );
}

/** Looks the relay up by issue so card components stay decoupled from the board query. */
export function IssueRelayBadgeForIssue({ issueId }: { issueId: string }) {
  const wsId = useWorkspaceId();
  const { relayByIssueId } = useWorkspaceRelayMap(wsId);
  const relay = relayByIssueId.get(issueId);
  if (!relay) return null;
  return <IssueRelayBadge relay={relay} />;
}
