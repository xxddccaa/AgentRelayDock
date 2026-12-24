"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Agent, AgentRuntime, MemberWithUser } from "@multica/core/types";
import { providerSupportsMcpConfig } from "@multica/core/agents";
import { useFeatureEnabled } from "@multica/core/config";
import { COMPOSIO_MCP_APPS_FLAG } from "@multica/core/feature-flags";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { agentListOptions } from "@multica/core/workspace/queries";
import { Copy } from "@multica/ui/icons";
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
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { cn } from "@multica/ui/lib/utils";
import { useNavigation } from "../../navigation";
import {
  SettingsCard,
  SettingsRow,
  SettingsSaveState,
  SettingsSection,
  type SettingsSaveStatus,
} from "../../settings/components/settings-layout";
import { SkillsTab } from "./tabs/skills-tab";
import { EnvTab } from "./tabs/env-tab";
import { CustomArgsTab } from "./tabs/custom-args-tab";
import { McpConfigTab } from "./tabs/mcp-config-tab";
import { AgentAppsTab } from "./tabs/agent-apps-tab";
import { QoderAgentTab } from "./tabs/qoder-agent-tab";
import { RuntimeConfigTab } from "./tabs/runtime-config-tab";
import { AgentLifecycleSection } from "./agent-lifecycle-section";
import { AgentDetailInspector } from "./agent-detail-inspector";
import { AgentAccessSettings } from "./agent-access-settings";
import { clearManualDraftForOwner } from "../create/use-manual-draft-sync";
import { useT } from "../../i18n";

export type AdvancedSection =
  | "general"
  | "access"
  | "env"
  | "custom_args"
  | "runtime_config"
  | "skills"
  | "mcp_config"
  | "composio_mcp";

type SectionLabelKey =
  | "general"
  | "access"
  | "environment"
  | "custom_args"
  | "runtime_config"
  | "qoder_agent"
  | "skills"
  | "mcp_config"
  | "composio_mcp";

type SectionDef = { id: AdvancedSection; labelKey: SectionLabelKey };

const SETTINGS_SECTIONS: SectionDef[] = [
  { id: "general", labelKey: "general" },
  { id: "access", labelKey: "access" },
  { id: "env", labelKey: "environment" },
  { id: "custom_args", labelKey: "custom_args" },
  { id: "runtime_config", labelKey: "runtime_config" },
];

const CAPABILITY_SECTIONS: SectionDef[] = [
  { id: "skills", labelKey: "skills" },
  { id: "mcp_config", labelKey: "mcp_config" },
  { id: "composio_mcp", labelKey: "composio_mcp" },
];

const ADVANCED_SECTIONS = new Set<string>(
  [...SETTINGS_SECTIONS, ...CAPABILITY_SECTIONS].map((section) => section.id),
);

export const PARALLEL_CONCURRENCY_TIERS = [1, 2, 3, 4] as const;

const TRAILING_SLOT_SUFFIX_RE = /^(.*)-(\d+)$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Computes the next numbered parallel slot name (e.g. `开发工程师` -> `开发工程师-2`).
 * Strips an existing trailing `-<digits>` suffix so cloning `-2` yields `-3`.
 */
export function nextParallelSlotName(
  baseName: string,
  existingNames: readonly string[],
): string {
  const trimmed = baseName.trim();
  if (!trimmed) return "agent-2";
  const match = TRAILING_SLOT_SUFFIX_RE.exec(trimmed);
  const root = match && match[1]?.trim() ? match[1].trim() : trimmed;
  const suffixRe = new RegExp(`^${escapeRegExp(root)}-(\\d+)$`);
  let maxIndex = 1;
  if (match) {
    const parsed = Number.parseInt(match[2] ?? "", 10);
    if (Number.isSafeInteger(parsed) && parsed > maxIndex) maxIndex = parsed;
  }
  for (const existing of existingNames) {
    const existingMatch = suffixRe.exec(existing.trim());
    if (!existingMatch) continue;
    const parsed = Number.parseInt(existingMatch[1] ?? "", 10);
    if (Number.isSafeInteger(parsed) && parsed > maxIndex) maxIndex = parsed;
  }
  return `${root}-${maxIndex + 1}`;
}

