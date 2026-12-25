"use client";

import { useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import type {
  Agent,
  SkillSummary,
  Workspace,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import {
  agentListOptions,
  skillListOptions,
  workspaceKeys,
  workspaceListOptions,
} from "@multica/core/workspace/queries";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import {
  ArrowDown,
  ArrowUp,
  Clock,
  Flag,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
} from "@multica/ui/icons";
import { useT } from "../../i18n";
import { useWorkspaceRelayMap } from "../hooks/use-workspace-relays";

const RELAY_SYSTEM_KEYS = new Set([
  "relay_manager",
  "relay_lead",
  "relay_coder",
  "relay_reviewer",
]);

const SKILL_DEDUPE_WINDOW_MS = 60_000;

export type PromptSkillMilestoneSource = "agent" | "skill" | "manual";
export type PromptSkillMilestoneKind = "prompt" | "skill";
export type SkillMilestoneAction = "created" | "updated";

export interface ManualAbMilestone {
  id: string;
  label: string;
  note: string;
  kind: PromptSkillMilestoneKind;
  timestamp: string;
}

export interface PromptSkillMilestone {
  id: string;
  label: string;
  note: string;
  source: PromptSkillMilestoneSource;
  kind: PromptSkillMilestoneKind;
  timestamp: string;
  timestampMs: number;
  readonly: boolean;
  systemKey?: string;
  action?: SkillMilestoneAction;
}

export interface BuildPromptSkillMilestonesInput {
  agents?: readonly Agent[];
  skills?: readonly SkillSummary[];
  settings?: unknown;
}

export interface RelayPeriodMetrics {
  totalCount: number;
  approvedCount: number;
  firstPassApprovedCount: number;
  multiRoundReworkCount: number;
  /** Share of approved runs completed in round 1 (`null` when no approved runs). */
  firstPassRate: number | null;
  /** Mean round across approved runs (`null` when no approved runs). */
  avgApprovedRounds: number | null;
  /** Share of all runs in the period with `round > 1` (`null` when no runs). */
  multiRoundReworkRate: number | null;
}

export interface BeforeAfterMetrics {
  pivotMs: number | null;
  before: RelayPeriodMetrics;
  after: RelayPeriodMetrics;
  /** `after - before`; positive means improvement. */
  firstPassRateDelta: number | null;
  /** `after - before`; negative means improvement. */
  avgApprovedRoundsDelta: number | null;
  /** `after - before`; negative means improvement. */
  multiRoundReworkRateDelta: number | null;
}

type RelayMetricSample = Pick<
  WorkspaceRelaySummary,
  "id" | "stage" | "round" | "created_at" | "updated_at"
>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return ms;
}

function parseManualMilestones(settings: unknown): ManualAbMilestone[] {
  if (!isPlainObject(settings)) return [];
  const raw = settings.relay_ab_milestones;
  if (!Array.isArray(raw)) return [];

  const result: ManualAbMilestone[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const timestamp =
      typeof item.timestamp === "string" ? item.timestamp.trim() : "";
    if (!id || !label || parseTimestampMs(timestamp) === null) continue;
    const note = typeof item.note === "string" ? item.note.trim() : "";
    const kind: PromptSkillMilestoneKind =
      item.kind === "skill" ? "skill" : "prompt";
    result.push({ id, label, note, kind, timestamp });
  }
  return result;
}

/**
 * Normalizes and sorts workspace prompt/skill tuning milestones newest-first:
 * 8+2 system agents (`updated_at`), workspace skills (`created_at`/`updated_at`,
 * deduped within a short window), and user-recorded manual checkpoints stored
 * under `workspace.settings.relay_ab_milestones`.
 */
export function buildPromptSkillMilestones({
  agents = [],
  skills = [],
  settings,
}: BuildPromptSkillMilestonesInput): PromptSkillMilestone[] {
  const items: PromptSkillMilestone[] = [];

  for (const agent of agents) {
    if (!agent.system_key || !RELAY_SYSTEM_KEYS.has(agent.system_key)) continue;
    const updatedMs = parseTimestampMs(agent.updated_at);
    const createdMs = parseTimestampMs(agent.created_at);
    const timestampMs = updatedMs ?? createdMs;
    if (timestampMs === null) continue;
    const timestamp =
      updatedMs !== null ? agent.updated_at.trim() : agent.created_at.trim();
    items.push({
      id: `agent:${agent.id}`,
      label: agent.name.trim() || agent.system_key,
      note: "",
      source: "agent",
      kind: "prompt",
      timestamp,
      timestampMs,
      readonly: true,
      systemKey: agent.system_key,
    });
  }

  for (const skill of skills) {
    const createdMs = parseTimestampMs(skill.created_at);
    const updatedMs = parseTimestampMs(skill.updated_at);
    if (createdMs === null && updatedMs === null) continue;
    const label = skill.name.trim() || skill.id;

    if (
      createdMs !== null &&
      updatedMs !== null &&
      Math.abs(updatedMs - createdMs) > SKILL_DEDUPE_WINDOW_MS
    ) {
      items.push({
        id: `skill:${skill.id}:created`,
        label,
        note: "",
        source: "skill",
        kind: "skill",
        timestamp: skill.created_at.trim(),
        timestampMs: createdMs,
        readonly: true,
        action: "created",
      });
      items.push({
        id: `skill:${skill.id}:updated`,
        label,
        note: "",
        source: "skill",
        kind: "skill",
        timestamp: skill.updated_at.trim(),
        timestampMs: updatedMs,
        readonly: true,
        action: "updated",
      });
    } else {
      const timestampMs = updatedMs ?? createdMs ?? 0;
      const timestamp =
        updatedMs !== null ? skill.updated_at.trim() : skill.created_at.trim();
      const action: SkillMilestoneAction =
        createdMs !== null && updatedMs !== null && updatedMs > createdMs
          ? "updated"
          : "created";
      items.push({
        id: `skill:${skill.id}`,
        label,
        note: "",
        source: "skill",
        kind: "skill",
        timestamp,
        timestampMs,
        readonly: true,
        action,
      });
    }
  }

  for (const manual of parseManualMilestones(settings)) {
    const timestampMs = parseTimestampMs(manual.timestamp);
    if (timestampMs === null) continue;
    items.push({
      id: manual.id,
      label: manual.label,
      note: manual.note,
      source: "manual",
      kind: manual.kind,
      timestamp: manual.timestamp,
      timestampMs,
      readonly: false,
    });
  }

  return items.sort(
    (a, b) => b.timestampMs - a.timestampMs || a.id.localeCompare(b.id),
  );
}

function summarizePeriod(runs: readonly RelayMetricSample[]): RelayPeriodMetrics {
  const totalCount = runs.length;
  let approvedCount = 0;
  let firstPassApprovedCount = 0;
  let approvedRoundSum = 0;
  let approvedRoundCount = 0;
  let multiRoundReworkCount = 0;

  for (const run of runs) {
    const hasValidRound = Number.isFinite(run.round);
    if (hasValidRound && run.round > 1) {
      multiRoundReworkCount += 1;
    }
    if (run.stage === "approved") {
      approvedCount += 1;
      if (hasValidRound && run.round === 1) {
        firstPassApprovedCount += 1;
      }
      if (hasValidRound) {
        approvedRoundSum += run.round;
        approvedRoundCount += 1;
      }
    }
  }

  return {
    totalCount,
    approvedCount,
    firstPassApprovedCount,
    multiRoundReworkCount,
    firstPassRate:
      approvedCount > 0 ? firstPassApprovedCount / approvedCount : null,
    avgApprovedRounds:
      approvedRoundCount > 0 ? approvedRoundSum / approvedRoundCount : null,
    multiRoundReworkRate:
      totalCount > 0 ? multiRoundReworkCount / totalCount : null,
  };
}

/**
 * Splits relay runs into Before (`< pivot`) and After (`>= pivot`) groups and
 * computes comparative KPIs. Uses `created_at` and falls back to `updated_at`
 * when `created_at` is absent or unparseable; runs without either are skipped.
 */
export function computeBeforeAfterMetrics(
  relays: readonly RelayMetricSample[],
  pivotTimestamp: string | number,
): BeforeAfterMetrics {
  const pivotMs =
    typeof pivotTimestamp === "number"
      ? Number.isFinite(pivotTimestamp)
        ? pivotTimestamp
        : null
      : parseTimestampMs(pivotTimestamp);

  if (pivotMs === null) {
    const empty = summarizePeriod([]);
    return {
      pivotMs: null,
      before: empty,
      after: empty,
      firstPassRateDelta: null,
      avgApprovedRoundsDelta: null,
      multiRoundReworkRateDelta: null,
    };
  }

  const beforeRuns: RelayMetricSample[] = [];
  const afterRuns: RelayMetricSample[] = [];

  for (const relay of relays) {
    const runMs =
      parseTimestampMs(relay.created_at) ?? parseTimestampMs(relay.updated_at);
    if (runMs === null) continue;
    if (runMs < pivotMs) beforeRuns.push(relay);
    else afterRuns.push(relay);
  }

  const before = summarizePeriod(beforeRuns);
  const after = summarizePeriod(afterRuns);

  return {
    pivotMs,
    before,
    after,
    firstPassRateDelta:
      before.firstPassRate !== null && after.firstPassRate !== null
        ? after.firstPassRate - before.firstPassRate
        : null,
    avgApprovedRoundsDelta:
      before.avgApprovedRounds !== null && after.avgApprovedRounds !== null
        ? after.avgApprovedRounds - before.avgApprovedRounds
        : null,
    multiRoundReworkRateDelta:
      before.multiRoundReworkRate !== null &&
      after.multiRoundReworkRate !== null
        ? after.multiRoundReworkRate - before.multiRoundReworkRate
        : null,
  };
}

function formatUtcTimestamp(timestampMs: number): string {
  return `${new Date(timestampMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function formatPercentOrDash(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${Math.round(ratio * 100)}%`;
}

function formatRoundsOrDash(rounds: number | null): string {
  if (rounds === null || !Number.isFinite(rounds)) return "—";
  return rounds.toFixed(1);
}

function createMilestoneId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `ab-${crypto.randomUUID()}`;
  }
  return `ab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

interface DeltaBadgeDisplay {
  text: string;
  tone: "positive" | "negative" | "neutral";
  direction: "up" | "down" | "flat";
}

function buildPercentDelta(
  delta: number | null,
  higherIsBetter: boolean,
): DeltaBadgeDisplay | null {
  if (delta === null || !Number.isFinite(delta)) return null;
  const pct = Math.round(delta * 100);
  if (pct === 0) {
    return { text: "0%", tone: "neutral", direction: "flat" };
  }
  const improved = higherIsBetter ? pct > 0 : pct < 0;
  return {
    text: pct > 0 ? `+${pct}%` : `${pct}%`,
    tone: improved ? "positive" : "negative",
    direction: pct > 0 ? "up" : "down",
  };
}

function buildRoundsDelta(delta: number | null): DeltaBadgeDisplay | null {
  if (delta === null || !Number.isFinite(delta)) return null;
  const rounded = Math.round(delta * 10) / 10;
  if (rounded === 0) {
    return { text: "0.0", tone: "neutral", direction: "flat" };
  }
  const improved = rounded < 0;
  return {
    text: rounded > 0 ? `+${rounded.toFixed(1)}` : rounded.toFixed(1),
    tone: improved ? "positive" : "negative",
    direction: rounded > 0 ? "up" : "down",
  };
}

function deltaToneClass(tone: DeltaBadgeDisplay["tone"]): string {
  if (tone === "positive") return "border-success/40 bg-success/10 text-success";
  if (tone === "negative") {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  return "border-border bg-muted/40 text-muted-foreground";
}

export function RelayPromptAbCard({ wsId }: { wsId: string }) {
  const { i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const queryClient = useQueryClient();

  const agentsQuery = useQuery({
    ...agentListOptions(wsId),
    enabled: Boolean(wsId),
  });
  const skillsQuery = useQuery({
    ...skillListOptions(wsId),
    enabled: Boolean(wsId),
  });
  const workspacesQuery = useQuery({
    ...workspaceListOptions(),
    enabled: Boolean(wsId),
  });
  const { relays } = useWorkspaceRelayMap(wsId);

  const currentWorkspace = useMemo(
    () => workspacesQuery.data?.find((ws) => ws.id === wsId) ?? null,
    [workspacesQuery.data, wsId],
  );

  const milestones = useMemo(
    () =>
      buildPromptSkillMilestones({
        agents: agentsQuery.data,
        skills: skillsQuery.data,
        settings: currentWorkspace?.settings,
      }),
    [agentsQuery.data, skillsQuery.data, currentWorkspace?.settings],
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [labelDraft, setLabelDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [kindDraft, setKindDraft] = useState<PromptSkillMilestoneKind>("prompt");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const selectedMilestone = useMemo(() => {
    if (milestones.length === 0) return null;
    if (selectedId) {
      const matched = milestones.find((item) => item.id === selectedId);
      if (matched) return matched;
    }
    return milestones[0] ?? null;
  }, [milestones, selectedId]);

  const comparison = useMemo(
    () =>
      selectedMilestone
        ? computeBeforeAfterMetrics(relays, selectedMilestone.timestampMs)
        : null,
    [relays, selectedMilestone],
  );

  const copy = useMemo(
    () =>
      isZh
        ? {
            title: "Prompt & Skill A/B 调优对比",
            subtitle:
              "自动汇总 8+2 角色更新、Skill 变更与手动打点，对比节点前后接力质量。",
            empty: "暂无调优节点，请在下方记录一个 Prompt 或 Skill 检查点。",
            timelineLabel: "调优时间线节点",
            beforeLabel: "节点前 (< T)",
            afterLabel: "节点后 (≥ T)",
            sourceAgent: "智能体更新",
            sourceSkillCreated: "Skill 创建",
            sourceSkillUpdated: "Skill 更新",
            sourceManualPrompt: "手动 · Prompt",
            sourceManualSkill: "手动 · Skill",
            readOnlyTag: "自动采集",
            deleteAriaPrefix: "删除调优节点",
            samplesLabel: "样本数（通过 / 总数）",
            firstPassLabel: "一次通过率（占已通过单）",
            avgRoundsLabel: "平均通过轮次（已通过单）",
            reworkLabel: "多轮返工占比（round > 1 / 总单数）",
            formTitle: "记录调优节点",
            kindGroupLabel: "调优类型",
            kindPrompt: "Prompt",
            kindSkill: "Skill",
            labelPlaceholder: "标签名（必填，如 v2 评审清单）",
            labelAria: "调优节点标签名",
            notePlaceholder: "备注（可选）",
            noteAria: "调优节点备注",
            submit: "打点记录",
            submitting: "保存中...",
            toastAdded: "调优节点已记录。",
            toastDeleted: "调优节点已删除。",
            toastLabelRequired: "请输入调优节点标签名。",
            toastSaveFailed: "保存调优节点失败。",
            toastDeleteFailed: "删除调优节点失败。",
            toastWorkspaceMissing: "工作区设置尚未加载，请稍后重试。",
            arrowSep: "→",
          }
        : {
            title: "Prompt & Skill A/B Telemetry",
            subtitle:
              "Aggregates 8+2 agent updates, skill changes, and manual checkpoints to compare relay quality before vs. after.",
            empty:
              "No tuning checkpoints yet. Mark a Prompt or Skill checkpoint below to start comparing.",
            timelineLabel: "Tuning timeline checkpoints",
            beforeLabel: "Before (< T)",
            afterLabel: "After (≥ T)",
            sourceAgent: "Agent updated",
            sourceSkillCreated: "Skill created",
            sourceSkillUpdated: "Skill updated",
            sourceManualPrompt: "Manual · Prompt",
            sourceManualSkill: "Manual · Skill",
            readOnlyTag: "Auto",
            deleteAriaPrefix: "Delete checkpoint",
            samplesLabel: "Samples (approved / total)",
            firstPassLabel: "First-pass rate (of approved)",
            avgRoundsLabel: "Avg approved rounds",
            reworkLabel: "Multi-round rework (round > 1 / all)",
            formTitle: "Mark Checkpoint",
            kindGroupLabel: "Checkpoint type",
            kindPrompt: "Prompt",
            kindSkill: "Skill",
            labelPlaceholder: "Label (required, e.g. v2 review rubric)",
            labelAria: "Checkpoint label",
            notePlaceholder: "Note (optional)",
            noteAria: "Checkpoint note",
            submit: "Mark",
            submitting: "Saving...",
            toastAdded: "Checkpoint saved.",
            toastDeleted: "Checkpoint removed.",
            toastLabelRequired: "Enter a checkpoint label.",
            toastSaveFailed: "Failed to save checkpoint.",
            toastDeleteFailed: "Failed to remove checkpoint.",
            toastWorkspaceMissing:
              "Workspace settings are still loading. Try again shortly.",
            arrowSep: "→",
          },
    [isZh],
  );

  const sourceBadgeLabel = (item: PromptSkillMilestone): string => {
    if (item.source === "agent") return copy.sourceAgent;
    if (item.source === "skill") {
      return item.action === "updated"
        ? copy.sourceSkillUpdated
        : copy.sourceSkillCreated;
    }
    return item.kind === "skill"
      ? copy.sourceManualSkill
      : copy.sourceManualPrompt;
  };

  const persistMilestones = async (
    nextManualMilestones: ManualAbMilestone[],
  ): Promise<boolean> => {
    if (!currentWorkspace) {
      toast.error(copy.toastWorkspaceMissing);
      return false;
    }
    const existingSettings = isPlainObject(currentWorkspace.settings)
      ? currentWorkspace.settings
      : {};
    const updated = await api.updateWorkspace(wsId, {
      settings: {
        ...existingSettings,
        relay_ab_milestones: nextManualMilestones,
      },
    });
    queryClient.setQueryData(
      workspaceKeys.list(),
      (old: Workspace[] | undefined) =>
        old?.map((ws) => (ws.id === updated.id ? updated : ws)),
    );
    return true;
  };

  const handleAddMilestone = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || deletingId) return;
    const trimmedLabel = labelDraft.trim();
    if (!trimmedLabel) {
      toast.error(copy.toastLabelRequired);
      return;
    }
    const existingManual = parseManualMilestones(currentWorkspace?.settings);
    const created: ManualAbMilestone = {
      id: createMilestoneId(),
      label: trimmedLabel,
      note: noteDraft.trim(),
      kind: kindDraft,
      timestamp: new Date().toISOString(),
    };

    setSaving(true);
    try {
      const ok = await persistMilestones([...existingManual, created]);
      if (!ok) return;
      setSelectedId(created.id);
      setLabelDraft("");
      setNoteDraft("");
      toast.success(copy.toastAdded);
    } catch (error) {
      const msg =
        error instanceof Error && error.message
          ? error.message
          : copy.toastSaveFailed;
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteMilestone = async (targetId: string) => {
    if (deletingId || saving) return;
    if (!currentWorkspace) {
      toast.error(copy.toastWorkspaceMissing);
      return;
    }
    const existingManual = parseManualMilestones(currentWorkspace.settings);
    const nextManual = existingManual.filter((item) => item.id !== targetId);

    setDeletingId(targetId);
    try {
      const ok = await persistMilestones(nextManual);
      if (!ok) return;
      if (selectedId === targetId) setSelectedId(null);
      toast.success(copy.toastDeleted);
    } catch (error) {
      const msg =
        error instanceof Error && error.message
          ? error.message
          : copy.toastDeleteFailed;
      toast.error(msg);
    } finally {
      setDeletingId(null);
    }
  };

  const renderMilestoneIcon = (item: PromptSkillMilestone) => {
    if (item.source === "agent") {
      return <Clock className="size-3 shrink-0" aria-hidden />;
    }
    if (item.source === "skill") {
      return <Sparkles className="size-3 shrink-0" aria-hidden />;
    }
    return <Flag className="size-3 shrink-0" aria-hidden />;
  };

  const renderDeltaBadge = (
    badge: DeltaBadgeDisplay | null,
    testId: string,
  ) => {
    if (!badge) return null;
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-0.5 rounded-md border px-1.5 py-0.5 font-mono text-caption font-medium tabular-nums ${deltaToneClass(
          badge.tone,
        )}`}
        data-testid={testId}
        data-delta-tone={badge.tone}
      >
        {badge.direction === "up" ? (
          <ArrowUp className="size-3 shrink-0" aria-hidden />
        ) : badge.direction === "down" ? (
          <ArrowDown className="size-3 shrink-0" aria-hidden />
        ) : null}
        <span>{badge.text}</span>
      </span>
    );
  };

  const firstPassDelta = comparison
    ? buildPercentDelta(comparison.firstPassRateDelta, true)
    : null;
  const avgRoundsDelta = comparison
    ? buildRoundsDelta(comparison.avgApprovedRoundsDelta)
    : null;
  const reworkDelta = comparison
    ? buildPercentDelta(comparison.multiRoundReworkRateDelta, false)
    : null;

  const isSubmitDisabled =
    saving || Boolean(deletingId) || !labelDraft.trim() || !currentWorkspace;

  return (
    <section
      className="min-w-0 space-y-3 rounded-md border bg-background/60 p-3"
      data-testid="relay-prompt-ab-card"
    >
      <div className="min-w-0 space-y-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles className="size-4 shrink-0 text-primary" aria-hidden />
          <h3 className="truncate text-label font-medium">{copy.title}</h3>
        </div>
        <p className="text-caption text-muted-foreground">{copy.subtitle}</p>
      </div>

      {milestones.length === 0 ? (
        <div
          className="rounded-md border border-dashed bg-muted/20 px-3 py-4 text-center text-caption text-muted-foreground"
          data-testid="relay-ab-empty"
        >
          {copy.empty}
        </div>
      ) : (
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label={copy.timelineLabel}
          data-testid="relay-ab-timeline"
        >
          {milestones.map((item) => {
            const isSelected = selectedMilestone?.id === item.id;
            const deleteAria = `${copy.deleteAriaPrefix} ${item.label}`;
            const timeLabel = formatUtcTimestamp(item.timestampMs);
            const sourceText = sourceBadgeLabel(item);
            const isDeleting = deletingId === item.id;

            return (
              <div
                key={item.id}
                className={`inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-1 text-caption transition-colors ${
                  isSelected
                    ? "border-primary/60 bg-primary/10 text-foreground"
                    : "border-border bg-muted/30 text-muted-foreground hover:bg-muted/60"
                }`}
                data-testid={`relay-ab-milestone-${item.id}`}
              >
                <button
                  type="button"
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  aria-pressed={isSelected}
                  title={timeLabel}
                  onClick={() => setSelectedId(item.id)}
                >
                  {renderMilestoneIcon(item)}
                  <span className="max-w-[160px] truncate font-medium">
                    {item.label}
                  </span>
                  <span className="shrink-0 rounded-sm bg-background/70 px-1 py-0.5 text-caption text-muted-foreground">
                    {sourceText}
                  </span>
                  <span className="hidden shrink-0 font-mono text-caption tabular-nums sm:inline">
                    {timeLabel}
                  </span>
                </button>
                {item.readonly ? (
                  <span className="sr-only">{copy.readOnlyTag}</span>
                ) : (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="shrink-0 text-muted-foreground hover:text-destructive"
                    aria-label={deleteAria}
                    disabled={isDeleting || saving}
                    data-testid={`relay-ab-delete-${item.id}`}
                    onClick={() => void handleDeleteMilestone(item.id)}
                  >
                    {isDeleting ? (
                      <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
                    ) : (
                      <Trash2 className="size-3" aria-hidden />
                    )}
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {selectedMilestone && comparison ? (
        <div className="min-w-0 space-y-2" data-testid="relay-ab-comparison">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-caption">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="truncate font-medium text-foreground">
                {selectedMilestone.label}
              </span>
              <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                {formatUtcTimestamp(selectedMilestone.timestampMs)}
              </span>
              {selectedMilestone.note ? (
                <span className="truncate text-muted-foreground">
                  {selectedMilestone.note}
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2 text-muted-foreground">
              <span>{copy.beforeLabel}</span>
              <span aria-hidden>{copy.arrowSep}</span>
              <span>{copy.afterLabel}</span>
            </div>
          </div>

          <div className="grid min-w-0 grid-cols-2 gap-2 lg:grid-cols-4">
            <div
              className="min-w-0 space-y-1 rounded-md border bg-background/80 px-3 py-2"
              data-testid="relay-ab-stat-samples"
            >
              <p className="truncate text-caption text-muted-foreground">
                {copy.samplesLabel}
              </p>
              <p className="font-mono text-body font-semibold tabular-nums">
                <span>
                  {`${comparison.before.approvedCount} / ${comparison.before.totalCount}`}
                </span>
                <span className="mx-1.5 text-muted-foreground" aria-hidden>
                  {copy.arrowSep}
                </span>
                <span>
                  {`${comparison.after.approvedCount} / ${comparison.after.totalCount}`}
                </span>
              </p>
            </div>

            <div
              className="min-w-0 space-y-1 rounded-md border bg-background/80 px-3 py-2"
              data-testid="relay-ab-stat-first-pass"
            >
              <p className="truncate text-caption text-muted-foreground">
                {copy.firstPassLabel}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <p className="font-mono text-body font-semibold tabular-nums">
                  <span>{formatPercentOrDash(comparison.before.firstPassRate)}</span>
                  <span className="mx-1.5 text-muted-foreground" aria-hidden>
                    {copy.arrowSep}
                  </span>
                  <span>{formatPercentOrDash(comparison.after.firstPassRate)}</span>
                </p>
                {renderDeltaBadge(firstPassDelta, "relay-ab-delta-first-pass")}
              </div>
            </div>

            <div
              className="min-w-0 space-y-1 rounded-md border bg-background/80 px-3 py-2"
              data-testid="relay-ab-stat-avg-rounds"
            >
              <p className="truncate text-caption text-muted-foreground">
                {copy.avgRoundsLabel}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <p className="font-mono text-body font-semibold tabular-nums">
                  <span>
                    {formatRoundsOrDash(comparison.before.avgApprovedRounds)}
                  </span>
                  <span className="mx-1.5 text-muted-foreground" aria-hidden>
                    {copy.arrowSep}
                  </span>
                  <span>
                    {formatRoundsOrDash(comparison.after.avgApprovedRounds)}
                  </span>
                </p>
                {renderDeltaBadge(avgRoundsDelta, "relay-ab-delta-avg-rounds")}
              </div>
            </div>

            <div
              className="min-w-0 space-y-1 rounded-md border bg-background/80 px-3 py-2"
              data-testid="relay-ab-stat-rework"
            >
              <p className="truncate text-caption text-muted-foreground">
                {copy.reworkLabel}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <p className="font-mono text-body font-semibold tabular-nums">
                  <span>
                    {formatPercentOrDash(comparison.before.multiRoundReworkRate)}
                  </span>
                  <span className="mx-1.5 text-muted-foreground" aria-hidden>
                    {copy.arrowSep}
                  </span>
                  <span>
                    {formatPercentOrDash(comparison.after.multiRoundReworkRate)}
                  </span>
                </p>
                {renderDeltaBadge(reworkDelta, "relay-ab-delta-rework")}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <form
        className="min-w-0 space-y-2 rounded-md border bg-muted/20 p-2.5"
        data-testid="relay-ab-form"
        onSubmit={(event) => void handleAddMilestone(event)}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span className="text-caption font-medium text-foreground">
            {copy.formTitle}
          </span>
          <div
            className="inline-flex items-center gap-1 rounded-md border bg-background p-0.5"
            role="group"
            aria-label={copy.kindGroupLabel}
          >
            <Button
              type="button"
              size="xs"
              variant={kindDraft === "prompt" ? "secondary" : "ghost"}
              aria-pressed={kindDraft === "prompt"}
              onClick={() => setKindDraft("prompt")}
            >
              {copy.kindPrompt}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={kindDraft === "skill" ? "secondary" : "ghost"}
              aria-pressed={kindDraft === "skill"}
              onClick={() => setKindDraft("skill")}
            >
              {copy.kindSkill}
            </Button>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
          <Input
            type="text"
            className="min-w-0 flex-1"
            aria-label={copy.labelAria}
            placeholder={copy.labelPlaceholder}
            value={labelDraft}
            onChange={(event) => setLabelDraft(event.target.value)}
            data-testid="relay-ab-input-label"
          />
          <Input
            type="text"
            className="min-w-0 flex-1"
            aria-label={copy.noteAria}
            placeholder={copy.notePlaceholder}
            value={noteDraft}
            onChange={(event) => setNoteDraft(event.target.value)}
            data-testid="relay-ab-input-note"
          />
          <Button
            type="submit"
            size="sm"
            className="shrink-0"
            disabled={isSubmitDisabled}
            aria-busy={saving || undefined}
            data-testid="relay-ab-submit"
          >
            {saving ? (
              <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
            ) : (
              <Plus className="size-3.5" aria-hidden />
            )}
            <span>{saving ? copy.submitting : copy.submit}</span>
          </Button>
        </div>
      </form>
    </section>
  );
}
