"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Loader2, Sparkles } from "@multica/ui/icons";
import { toast } from "sonner";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import type { CreateSkillRequest, Skill } from "@multica/core/types";
import {
  skillDetailOptions,
  workspaceKeys,
} from "@multica/core/workspace/queries";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { useLocale, useT } from "../../i18n";
import { isNameConflictError } from "../lib/utils";
import {
  buildPitfallSkillMarkdown,
  extractPitfallRulesFromText,
  type PitfallCategory,
} from "./pitfall-extractor";

/**
 * Creates a workspace skill on the server and updates query caches + toasts in
 * mutation-level callbacks so notifications still fire if the caller unmounts
 * before the request settles. Never creates optimistically.
 */
export function useCreateSkill(
  wsId: string,
  messages: { createdToast: string; fallbackError: string },
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: CreateSkillRequest) => api.createSkill(payload),
    onSuccess: (skill) => {
      if (skill?.id) {
        qc.setQueryData(skillDetailOptions(wsId, skill.id).queryKey, skill);
      }
      qc.invalidateQueries({ queryKey: workspaceKeys.skills(wsId) });
      qc.invalidateQueries({ queryKey: workspaceKeys.agents(wsId) });
      toast.success(messages.createdToast);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : messages.fallbackError);
    },
  });
}

function categoryBadgeVariant(
  category: PitfallCategory,
): "destructive" | "secondary" | "outline" {
  if (category === "B2") return "destructive";
  if (category === "A" || category === "B1") return "secondary";
  return "outline";
}

