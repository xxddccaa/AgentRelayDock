"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  RotateCcw,
  Save,
  Undo2,
} from "@multica/ui/icons";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import type { Agent, AgentRelayPresetResponse } from "@multica/core/types";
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
import { Textarea } from "@multica/ui/components/ui/textarea";
import { ReadonlyContent } from "../../../editor/readonly-content";
import { useLocale, useT } from "../../../i18n";
import { SettingsViewTabs } from "../../../settings/components/settings-layout";

type EditorMode = "write" | "preview";

const RELAY_TEAM_SYSTEM_KEYS = new Set([
  "relay_manager",
  "relay_coder",
  "relay_reviewer",
  "relay_lead",
]);

function normalizePresetLanguage(locale: string): "zh-Hans" | "en" {
  return locale.toLowerCase().startsWith("zh") ? "zh-Hans" : "en";
}

export function InstructionsTab({
  agent,
  onSave,
  onPresetReset,
  onDirtyChange,
}: {
  agent: Agent;
  onSave: (updates: { instructions: string }) => Promise<void>;
  onPresetReset?: (updatedAgent: Agent) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useT("agents");
  const locale = useLocale();
  const presetLanguage = normalizePresetLanguage(locale);
  const isRelayPresetRole =
    typeof agent.system_key === "string" &&
    RELAY_TEAM_SYSTEM_KEYS.has(agent.system_key);

  const [value, setValue] = useState(agent.instructions ?? "");
  const [localPersisted, setLocalPersisted] = useState<string | null>(null);
  const [mode, setMode] = useState<EditorMode>("write");
  const [saving, setSaving] = useState(false);
  const [systemOpen, setSystemOpen] = useState(false);

  const [preset, setPreset] = useState<AgentRelayPresetResponse | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [undoSnapshot, setUndoSnapshot] = useState<string | null>(null);

  const serverPersisted = agent.instructions ?? "";
  const persisted = localPersisted ?? serverPersisted;
  const persistedRef = useRef({
    agentId: agent.id,
    instructions: serverPersisted,
  });
  const localPersistedRef = useRef<string | null>(localPersisted);
  localPersistedRef.current = localPersisted;
  const localRef = useRef(value);
  localRef.current = value;
  const isDirty = value !== persisted;

  // A system agent's prompt has two halves: the product half ships with the
  // backend and updates on deploy, so it is shown read-only; the editable
  // field below holds only this workspace's own notes, which no release
  // overwrites. Ordinary agents have no system half and render unchanged.
  const systemInstructions = agent.system_instructions?.trim() ?? "";
  const hasSystemLayer = systemInstructions.length > 0;
  const fieldLabel = hasSystemLayer
    ? t(($) => $.tab_body.instructions.workspace_notes_label)
    : t(($) => $.tab_body.instructions.system_prompt_label);

  // Refetches can deliver the same instructions again or a newer server copy.
  // A server change is adopted only when the local editor was clean, so a
  // refetch never erases an edit; switching agents always loads the selection.
  useEffect(() => {
    const previous = persistedRef.current;
    const switchingAgents = previous.agentId !== agent.id;

    // The parent publishes the value optimistically while a save is in
    // flight. Neither that snapshot nor a later rollback is confirmed server
    // state, so keep the submitted value available for retry on failure.
    if (!switchingAgents && (saving || resetting)) return;

    const effectivePrevious =
      localPersistedRef.current ?? previous.instructions;
    const wasLocallyDirty = localRef.current !== effectivePrevious;
    persistedRef.current = {
      agentId: agent.id,
      instructions: serverPersisted,
    };
    if (switchingAgents) {
      setLocalPersisted(null);
      setUndoSnapshot(null);
      setCompareOpen(false);
      setConfirmResetOpen(false);
      setValue(serverPersisted);
    } else if (
      localPersistedRef.current !== null &&
      serverPersisted === localPersistedRef.current
    ) {
      setLocalPersisted(null);
    } else if (!wasLocallyDirty && previous.instructions !== serverPersisted) {
      setLocalPersisted(null);
      setValue(serverPersisted);
    }
  }, [agent.id, serverPersisted, saving, resetting]);

  // Fetch the latest official 8+2 preset for built-in relay team roles.
  // Non-relay agents skip the request completely; older backends or 404s
  // degrade silently so editing still works.
  useEffect(() => {
    if (!isRelayPresetRole) {
      setPreset(null);
      return;
    }
    let cancelled = false;
    setPreset(null);
    void api
      .getAgentRelayPreset(agent.id, presetLanguage)
      .then((data) => {
        if (!cancelled && data.preset_instructions) {
          setPreset(data);
        }
      })
      .catch(() => {
        if (!cancelled) setPreset(null);
      });
    return () => {
      cancelled = true;
    };
  }, [agent.id, isRelayPresetRole, presetLanguage]);

  // Report dirty state up so the parent can guard tab switches.
  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave({ instructions: value });
      setLocalPersisted(value);
    } catch {
      // toast handled by parent
    } finally {
      setSaving(false);
    }
  };

  const trimmedPreset = preset?.preset_instructions.trim() ?? "";
  const matchesPreset = preset ? value.trim() === trimmedPreset : null;

  const handleConfirmReset = async () => {
    if (!preset) return;
    const previousSnapshot = value;
    setResetting(true);
    try {
      const updated = await api.resetAgentRelayPreset(agent.id, {
        language: presetLanguage,
      });
      const restoredInstructions =
        updated.instructions ?? preset.preset_instructions;
      setUndoSnapshot(previousSnapshot);
      setLocalPersisted(restoredInstructions);
      setValue(restoredInstructions);
      setPreset((prev) =>
        prev
          ? {
              ...prev,
              current_instructions: restoredInstructions,
              matches_preset: true,
            }
          : prev,
      );
      setConfirmResetOpen(false);
      onPresetReset?.(updated);
      toast.success(
        t(($) => $.tab_body.instructions.relay_preset.reset_success_toast),
      );
    } catch (e) {
      toast.error(
        e instanceof Error
          ? e.message
          : t(($) => $.tab_body.instructions.relay_preset.reset_failed_toast),
      );
    } finally {
      setResetting(false);
    }
  };

  const handleUndoReset = async () => {
    if (undoSnapshot === null) return;
    const previous = undoSnapshot;
    setSaving(true);
    try {
      await onSave({ instructions: previous });
      setLocalPersisted(previous);
      setValue(previous);
      setUndoSnapshot(null);
      setPreset((prev) =>
        prev
          ? {
              ...prev,
              current_instructions: previous,
              matches_preset: previous.trim() === trimmedPreset,
            }
          : prev,
      );
    } catch {
      // toast handled by parent; keep undoSnapshot so the user can retry
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <p className="max-w-2xl text-pretty text-body leading-6 text-muted-foreground">
        {hasSystemLayer
          ? t(($) => $.tab_body.instructions.workspace_notes_intro)
          : t(($) => $.tab_body.instructions.intro)}
      </p>

      {hasSystemLayer && (
        <div className="rounded-lg border bg-muted/30">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5">
            <span className="text-body font-medium">
              {t(($) => $.tab_body.instructions.system_layer_label)}
            </span>
            <p className="min-w-0 flex-1 text-caption leading-snug text-muted-foreground">
              {t(($) => $.tab_body.instructions.system_layer_hint)}
            </p>
            <Button
              size="sm"
              variant="ghost"
              className="shrink-0"
              aria-expanded={systemOpen}
              onClick={() => setSystemOpen((open) => !open)}
            >
              {systemOpen
                ? t(($) => $.tab_body.instructions.system_layer_hide)
                : t(($) => $.tab_body.instructions.system_layer_show)}
            </Button>
          </div>
          {systemOpen && (
            <pre className="max-h-80 overflow-auto border-t px-3 py-2.5 text-caption leading-6 whitespace-pre-wrap text-muted-foreground">
              {systemInstructions}
            </pre>
          )}
        </div>
      )}

      {isRelayPresetRole && preset && (
        <div className="rounded-lg border bg-muted/30">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 px-3 py-2.5">
            <span className="text-body font-medium">
              {t(($) => $.tab_body.instructions.relay_preset.section_label)}
            </span>
            {matchesPreset ? (
              <Badge variant="secondary" className="gap-1">
                <CheckCircle2 className="size-3" aria-hidden="true" />
                {t(($) => $.tab_body.instructions.relay_preset.status_matches)}
              </Badge>
            ) : (
              <Badge variant="outline" className="gap-1 text-warning">
                <AlertCircle className="size-3" aria-hidden="true" />
                {t(
                  ($) => $.tab_body.instructions.relay_preset.status_customized,
                )}
              </Badge>
            )}
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={compareOpen}
                onClick={() => setCompareOpen((open) => !open)}
              >
                {compareOpen
                  ? t(($) => $.tab_body.instructions.relay_preset.compare_hide)
                  : t(($) => $.tab_body.instructions.relay_preset.compare_show)}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={resetting || saving || matchesPreset === true}
                onClick={() => setConfirmResetOpen(true)}
              >
                {resetting ? (
                  <Loader2
                    className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {resetting
                  ? t(($) => $.tab_body.instructions.relay_preset.restoring)
                  : t(
                      ($) =>
                        $.tab_body.instructions.relay_preset.restore_action,
                    )}
              </Button>
            </div>
          </div>

          {undoSnapshot !== null && (
            <div className="flex flex-wrap items-center gap-2 border-t bg-background/60 px-3 py-2 text-caption text-muted-foreground">
              <span>
                {t(($) => $.tab_body.instructions.relay_preset.undo_hint)}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={saving || resetting}
                onClick={handleUndoReset}
              >
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                {t(($) => $.tab_body.instructions.relay_preset.undo_action)}
              </Button>
            </div>
          )}

          {compareOpen && (
            <div className="grid gap-3 border-t p-3 md:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {t(
                      ($) =>
                        $.tab_body.instructions.relay_preset
                          .compare_current_label,
                    )}
                  </span>
                  <span className="tabular-nums">
                    {t(($) => $.tab_body.instructions.char_count, {
                      count: [...value].length,
                    })}
                  </span>
                </div>
                <pre className="max-h-72 overflow-auto rounded-md border bg-background px-3 py-2 font-mono text-caption leading-5 whitespace-pre-wrap text-foreground">
                  {value.trim()
                    ? value
                    : t(
                        ($) =>
                          $.tab_body.instructions.relay_preset.compare_empty,
                      )}
                </pre>
              </div>
              <div className="min-w-0 space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {t(
                      ($) =>
                        $.tab_body.instructions.relay_preset
                          .compare_official_label,
                    )}
                  </span>
                  <span className="tabular-nums">
                    {t(($) => $.tab_body.instructions.char_count, {
                      count: [...preset.preset_instructions].length,
                    })}
                  </span>
                </div>
                <pre className="max-h-72 overflow-auto rounded-md border bg-background px-3 py-2 font-mono text-caption leading-5 whitespace-pre-wrap text-muted-foreground">
                  {preset.preset_instructions}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}

      {/* No overflow clipping on the card: the footer is sticky inside the
          page's scroll container, so Save stays reachable on a long prompt. */}
      <div className="rounded-xl border bg-card transition-[border-color,box-shadow] has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-3 has-[textarea:focus-visible]:ring-ring/50">
        <div className="flex h-11 items-center gap-3 border-b px-2">
          {hasSystemLayer ? (
            <span className="pl-1 text-label font-medium">{fieldLabel}</span>
          ) : null}
          <SettingsViewTabs<EditorMode>
            label={t(($) => $.tab_body.instructions.mode_aria)}
            items={[
              {
                value: "write",
                label: t(($) => $.tab_body.instructions.mode_write),
              },
              {
                value: "preview",
                label: t(($) => $.tab_body.instructions.mode_preview),
              },
            ]}
            value={mode}
            onChange={setMode}
          />
          <span className="ml-auto pr-1 text-caption tabular-nums text-muted-foreground">
            {t(($) => $.tab_body.instructions.char_count, {
              count: [...value].length,
            })}
          </span>
        </div>

        {mode === "write" ? (
          <Textarea
            id={`agent-system-prompt-${agent.id}`}
            name="agent-system-prompt"
            autoComplete="off"
            aria-label={fieldLabel}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={
              hasSystemLayer
                ? t(($) => $.tab_body.instructions.workspace_notes_placeholder)
                : t(($) => $.tab_body.instructions.placeholder)
            }
            className="min-h-[28rem] resize-none rounded-none border-0 bg-transparent px-4 py-3 font-mono text-label leading-6 shadow-none focus-visible:ring-0 md:text-label dark:bg-transparent"
          />
        ) : (
          <div className="min-h-[28rem] px-4 py-3">
            {value.trim() ? (
              <ReadonlyContent content={value} />
            ) : (
              <p className="text-body text-muted-foreground">
                {t(($) => $.tab_body.instructions.preview_empty)}
              </p>
            )}
          </div>
        )}

        <div className="sticky bottom-0 flex min-h-12 items-center gap-2 rounded-b-xl border-t bg-card py-2 pr-2 pl-4">
          {isDirty ? (
            <span className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-warning"
              />
              {t(($) => $.tab_body.common.unsaved_changes)}
            </span>
          ) : null}
          <div className="ml-auto flex items-center gap-1.5">
            {isDirty ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={saving || resetting}
                onClick={() => setValue(persisted)}
              >
                {t(($) => $.tab_body.common.discard)}
              </Button>
            ) : null}
            <Button
              size="sm"
              onClick={handleSave}
              disabled={!isDirty || saving || resetting}
            >
              {saving ? (
                <Loader2
                  className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {t(($) => $.tab_body.common.save)}
            </Button>
          </div>
        </div>
      </div>

      {confirmResetOpen && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !resetting) setConfirmResetOpen(false);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t(($) => $.tab_body.instructions.relay_preset.dialog_title)}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t(
                  ($) =>
                    $.tab_body.instructions.relay_preset.dialog_description,
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={resetting}>
                {t(($) => $.tab_body.instructions.relay_preset.dialog_cancel)}
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={resetting}
                onClick={(event) => {
                  event.preventDefault();
                  void handleConfirmReset();
                }}
              >
                {resetting
                  ? t(($) => $.tab_body.instructions.relay_preset.restoring)
                  : t(
                      ($) =>
                        $.tab_body.instructions.relay_preset.dialog_confirm,
                    )}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
