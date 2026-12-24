"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  Layers,
  Loader2,
  Sparkles,
  Zap,
} from "@multica/ui/icons";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import { runtimeDisplayName, runtimeModelsOptions } from "@multica/core/runtimes";
import type {
  Agent,
  AgentRuntime,
  ApplyRelayTeamTierRequest,
  ApplyRelayTeamTierResponse,
  RelayTeamTierName,
  RelayTeamTierRole,
  RuntimeModel,
} from "@multica/core/types";
import { cacheAgentResponse } from "@multica/core/workspace/queries";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@multica/ui/components/ui/alert-dialog";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@multica/ui/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";

const RELAY_ROLE_ORDER: readonly RelayTeamTierRole[] = [
  "manager",
  "lead",
  "coder",
  "reviewer",
];

const RELAY_SYSTEM_KEY_TO_ROLE: Record<string, RelayTeamTierRole> = {
  relay_manager: "manager",
  relay_lead: "lead",
  relay_coder: "coder",
  relay_reviewer: "reviewer",
};

const PRESET_TIERS = ["economy", "balanced", "flagship"] as const;
type PresetTierName = (typeof PRESET_TIERS)[number];

const CONCURRENCY_OPTIONS = [1, 2, 3, 4] as const;

const DEFAULT_MODEL_SENTINEL = "__runtime_default__";

export interface RelayTeamTierDraftEntry {
  runtime_id: string;
  model: string;
  max_concurrent_tasks: number;
}

export type RelayTeamTierDraft = Partial<
  Record<RelayTeamTierRole, RelayTeamTierDraftEntry>
>;

export interface RelayTeamTierCardProps {
  agents: Agent[];
  runtimes: AgentRuntime[];
  canManage: boolean;
  wsId?: string;
  workspaceSlug?: string;
  onApplied?: (response: ApplyRelayTeamTierResponse) => void;
}

function clampConcurrency(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(4, Math.max(1, Math.round(value)));
}

function indexRelayAgentsByRole(
  agents: Agent[],
): Partial<Record<RelayTeamTierRole, Agent>> {
  const byRole: Partial<Record<RelayTeamTierRole, Agent>> = {};
  for (const agent of agents) {
    if (agent.archived_at || !agent.system_key) continue;
    const role = RELAY_SYSTEM_KEY_TO_ROLE[agent.system_key];
    if (role && !byRole[role]) {
      byRole[role] = agent;
    }
  }
  return byRole;
}

function buildInitialDraft(
  roleAgents: Partial<Record<RelayTeamTierRole, Agent>>,
): RelayTeamTierDraft {
  const draft: RelayTeamTierDraft = {};
  for (const role of RELAY_ROLE_ORDER) {
    const agent = roleAgents[role];
    if (!agent) continue;
    draft[role] = {
      runtime_id: agent.runtime_id,
      model: agent.model ?? "",
      max_concurrent_tasks: clampConcurrency(agent.max_concurrent_tasks),
    };
  }
  return draft;
}

function pickModelForTier(
  tier: PresetTierName,
  models: RuntimeModel[],
  currentModel: string,
  sameRuntime: boolean,
): string {
  if (models.length === 0) {
    return tier === "balanced" && sameRuntime ? currentModel : "";
  }
  if (tier === "economy") {
    return models[models.length - 1]?.id ?? "";
  }
  if (tier === "flagship") {
    return models[0]?.id ?? "";
  }
  return models[Math.floor((models.length - 1) / 2)]?.id ?? "";
}

/**
 * Computes a preset tier draft purely from the workspace's online runtimes and
 * their dynamically discovered model lists — no model IDs are hardcoded.
 */