export function PitfallLearnDialog({
  open,
  onOpenChange,
  onCreated,
  initialText,
  wsId: wsIdProp,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (skill: Skill) => void;
  initialText?: string;
  wsId?: string;
}) {
  const { t } = useT("skills");
  const locale = useLocale();
  const hookWsId = useWorkspaceId();
  const wsId = wsIdProp ?? hookWsId;

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [rawText, setRawText] = useState("");
  const [deselectedIds, setDeselectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [error, setError] = useState("");

  useEffect(() => {
    if (open && initialText !== undefined) {
      setRawText(initialText);
      setDeselectedIds(new Set());
      setError("");
    }
  }, [open, initialText]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fallbackError = t(($) => $.pitfall_learn.fallback_error);
  const createSkill = useCreateSkill(wsId, {
    createdToast: t(($) => $.pitfall_learn.toast_created),
    fallbackError,
  });

  const extractedRules = useMemo(
    () => extractPitfallRulesFromText(rawText),
    [rawText],
  );

  const selectedRules = useMemo(
    () => extractedRules.filter((rule) => !deselectedIds.has(rule.id)),
    [extractedRules, deselectedIds],
  );

  const previewMarkdown = useMemo(
    () =>
      buildPitfallSkillMarkdown({
        name: name.trim() || "review-pitfalls",
        description: description.trim() || undefined,
        rules: selectedRules,
        locale,
      }),
    [name, description, selectedRules, locale],
  );

  const toggleRule = (id: string, checked: boolean) => {
    setDeselectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAll = () => setDeselectedIds(new Set());
  const clearSelection = () =>
    setDeselectedIds(new Set(extractedRules.map((rule) => rule.id)));

  const categoryLabel = (category: PitfallCategory): string => {
    switch (category) {
      case "A":
        return t(($) => $.pitfall_learn.category_a);
      case "B1":
        return t(($) => $.pitfall_learn.category_b1);
      case "B2":
        return t(($) => $.pitfall_learn.category_b2);
      default:
        return t(($) => $.pitfall_learn.category_list);
    }
  };

  const trimmedName = name.trim();
  const canSubmit =
    trimmedName.length > 0 && selectedRules.length > 0 && !createSkill.isPending;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setError("");
    try {
      const skill = await createSkill.mutateAsync({
        name: trimmedName,
        description: description.trim(),
        content: previewMarkdown,
      });
      if (mountedRef.current) {
        onCreated?.(skill);
        onOpenChange(false);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : fallbackError);
      }
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && createSkill.isPending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="flex max-h-[85vh] w-full min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
        <DialogHeader className="shrink-0 border-b px-5 py-4">
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-muted-foreground" />
            {t(($) => $.pitfall_learn.title)}
          </DialogTitle>
          <DialogDescription>
            {t(($) => $.pitfall_learn.description)}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-5 py-4">
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="pitfall-skill-name">
                {t(($) => $.pitfall_learn.name_label)}
              </Label>
              <Input
                id="pitfall-skill-name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setError("");
                }}
                placeholder={t(($) => $.pitfall_learn.name_placeholder)}
              />
            </div>

            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="pitfall-skill-description">
                {t(($) => $.pitfall_learn.description_label)}
              </Label>
              <Input
                id="pitfall-skill-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t(($) => $.pitfall_learn.description_placeholder)}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="pitfall-raw-input">
              {t(($) => $.pitfall_learn.raw_label)}
            </Label>
            <Textarea
              id="pitfall-raw-input"
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              placeholder={t(($) => $.pitfall_learn.raw_placeholder)}
              rows={5}
              className="font-mono text-caption"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-foreground">
                {t(($) => $.pitfall_learn.rules_heading, {
                  selected: selectedRules.length,
                  total: extractedRules.length,
                })}
              </span>
              {extractedRules.length > 0 && (
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={selectAll}
                  >
                    {t(($) => $.pitfall_learn.select_all)}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={clearSelection}
                  >
                    {t(($) => $.pitfall_learn.clear_selection)}
                  </Button>
                </div>
              )}
            </div>

            {extractedRules.length === 0 ? (
              <p className="rounded-md border border-dashed px-3 py-3 text-caption text-muted-foreground">
                {t(($) => $.pitfall_learn.empty_rules)}
              </p>
            ) : (
              <ul className="max-h-48 space-y-1.5 overflow-y-auto rounded-md border p-2">
                {extractedRules.map((rule) => {
                  const checked = !deselectedIds.has(rule.id);
                  const checkboxId = `pitfall-rule-${rule.id}`;
                  return (
                    <li
                      key={rule.id}
                      className="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-muted/50"
                    >
                      <Checkbox
                        id={checkboxId}
                        checked={checked}
                        onCheckedChange={(value) =>
                          toggleRule(rule.id, value === true)
                        }
                        className="mt-0.5"
                      />
                      <label
                        htmlFor={checkboxId}
                        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-caption"
                      >
                        <Badge
                          variant={categoryBadgeVariant(rule.category)}
                          className="shrink-0"
                        >
                          {categoryLabel(rule.category)}
                        </Badge>
                        <span className="min-w-0 break-words text-foreground">
                          {rule.text}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="space-y-1.5">
            <span className="block text-caption font-medium text-foreground">
              {t(($) => $.pitfall_learn.preview_heading)}
            </span>
            <pre
              data-testid="pitfall-skill-preview"
              className="max-h-48 min-w-0 overflow-x-hidden overflow-y-auto rounded-md border bg-muted/40 p-3 font-mono text-caption text-foreground break-words whitespace-pre-wrap"
            >
              <code>{previewMarkdown}</code>
            </pre>
          </div>

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-caption text-destructive"
            >
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {error}
                {isNameConflictError(error) && (
                  <>{t(($) => $.pitfall_learn.name_conflict_hint)}</>
                )}
              </span>
            </div>
          )}
        </div>

        <DialogFooter className="mx-0 mb-0 shrink-0 border-t bg-muted/30 px-5 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={createSkill.isPending}
          >
            {t(($) => $.pitfall_learn.cancel)}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={handleSubmit}
            disabled={!canSubmit}
            aria-busy={createSkill.isPending}
          >
            {createSkill.isPending ? (
              <>
                <Loader2 className="size-3 animate-spin" />
                {t(($) => $.pitfall_learn.submitting)}
              </>
            ) : (
              t(($) => $.pitfall_learn.submit)
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