export function isAdvancedSection(value: string | null): value is AdvancedSection {
  return value !== null && ADVANCED_SECTIONS.has(value);
}

interface AgentAdvancedSettingsProps {
  agent: Agent;
  runtime: AgentRuntime | null;
  runtimes: AgentRuntime[];
  members: MemberWithUser[];
  onUpdate: (id: string, data: Record<string, unknown>) => Promise<void>;
  currentUserId: string | null;
  canEdit: boolean;
  /** The open section, or `null` when the dialog is closed. */
  section: AdvancedSection | null;
  onSectionChange: (section: AdvancedSection | null) => void;
  /** Present when the caller may archive or restore this agent. */
  lifecycle?: { onArchive: () => void; onRestore: () => void };
}

/**
 * Every agent setting that is not a section of the page or a property in its
 * panel. Sections the agent's runtime cannot use are not offered, and a
 * section with unsaved edits asks before it is left or closed.
 */
export function AgentAdvancedSettings({
  agent,
  runtime,
  runtimes,
  members,
  onUpdate,
  currentUserId,
  canEdit,
  section,
  onSectionChange,
  lifecycle,
}: AgentAdvancedSettingsProps) {
  const { t } = useT("agents");
  const composioMCPAppsEnabled = useFeatureEnabled(
    COMPOSIO_MCP_APPS_FLAG,
    false,
  );
  const [dirty, setDirty] = useState(false);
  // `undefined` = no pending move; `null` = a pending close.
  const [pending, setPending] = useState<AdvancedSection | null | undefined>(
    undefined,
  );

  const qoderRuntime = runtime?.provider === "qoder_cloud";

  const settingsSections = useMemo(
    () =>
      SETTINGS_SECTIONS.filter((item) => {
        if (qoderRuntime) return item.id !== "env" && item.id !== "custom_args";
        // Env is the only section backed by a secret-bearing endpoint.
        // GET/PUT /api/agents/{id}/env admits the agent owner or a workspace
        // owner/admin (MUL-5438) — the same rule `canEdit` encodes — so
        // showing it to anyone else guarantees a 403 on "Reveal & edit".
        // The server stays the boundary; this only removes a dead entry point.
        if (item.id === "env") return canEdit;
        if (item.id === "runtime_config") return runtime?.provider === "openclaw";
        return true;
      }).map((item) =>
        qoderRuntime && item.id === "runtime_config"
          ? { ...item, labelKey: "qoder_agent" as const }
          : item,
      ),
    [canEdit, qoderRuntime, runtime?.provider],
  );

  const capabilitySections = useMemo(() => {
    if (qoderRuntime) return [];
    const showMcp = runtime ? providerSupportsMcpConfig(runtime.provider) : true;
    const showComposioMcp = composioMCPAppsEnabled && canEdit;
    return CAPABILITY_SECTIONS.filter((item) => {
      if (item.id === "mcp_config") return showMcp;
      if (item.id === "composio_mcp") return showComposioMcp;
      return true;
    });
  }, [
    canEdit,
    composioMCPAppsEnabled,
    qoderRuntime,
    runtime,
  ]);

  const visible = [...settingsSections, ...capabilitySections];
  // A link to a section this agent doesn't offer lands on General.
  const active =
    visible.find((item) => item.id === section) ?? visible[0] ?? SETTINGS_SECTIONS[0]!;

  const request = (next: AdvancedSection | null) => {
    if (next === active.id) return;
    if (dirty) {
      setPending(next);
      return;
    }
    onSectionChange(next);
  };

  const confirmDiscard = () => {
    if (pending === undefined) return;
    setDirty(false);
    onSectionChange(pending);
    setPending(undefined);
  };

  const save = (updates: Record<string, unknown>) => onUpdate(agent.id, updates);

  const groups = [
    { label: t(($) => $.tabs.settings), items: settingsSections },
    { label: t(($) => $.tabs.capabilities), items: capabilitySections },
  ].filter((group) => group.items.length > 0);

  return (
    <>
      <Dialog
        open={section !== null}
        onOpenChange={(open) => {
          if (!open) request(null);
        }}
      >
        <DialogContent className="flex h-[min(85%,52rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl">
          <DialogHeader className="shrink-0 gap-1 border-b px-5 py-4 pr-12">
            <DialogTitle>{t(($) => $.detail.settings)}</DialogTitle>
            <DialogDescription className="truncate">{agent.name}</DialogDescription>
          </DialogHeader>

          {/* Sidebar on md+ (nav pinned, content scrolls); below md the nav
              is a horizontal strip above the content. */}
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <nav
              className="shrink-0 overflow-x-auto border-b px-3 py-2 md:w-48 md:overflow-y-auto md:border-b-0 md:border-r md:py-3"
              aria-label={t(($) => $.tabs.section_navigation_aria)}
            >
              <div className="flex w-max min-w-full items-center gap-1 md:w-full md:flex-col md:items-stretch md:gap-4">
                {groups.map((group) => (
                  <div
                    key={group.label}
                    role="tablist"
                    aria-orientation="vertical"
                    aria-label={group.label}
                    className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-0.5"
                  >
                    <span className="hidden px-2.5 pb-1 text-micro font-medium text-muted-foreground md:block">
                      {group.label}
                    </span>
                    {group.items.map((item) => {
                      const selected = active.id === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          onClick={() => request(item.id)}
                          className={cn(
                            "flex h-8 shrink-0 items-center rounded-md px-2.5 text-left text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:w-full",
                            selected
                              ? "bg-surface-selected text-surface-selected-foreground hover:bg-surface-selected"
                              : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                          )}
                        >
                          {t(($) => $.tabs[item.labelKey])}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </nav>

            <section role="tabpanel" className="min-w-0 flex-1 overflow-y-auto">
              {/* General is wider: its profile sits beside a preview of the
                  new chat it produces. */}
              <div
                className={cn(
                  "w-full p-5 sm:p-6",
                  active.id === "general" ? "max-w-5xl" : "max-w-3xl",
                )}
              >
                <h2 className="text-title-sm font-medium text-balance">
                  {t(($) => $.tabs[active.labelKey])}
                </h2>
                <div className="mt-6">
                  {active.id === "general" && (
                    <div className="space-y-8">
                      <AgentParallelSlotsSection
                        agent={agent}
                        canEdit={canEdit}
                        onUpdate={onUpdate}
                        onCloneNavigate={() => onSectionChange(null)}
                      />
                      <AgentDetailInspector
                        agent={agent}
                        runtime={runtime}
                        runtimes={runtimes}
                        members={members}
                        currentUserId={currentUserId}
                        canEdit={canEdit}
                        onUpdate={onUpdate}
                        footer={
                          lifecycle ? (
                            <AgentLifecycleSection
                              archived={!!agent.archived_at}
                              onArchive={lifecycle.onArchive}
                              onRestore={lifecycle.onRestore}
                            />
                          ) : null
                        }
                      />
                    </div>
                  )}
                  {active.id === "access" && (
                    <AgentAccessSettings
                      agent={agent}
                      members={members}
                      currentUserId={currentUserId}
                      canEdit={canEdit}
                      onDirtyChange={setDirty}
                      onUpdate={onUpdate}
                    />
                  )}
                  {active.id === "env" && (
                    <EnvTab agent={agent} onDirtyChange={setDirty} />
                  )}
                  {active.id === "custom_args" && (
                    <CustomArgsTab
                      agent={agent}
                      runtimeDevice={runtime ?? undefined}
                      onSave={save}
                      onDirtyChange={setDirty}
                    />
                  )}
                  {active.id === "runtime_config" &&
                    (qoderRuntime ? (
                      <QoderAgentTab
                        canEdit={canEdit}
                        key={agent.id}
                        agent={agent}
                        onSave={save}
                        onDirtyChange={setDirty}
                      />
                    ) : (
                      <RuntimeConfigTab
                        agent={agent}
                        onSave={save}
                        onDirtyChange={setDirty}
                      />
                    ))}
                  {active.id === "skills" && (
                    <SkillsTab
                      agent={agent}
                      runtime={runtime}
                      currentUserId={currentUserId}
                      canEdit={canEdit}
                    />
                  )}
                  {active.id === "mcp_config" && (
                    <McpConfigTab
                      agent={agent}
                      runtime={runtime}
                      currentUserId={currentUserId}
                      canEdit={canEdit}
                      onSave={save}
                      onDirtyChange={setDirty}
                    />
                  )}
                  {active.id === "composio_mcp" && <AgentAppsTab agent={agent} />}
                </div>
              </div>
            </section>
          </div>
        </DialogContent>
      </Dialog>

      {pending !== undefined && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setPending(undefined);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t(($) => $.tabs.discard_dialog_title)}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t(($) => $.tabs.discard_dialog_description)}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t(($) => $.tabs.discard_keep)}</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={confirmDiscard}>
                {t(($) => $.tabs.discard_confirm)}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}

function AgentParallelSlotsSection({
  agent,
  canEdit,
  onUpdate,
  onCloneNavigate,
}: {
  agent: Agent;
  canEdit: boolean;
  onUpdate: (id: string, data: Record<string, unknown>) => Promise<void>;
  onCloneNavigate: () => void;
}) {
  const { t } = useT("agents");
  const { t: ts } = useT("settings");
  const wsId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const navigation = useNavigation();
  const [saveStatus, setSaveStatus] = useState<SettingsSaveStatus>("idle");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setSaveStatus("idle");
  }, [agent.id]);

  const { data: agents = [] } = useQuery({
    ...agentListOptions(wsId),
    enabled: !!wsId && !agent.archived_at,
  });

  const nextName = useMemo(
    () =>
      nextParallelSlotName(
        agent.name,
        agents.map((item) => item.name),
      ),
    [agent.name, agents],
  );

  const handleSelectTier = async (tier: number) => {
    if (!canEdit || saveStatus === "saving" || tier === agent.max_concurrent_tasks) {
      return;
    }
    setSaveStatus("saving");
    try {
      await onUpdate(agent.id, { max_concurrent_tasks: tier });
      if (mountedRef.current) setSaveStatus("saved");
    } catch {
      if (mountedRef.current) setSaveStatus("error");
    }
  };

  const handleCloneSlot = () => {
    clearManualDraftForOwner(agent.id);
    onCloneNavigate();
    navigation.push(
      `${paths.newAgentManual()}?duplicate=${encodeURIComponent(agent.id)}&name=${encodeURIComponent(nextName)}`,
    );
  };

  const hasCustomConcurrency = !PARALLEL_CONCURRENCY_TIERS.includes(
    agent.max_concurrent_tasks as (typeof PARALLEL_CONCURRENCY_TIERS)[number],
  );

  return (
    <SettingsSection
      title={t(($) => $.parallel_slots.title)}
      action={
        <SettingsSaveState
          status={saveStatus}
          savingLabel={ts(($) => $.auto_save.saving)}
          savedLabel={ts(($) => $.auto_save.saved)}
          errorLabel={ts(($) => $.auto_save.failed)}
        />
      }
    >
      <SettingsCard>
        <SettingsRow
          label={t(($) => $.parallel_slots.concurrency_label)}
          description={t(($) => $.parallel_slots.concurrency_hint)}
          size="select-wide"
        >
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            <div
              role="group"
              aria-label={t(($) => $.parallel_slots.concurrency_label)}
              className="inline-flex items-center gap-1"
            >
              {PARALLEL_CONCURRENCY_TIERS.map((tier) => {
                const selected = agent.max_concurrent_tasks === tier;
                return (
                  <Button
                    key={tier}
                    type="button"
                    size="sm"
                    variant={selected ? "default" : "outline"}
                    aria-pressed={selected}
                    aria-label={t(($) => $.parallel_slots.tier_aria, { value: tier })}
                    disabled={!canEdit || saveStatus === "saving"}
                    onClick={() => void handleSelectTier(tier)}
                    className="min-w-9 font-mono tabular-nums"
                  >
                    {tier}
                  </Button>
                );
              })}
            </div>
            {hasCustomConcurrency ? (
              <span className="text-caption tabular-nums text-muted-foreground">
                {t(($) => $.parallel_slots.current_value, {
                  value: agent.max_concurrent_tasks,
                })}
              </span>
            ) : null}
          </div>
        </SettingsRow>
        {!agent.archived_at ? (
          <SettingsRow
            label={t(($) => $.parallel_slots.clone_label)}
            description={t(($) => $.parallel_slots.clone_hint, { name: nextName })}
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleCloneSlot}
            >
              <Copy aria-hidden="true" className="size-3.5" />
              {t(($) => $.parallel_slots.clone_action)}
            </Button>
          </SettingsRow>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