export function buildRelayTeamTierDraft(
  tier: PresetTierName,
  roleAgents: Partial<Record<RelayTeamTierRole, Agent>>,
  eligibleRuntimes: AgentRuntime[],
  modelsByRuntimeId: Record<string, RuntimeModel[]>,
): RelayTeamTierDraft {
  const draft: RelayTeamTierDraft = {};
  const eligibleIds = new Set(eligibleRuntimes.map((rt) => rt.id));
  const primaryRuntime = eligibleRuntimes[0];
  const secondaryRuntime = eligibleRuntimes[1];

  for (const role of RELAY_ROLE_ORDER) {
    const agent = roleAgents[role];
    if (!agent) continue;

    let runtimeId = eligibleIds.has(agent.runtime_id)
      ? agent.runtime_id
      : (primaryRuntime?.id ?? agent.runtime_id);

    // Flagship pairs coder and reviewer across distinct online runtimes when
    // more than one eligible runtime is available.
    if (tier === "flagship" && primaryRuntime && secondaryRuntime) {
      runtimeId = role === "reviewer" ? secondaryRuntime.id : primaryRuntime.id;
    }

    const models = modelsByRuntimeId[runtimeId] ?? [];
    const model = pickModelForTier(
      tier,
      models,
      agent.model ?? "",
      runtimeId === agent.runtime_id,
    );
    const maxConcurrent =
      tier === "economy" ? 1 : role === "coder" ? 2 : 1;

    draft[role] = {
      runtime_id: runtimeId,
      model,
      max_concurrent_tasks: maxConcurrent,
    };
  }
  return draft;
}

const TIER_ICONS: Record<PresetTierName, typeof Zap> = {
  economy: Zap,
  balanced: Layers,
  flagship: Sparkles,
};

export function RelayTeamTierCard({
  agents,
  runtimes,
  canManage,
  wsId,
  workspaceSlug,
  onApplied,
}: RelayTeamTierCardProps) {
  const { t } = useT("agents");
  const queryClient = useQueryClient();

  const roleAgents = useMemo(() => indexRelayAgentsByRole(agents), [agents]);
  const activeRoles = useMemo(
    () => RELAY_ROLE_ORDER.filter((role) => roleAgents[role] !== undefined),
    [roleAgents],
  );

  // Exclude offline and qoder_cloud runtimes to match backend validation.
  const eligibleRuntimes = useMemo(
    () =>
      runtimes.filter(
        (rt) => rt.status === "online" && rt.provider !== "qoder_cloud",
      ),
    [runtimes],
  );
  const eligibleRuntimeIds = useMemo(
    () => new Set(eligibleRuntimes.map((rt) => rt.id)),
    [eligibleRuntimes],
  );

  const modelQueries = useQueries({
    queries: eligibleRuntimes.map((rt) =>
      runtimeModelsOptions(rt.id, workspaceSlug),
    ),
  });

  const modelsByRuntimeId = useMemo(() => {
    const map: Record<string, RuntimeModel[]> = {};
    eligibleRuntimes.forEach((rt, idx) => {
      const data = modelQueries[idx]?.data;
      map[rt.id] = data?.supported === false ? [] : (data?.models ?? []);
    });
    return map;
  }, [eligibleRuntimes, modelQueries]);

  const initialDraft = useMemo(
    () => buildInitialDraft(roleAgents),
    [roleAgents],
  );
  const agentSnapshotKey = useMemo(
    () =>
      activeRoles
        .map((role) => {
          const a = roleAgents[role]!;
          return `${role}:${a.id}:${a.runtime_id}:${a.model}:${a.max_concurrent_tasks}`;
        })
        .join("|"),
    [activeRoles, roleAgents],
  );

  const [draft, setDraft] = useState<RelayTeamTierDraft>(initialDraft);
  const [selectedTier, setSelectedTier] = useState<RelayTeamTierName>("custom");
  const [confirmOpen, setConfirmOpen] = useState(false);

  const lastSnapshotKeyRef = useRef(agentSnapshotKey);
  useEffect(() => {
    if (lastSnapshotKeyRef.current !== agentSnapshotKey) {
      lastSnapshotKeyRef.current = agentSnapshotKey;
      setDraft(initialDraft);
      setSelectedTier("custom");
    }
  }, [agentSnapshotKey, initialDraft]);

  const onAppliedRef = useRef(onApplied);
  onAppliedRef.current = onApplied;
  const wsIdRef = useRef(wsId);
  wsIdRef.current = wsId;
  const tRef = useRef(t);
  tRef.current = t;

  // Keep toasts and follow-up work on useMutation's own callbacks so they
  // still run if the caller unmounts while the atomic switch is in flight.
  const applyMutation = useMutation({
    mutationFn: (payload: ApplyRelayTeamTierRequest) =>
      api.applyRelayTeamTier(payload),
    onSuccess: (response, variables) => {
      const targetWsId = wsIdRef.current;
      if (targetWsId) {
        for (const updated of response.updated_agents) {
          cacheAgentResponse(queryClient, targetWsId, updated);
        }
      }
      setConfirmOpen(false);
      onAppliedRef.current?.(response);
      const resolvedTier = response.tier_name ?? variables.tier_name ?? "custom";
      toast.success(
        tRef.current(($) => $.relay_team_tier.success_toast, {
          tier: tierLabel(tRef.current, resolvedTier),
          count: response.updated_agents.length,
        }),
      );
    },
    onError: (error) => {
      setConfirmOpen(false);
      toast.error(
        error instanceof Error && error.message.trim()
          ? error.message
          : tRef.current(($) => $.relay_team_tier.error_toast),
      );
    },
  });

  const hasChanges = useMemo(
    () =>
      activeRoles.some((role) => {
        const cur = roleAgents[role]!;
        const next = draft[role];
        if (!next) return false;
        return (
          next.runtime_id !== cur.runtime_id ||
          next.model !== (cur.model ?? "") ||
          next.max_concurrent_tasks !== clampConcurrency(cur.max_concurrent_tasks)
        );
      }),
    [activeRoles, draft, roleAgents],
  );

  const allRuntimesEligible = useMemo(
    () =>
      activeRoles.every((role) => {
        const next = draft[role];
        return Boolean(next && eligibleRuntimeIds.has(next.runtime_id));
      }),
    [activeRoles, draft, eligibleRuntimeIds],
  );

  const canSubmit =
    canManage &&
    activeRoles.length > 0 &&
    eligibleRuntimes.length > 0 &&
    allRuntimesEligible &&
    hasChanges &&
    !applyMutation.isPending;

  const runtimeById = useMemo(() => {
    const map = new Map<string, AgentRuntime>();
    for (const rt of runtimes) map.set(rt.id, rt);
    return map;
  }, [runtimes]);

  const handleSelectPreset = (tier: PresetTierName) => {
    setSelectedTier(tier);
    setDraft(
      buildRelayTeamTierDraft(
        tier,
        roleAgents,
        eligibleRuntimes,
        modelsByRuntimeId,
      ),
    );
  };

  const handleRoleChange = (
    role: RelayTeamTierRole,
    patch: Partial<RelayTeamTierDraftEntry>,
  ) => {
    setSelectedTier("custom");
    setDraft((prev) => {
      const current = prev[role] ?? initialDraft[role];
      if (!current) return prev;
      return {
        ...prev,
        [role]: { ...current, ...patch },
      };
    });
  };

  const handleReset = () => {
    setDraft(initialDraft);
    setSelectedTier("custom");
  };

  const handleConfirmApply = () => {
    const rolesPayload: ApplyRelayTeamTierRequest["roles"] = {};
    for (const role of activeRoles) {
      const entry = draft[role];
      if (!entry) continue;
      rolesPayload[role] = {
        runtime_id: entry.runtime_id,
        model: entry.model,
        max_concurrent_tasks: entry.max_concurrent_tasks,
      };
    }
    applyMutation.mutate({
      tier_name: selectedTier,
      roles: rolesPayload,
    });
  };

  const displayRuntimeName = (id: string): string => {
    const rt = runtimeById.get(id);
    return rt ? runtimeDisplayName(rt) : id;
  };

  const displayModelLabel = (runtimeId: string, modelId: string): string => {
    if (!modelId) return t(($) => $.relay_team_tier.runtime_default_model);
    const found = (modelsByRuntimeId[runtimeId] ?? []).find(
      (m) => m.id === modelId,
    );
    return found?.label || modelId;
  };

  return (
    <Card size="sm" data-testid="relay-team-tier-card">
      <CardHeader>
        <CardTitle>{t(($) => $.relay_team_tier.title)}</CardTitle>
        <CardDescription>
          {t(($) => $.relay_team_tier.description)}
        </CardDescription>
        <CardAction>
          <Badge variant="outline">
            {tierLabel(t, selectedTier)}
          </Badge>
        </CardAction>
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        {!canManage && (
          <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-caption text-muted-foreground">
            <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{t(($) => $.relay_team_tier.admin_only)}</span>
          </div>
        )}

        {activeRoles.length === 0 ? (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.relay_team_tier.no_team)}
          </p>
        ) : (
          <>
            {eligibleRuntimes.length === 0 && (
              <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-caption text-muted-foreground">
                <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
                <span>{t(($) => $.relay_team_tier.no_online_runtimes)}</span>
              </div>
            )}

            <div
              role="group"
              aria-label={t(($) => $.relay_team_tier.title)}
              className="grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {PRESET_TIERS.map((tier) => {
                const Icon = TIER_ICONS[tier];
                const isSelected = selectedTier === tier;
                return (
                  <button
                    key={tier}
                    type="button"
                    aria-pressed={isSelected}
                    disabled={
                      !canManage ||
                      eligibleRuntimes.length === 0 ||
                      applyMutation.isPending
                    }
                    onClick={() => handleSelectPreset(tier)}
                    className={cn(
                      "flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors",
                      "disabled:cursor-not-allowed disabled:opacity-50",
                      isSelected
                        ? "border-primary bg-primary/8 text-foreground"
                        : "border-border bg-surface hover:bg-surface-hover text-foreground",
                    )}
                  >
                    <span className="flex items-center gap-1.5 text-body font-medium">
                      <Icon aria-hidden="true" className="size-3.5" />
                      {t(($) => $.relay_team_tier.tiers[tier].label)}
                    </span>
                    <span className="text-caption text-muted-foreground">
                      {t(($) => $.relay_team_tier.tiers[tier].hint)}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full min-w-[540px] border-collapse text-body">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-left text-caption text-muted-foreground">
                    <th className="px-3 py-1.5 font-medium">
                      {t(($) => $.relay_team_tier.columns.role)}
                    </th>
                    <th className="px-3 py-1.5 font-medium">
                      {t(($) => $.relay_team_tier.columns.runtime)}
                    </th>
                    <th className="px-3 py-1.5 font-medium">
                      {t(($) => $.relay_team_tier.columns.model)}
                    </th>
                    <th className="px-3 py-1.5 font-medium">
                      {t(($) => $.relay_team_tier.columns.concurrency)}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {activeRoles.map((role) => {
                    const entry = draft[role];
                    if (!entry) return null;
                    const roleText = t(($) => $.relay_team_tier.roles[role]);
                    const discoveredModels =
                      modelsByRuntimeId[entry.runtime_id] ?? [];

                    const runtimeItems = eligibleRuntimes.map((rt) => ({
                      value: rt.id,
                      label: runtimeDisplayName(rt),
                    }));
                    if (
                      entry.runtime_id &&
                      !eligibleRuntimeIds.has(entry.runtime_id)
                    ) {
                      runtimeItems.unshift({
                        value: entry.runtime_id,
                        label: displayRuntimeName(entry.runtime_id),
                      });
                    }

                    const modelItems = [
                      {
                        value: DEFAULT_MODEL_SENTINEL,
                        label: t(($) => $.relay_team_tier.runtime_default_model),
                      },
                      ...discoveredModels.map((m) => ({
                        value: m.id,
                        label: m.label || m.id,
                      })),
                    ];
                    if (
                      entry.model &&
                      !discoveredModels.some((m) => m.id === entry.model)
                    ) {
                      modelItems.push({
                        value: entry.model,
                        label: t(($) => $.relay_team_tier.current_custom_model, {
                          model: entry.model,
                        }),
                      });
                    }

                    const selectModelValue =
                      entry.model === "" ? DEFAULT_MODEL_SENTINEL : entry.model;

                    return (
                      <tr key={role} data-testid={`relay-tier-row-${role}`}>
                        <td className="px-3 py-2 align-middle">
                          <span className="font-medium">{roleText}</span>
                        </td>
                        <td className="px-3 py-2 align-middle">
                          <Select
                            items={runtimeItems}
                            value={entry.runtime_id || null}
                            onValueChange={(next) => {
                              if (!next) return;
                              const nextModels = modelsByRuntimeId[next] ?? [];
                              const keepModel = nextModels.some(
                                (m) => m.id === entry.model,
                              )
                                ? entry.model
                                : "";
                              handleRoleChange(role, {
                                runtime_id: next,
                                model: keepModel,
                              });
                            }}
                            disabled={!canManage || applyMutation.isPending}
                          >
                            <SelectTrigger
                              className="w-full min-w-[140px]"
                              aria-label={t(($) => $.relay_team_tier.runtime_aria, {
                                role: roleText,
                              })}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent alignItemWithTrigger={false}>
                              {runtimeItems.map((item) => (
                                <SelectItem
                                  key={item.value}
                                  value={item.value}
                                  disabled={!eligibleRuntimeIds.has(item.value)}
                                >
                                  {item.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </td>
                        <td className="px-3 py-2 align-middle">
                          <Select
                            items={modelItems}
                            value={selectModelValue}
                            onValueChange={(next) => {
                              if (!next) return;
                              handleRoleChange(role, {
                                model:
                                  next === DEFAULT_MODEL_SENTINEL ? "" : next,
                              });
                            }}
                            disabled={!canManage || applyMutation.isPending}
                          >
                            <SelectTrigger
                              className="w-full min-w-[160px]"
                              aria-label={t(($) => $.relay_team_tier.model_aria, {
                                role: roleText,
                              })}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent alignItemWithTrigger={false}>
                              {modelItems.map((item) => (
                                <SelectItem key={item.value} value={item.value}>
                                  {item.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </td>
                        <td className="px-3 py-2 align-middle">
                          <div className="inline-flex items-center gap-1">
                            {CONCURRENCY_OPTIONS.map((value) => {
                              const active = entry.max_concurrent_tasks === value;
                              return (
                                <Button
                                  key={value}
                                  type="button"
                                  size="sm"
                                  variant={active ? "default" : "outline"}
                                  aria-pressed={active}
                                  aria-label={t(
                                    ($) => $.relay_team_tier.concurrency_aria,
                                    { role: roleText, value },
                                  )}
                                  disabled={!canManage || applyMutation.isPending}
                                  onClick={() =>
                                    handleRoleChange(role, {
                                      max_concurrent_tasks: value,
                                    })
                                  }
                                  className="min-w-7 px-2 font-mono tabular-nums"
                                >
                                  {value}
                                </Button>
                              );
                            })}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!hasChanges || applyMutation.isPending}
                onClick={handleReset}
              >
                {t(($) => $.relay_team_tier.reset_action)}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!canSubmit}
                onClick={() => setConfirmOpen(true)}
              >
                {applyMutation.isPending ? (
                  <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                ) : (
                  <Check aria-hidden="true" className="size-3.5" />
                )}
                {applyMutation.isPending
                  ? t(($) => $.relay_team_tier.applying)
                  : t(($) => $.relay_team_tier.apply_action)}
              </Button>
            </div>
          </>
        )}
      </CardContent>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t(($) => $.relay_team_tier.confirm_title, {
                tier: tierLabel(t, selectedTier),
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(($) => $.relay_team_tier.confirm_description)}
            </AlertDialogDescription>
          </AlertDialogHeader>

          <ul className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3 text-caption">
            {activeRoles.map((role) => {
              const entry = draft[role];
              if (!entry) return null;
              return (
                <li
                  key={role}
                  className="flex items-center justify-between gap-3"
                >
                  <span className="font-medium text-foreground">
                    {t(($) => $.relay_team_tier.roles[role])}
                  </span>
                  <span className="truncate font-mono tabular-nums text-muted-foreground">
                    {t(($) => $.relay_team_tier.confirm_summary, {
                      runtime: displayRuntimeName(entry.runtime_id),
                      model: displayModelLabel(entry.runtime_id, entry.model),
                      concurrency: entry.max_concurrent_tasks,
                    })}
                  </span>
                </li>
              );
            })}
          </ul>

          <AlertDialogFooter>
            <AlertDialogCancel disabled={applyMutation.isPending}>
              {t(($) => $.relay_team_tier.confirm_cancel)}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={applyMutation.isPending}
              onClick={handleConfirmApply}
            >
              {applyMutation.isPending
                ? t(($) => $.relay_team_tier.applying)
                : t(($) => $.relay_team_tier.confirm_submit)}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

function tierLabel(
  t: ReturnType<typeof useT<"agents">>["t"],
  tier: RelayTeamTierName,
): string {
  switch (tier) {
    case "economy":
      return t(($) => $.relay_team_tier.tiers.economy.label);
    case "balanced":
      return t(($) => $.relay_team_tier.tiers.balanced.label);
    case "flagship":
      return t(($) => $.relay_team_tier.tiers.flagship.label);
    case "custom":
    default:
      return t(($) => $.relay_team_tier.tiers.custom.label);
  }
}
