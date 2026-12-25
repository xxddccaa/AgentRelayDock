"use client";

import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  ShieldCheck,
  Trash2,
} from "@multica/ui/icons";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { copyText } from "@multica/ui/lib/clipboard";
import { api } from "@multica/core/api";
import { workspaceKeys } from "@multica/core/workspace/queries";
import type { Workspace } from "@multica/core/types";
import { useT } from "../../i18n";
import { SettingsCard, SettingsRow, SettingsSection } from "./settings-layout";

export const RELAY_GUARDRAIL_PATH_PRESETS = [
  "migrations/",
  "server/internal/auth/",
  "scripts/dock-engine.sh",
] as const;

const DEFAULT_MAX_COST_USD = "5";
const DEFAULT_MAX_DURATION_MINUTES = "90";

interface ParsedGuardrails {
  maxCostUsd: string;
  maxDurationMinutes: string;
  protectedPaths: string[];
  webhookUrl: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dedupePaths(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function readGuardrailsFromSettings(settings: unknown): ParsedGuardrails {
  if (!isPlainObject(settings)) {
    return {
      maxCostUsd: "",
      maxDurationMinutes: "",
      protectedPaths: [],
      webhookUrl: "",
    };
  }
  const raw = settings.relay_guardrails;
  if (!isPlainObject(raw)) {
    return {
      maxCostUsd: "",
      maxDurationMinutes: "",
      protectedPaths: [],
      webhookUrl: "",
    };
  }
  const maxCostUsd =
    typeof raw.max_cost_usd === "number" &&
    Number.isFinite(raw.max_cost_usd) &&
    raw.max_cost_usd >= 0
      ? String(raw.max_cost_usd)
      : "";
  const maxDurationMinutes =
    typeof raw.max_duration_minutes === "number" &&
    Number.isInteger(raw.max_duration_minutes) &&
    raw.max_duration_minutes >= 0
      ? String(raw.max_duration_minutes)
      : "";
  const protectedPaths = Array.isArray(raw.protected_paths)
    ? dedupePaths(
        raw.protected_paths.filter((item): item is string => typeof item === "string"),
      )
    : [];
  const webhookUrl =
    typeof raw.webhook_url === "string" ? raw.webhook_url.trim() : "";

  return { maxCostUsd, maxDurationMinutes, protectedPaths, webhookUrl };
}

function parseCostUsd(raw: string): { value: number | undefined; valid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined, valid: true };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return { value: undefined, valid: false };
  return { value: num, valid: true };
}

function parseDurationMinutes(raw: string): { value: number | undefined; valid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined, valid: true };
  if (!/^\d+$/.test(trimmed)) return { value: undefined, valid: false };
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0) return { value: undefined, valid: false };
  return { value: num, valid: true };
}

function isValidWebhookUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) return false;
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (hostname === "localhost" || hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function maskWebhookUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const hasSecret =
      (parsed.pathname && parsed.pathname !== "/") ||
      Boolean(parsed.search) ||
      Boolean(parsed.hash);
    return hasSecret ? `${parsed.origin}/••••••` : parsed.origin;
  } catch {
    return "••••••";
  }
}

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildEnvSnippet(config: ParsedGuardrails, isZh: boolean): string {
  const cost = parseCostUsd(config.maxCostUsd).valid && config.maxCostUsd.trim()
    ? config.maxCostUsd.trim()
    : DEFAULT_MAX_COST_USD;
  const duration =
    parseDurationMinutes(config.maxDurationMinutes).valid &&
    config.maxDurationMinutes.trim()
      ? config.maxDurationMinutes.trim()
      : DEFAULT_MAX_DURATION_MINUTES;
  const paths = config.protectedPaths.join(",");
  const lines = [
    `export MULTICA_RELAY_MAX_COST_USD=${cost}`,
    `export MULTICA_RELAY_MAX_DURATION_MINUTES=${duration}`,
    `export MULTICA_RELAY_PROTECTED_PATHS=${shellQuoteSingle(paths)}`,
  ];
  const trimmedWebhook = config.webhookUrl.trim();
  if (trimmedWebhook && isValidWebhookUrl(trimmedWebhook)) {
    lines.push(
      isZh
        ? `# webhook_url 已由服务端在 B2 阻塞时从工作区设置直接读取并异步推送；环境变量仅作可选参考：export MULTICA_RELAY_WEBHOOK_URL=${shellQuoteSingle(trimmedWebhook)}`
        : `# webhook_url is read from workspace settings and pushed asynchronously on B2 blocks; env export is optional reference: export MULTICA_RELAY_WEBHOOK_URL=${shellQuoteSingle(trimmedWebhook)}`,
    );
  }
  return lines.join("\n");
}

function serializeGuardrails(value: ParsedGuardrails): string {
  return JSON.stringify(value);
}

export interface RelayGuardrailsCardProps {
  workspace: Workspace;
  canManage: boolean;
}

export function RelayGuardrailsCard({
  workspace,
  canManage,
}: RelayGuardrailsCardProps) {
  const { i18n } = useT("settings");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const qc = useQueryClient();

  const copy = useMemo(
    () =>
      isZh
        ? {
            title: "夜间无人值守安全锁",
            description:
              "限制单条 Relay 的预算、耗时与敏感路径修改范围。保存至工作区设置，不覆盖其他已有字段。",
            maxCostLabel: "单条预算熔断上限（USD）",
            maxCostDesc: "单条 Relay 累计花费超过上限后触发人工确认。",
            maxCostError: "请输入大于或等于 0 的数字。",
            maxDurationLabel: "单条最长耗时上限（分钟）",
            maxDurationDesc: "单条 Relay 超过运行时长后触发人工介入。",
            maxDurationError: "请输入大于或等于 0 的整数分钟数。",
            pathsLabel: "敏感路径围栏",
            pathsDesc: "命中以下路径或前缀的改动会被安全锁拦截。",
            pathsPlaceholder: "输入路径前缀，如 migrations/",
            addPath: "添加",
            addPathAria: "添加敏感路径",
            presetsLabel: "常用预设",
            pathsEmpty: "未配置敏感路径。",
            removePathPrefix: "移除路径",
            webhookLabel: "通知 Webhook URL",
            webhookDesc:
              "仅支持 https://（或本地调试用 http://localhost / http://127.0.0.1），非编辑态自动脱敏展示。",
            webhookPlaceholder: "https://hooks.example.com/relay",
            webhookError:
              "请输入合法的 https:// 地址（本地调试允许 http://localhost 或 http://127.0.0.1）。",
            webhookNotSet: "未配置",
            editWebhook: "编辑",
            doneEditWebhook: "脱敏显示",
            clearWebhook: "清空",
            copyEnv: "复制环境变量配置",
            copiedEnv: "已复制",
            save: "保存安全锁配置",
            saving: "保存中...",
            readOnlyBadge: "只读",
            unsetValue: "默认 / 未设置",
            toastSaved: "夜间无人值守安全锁配置已保存。",
            toastSaveFailed: "保存安全锁配置失败。",
            toastValidationFailed: "请先修正表单中的校验错误。",
            toastCopied: "已复制 Relay 环境变量配置。",
            toastCopyFailed: "复制失败，请检查剪贴板权限。",
            minutesUnit: "分钟",
            usdPrefix: "$",
          }
        : {
            title: "Overnight Relay Guardrails",
            description:
              "Limit per-relay cost, duration, and protected paths. Saved in workspace settings without overwriting other keys.",
            maxCostLabel: "Per-relay cost ceiling (USD)",
            maxCostDesc: "Pauses for human confirmation once relay spend exceeds this limit.",
            maxCostError: "Enter a number greater than or equal to 0.",
            maxDurationLabel: "Per-relay duration ceiling (minutes)",
            maxDurationDesc: "Flags the relay for human review once elapsed runtime exceeds this limit.",
            maxDurationError: "Enter a whole number of minutes greater than or equal to 0.",
            pathsLabel: "Protected paths",
            pathsDesc: "Changes matching these paths or prefixes trigger the guardrail.",
            pathsPlaceholder: "Enter path prefix, e.g. migrations/",
            addPath: "Add",
            addPathAria: "Add protected path",
            presetsLabel: "Presets",
            pathsEmpty: "No protected paths configured.",
            removePathPrefix: "Remove path",
            webhookLabel: "Notification Webhook URL",
            webhookDesc:
              "Allows https:// only (plus http://localhost or http://127.0.0.1). Masked when not editing.",
            webhookPlaceholder: "https://hooks.example.com/relay",
            webhookError:
              "Enter a valid https:// URL (or http://localhost / http://127.0.0.1).",
            webhookNotSet: "Not configured",
            editWebhook: "Edit",
            doneEditWebhook: "Mask",
            clearWebhook: "Clear",
            copyEnv: "Copy env config",
            copiedEnv: "Copied",
            save: "Save guardrails",
            saving: "Saving...",
            readOnlyBadge: "Read-only",
            unsetValue: "Default / unset",
            toastSaved: "Overnight relay guardrails saved.",
            toastSaveFailed: "Failed to save relay guardrails.",
            toastValidationFailed: "Fix validation errors before saving.",
            toastCopied: "Copied relay environment config.",
            toastCopyFailed: "Copy failed. Check clipboard permissions.",
            minutesUnit: "min",
            usdPrefix: "$",
          },
    [isZh],
  );

  const savedGuardrails = useMemo(
    () => readGuardrailsFromSettings(workspace.settings),
    [workspace.settings],
  );
  const savedSignature = useMemo(
    () => serializeGuardrails(savedGuardrails),
    [savedGuardrails],
  );

  const [maxCostUsd, setMaxCostUsd] = useState(savedGuardrails.maxCostUsd);
  const [maxDurationMinutes, setMaxDurationMinutes] = useState(
    savedGuardrails.maxDurationMinutes,
  );
  const [protectedPaths, setProtectedPaths] = useState<string[]>(
    savedGuardrails.protectedPaths,
  );
  const [pathDraft, setPathDraft] = useState("");
  const [webhookUrl, setWebhookUrl] = useState(savedGuardrails.webhookUrl);
  const [editingWebhook, setEditingWebhook] = useState(
    savedGuardrails.webhookUrl.length === 0,
  );
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const next = JSON.parse(savedSignature) as ParsedGuardrails;
    setMaxCostUsd(next.maxCostUsd);
    setMaxDurationMinutes(next.maxDurationMinutes);
    setProtectedPaths(next.protectedPaths);
    setWebhookUrl(next.webhookUrl);
    setEditingWebhook(next.webhookUrl.length === 0);
    setPathDraft("");
  }, [workspace.id, savedSignature]);

  const costValidation = parseCostUsd(maxCostUsd);
  const durationValidation = parseDurationMinutes(maxDurationMinutes);
  const webhookValid = isValidWebhookUrl(webhookUrl);
  const hasValidationError =
    !costValidation.valid || !durationValidation.valid || !webhookValid;

  const isDirty = useMemo(() => {
    const normalizedCurrent = serializeGuardrails({
      maxCostUsd: maxCostUsd.trim(),
      maxDurationMinutes: maxDurationMinutes.trim(),
      protectedPaths: dedupePaths(protectedPaths),
      webhookUrl: webhookUrl.trim(),
    });
    return normalizedCurrent !== savedSignature;
  }, [maxCostUsd, maxDurationMinutes, protectedPaths, webhookUrl, savedSignature]);

  const handleAddPath = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    setProtectedPaths((prev) => dedupePaths([...prev, trimmed]));
    setPathDraft("");
  };

  const handleRemovePath = (target: string) => {
    setProtectedPaths((prev) => prev.filter((item) => item !== target));
  };

  const handleCopyEnv = async () => {
    const snippet = buildEnvSnippet(
      {
        maxCostUsd,
        maxDurationMinutes,
        protectedPaths: dedupePaths(protectedPaths),
        webhookUrl,
      },
      isZh,
    );
    const ok = await copyText(snippet);
    if (ok) {
      setCopied(true);
      toast.success(copy.toastCopied);
      window.setTimeout(() => setCopied(false), 1500);
    } else {
      toast.error(copy.toastCopyFailed);
    }
  };

  const handleSave = async () => {
    if (!canManage || saving) return;
    if (hasValidationError) {
      toast.error(copy.toastValidationFailed);
      return;
    }

    const nextGuardrails: Record<string, unknown> = {};
    if (costValidation.value !== undefined) {
      nextGuardrails.max_cost_usd = costValidation.value;
    }
    if (durationValidation.value !== undefined) {
      nextGuardrails.max_duration_minutes = durationValidation.value;
    }
    const cleanPaths = dedupePaths(protectedPaths);
    if (cleanPaths.length > 0) {
      nextGuardrails.protected_paths = cleanPaths;
    }
    const trimmedWebhook = webhookUrl.trim();
    if (trimmedWebhook) {
      nextGuardrails.webhook_url = trimmedWebhook;
    }

    const existingSettings = isPlainObject(workspace.settings)
      ? workspace.settings
      : {};
    const mergedSettings: Record<string, unknown> = {
      ...existingSettings,
      relay_guardrails: nextGuardrails,
    };

    setSaving(true);
    try {
      const updated = await api.updateWorkspace(workspace.id, {
        settings: mergedSettings,
      });
      qc.setQueryData(workspaceKeys.list(), (old: Workspace[] | undefined) =>
        old?.map((ws) => (ws.id === updated.id ? updated : ws)),
      );
      setProtectedPaths(cleanPaths);
      setWebhookUrl(trimmedWebhook);
      setEditingWebhook(trimmedWebhook.length === 0);
      toast.success(copy.toastSaved);
    } catch (error) {
      const errorMessage =
        error instanceof Error && error.message
          ? error.message
          : copy.toastSaveFailed;
      toast.error(errorMessage);
    } finally {
      setSaving(false);
    }
  };

  const removePathAria = (path: string) => `${copy.removePathPrefix} ${path}`;
  const displayedMaskedWebhook = webhookUrl.trim()
    ? maskWebhookUrl(webhookUrl)
    : copy.webhookNotSet;
  const readOnlyCostText = savedGuardrails.maxCostUsd
    ? `${copy.usdPrefix}${savedGuardrails.maxCostUsd}`
    : copy.unsetValue;
  const readOnlyDurationText = savedGuardrails.maxDurationMinutes
    ? `${savedGuardrails.maxDurationMinutes} ${copy.minutesUnit}`
    : copy.unsetValue;

  return (
    <div data-testid="relay-guardrails-card">
      <SettingsSection
        anchor="relay-guardrails"
        title={
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck aria-hidden="true" className="size-4 text-muted-foreground" />
            <span>{copy.title}</span>
            {!canManage ? (
              <Badge variant="secondary">{copy.readOnlyBadge}</Badge>
            ) : null}
          </span>
        }
        description={copy.description}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleCopyEnv()}
          >
            {copied ? (
              <Check aria-hidden="true" className="size-3.5 text-success" />
            ) : (
              <Copy aria-hidden="true" className="size-3.5" />
            )}
            <span>{copied ? copy.copiedEnv : copy.copyEnv}</span>
          </Button>
        }
      >
        <SettingsCard>
          <SettingsRow
            anchor="relay-guardrails-cost"
            label={copy.maxCostLabel}
            description={copy.maxCostDesc}
            size={canManage ? "code" : undefined}
          >
            {canManage ? (
              <div className="space-y-1">
                <Input
                  type="number"
                  min={0}
                  step="0.5"
                  inputMode="decimal"
                  aria-label={copy.maxCostLabel}
                  aria-invalid={!costValidation.valid}
                  placeholder={DEFAULT_MAX_COST_USD}
                  value={maxCostUsd}
                  onChange={(event) => setMaxCostUsd(event.target.value)}
                />
                {!costValidation.valid ? (
                  <p role="alert" className="text-caption text-destructive">
                    {copy.maxCostError}
                  </p>
                ) : null}
              </div>
            ) : (
              <span className="text-body tabular-nums text-foreground">
                {readOnlyCostText}
              </span>
            )}
          </SettingsRow>

          <SettingsRow
            anchor="relay-guardrails-duration"
            label={copy.maxDurationLabel}
            description={copy.maxDurationDesc}
            size={canManage ? "code" : undefined}
          >
            {canManage ? (
              <div className="space-y-1">
                <Input
                  type="number"
                  min={0}
                  step="1"
                  inputMode="numeric"
                  aria-label={copy.maxDurationLabel}
                  aria-invalid={!durationValidation.valid}
                  placeholder={DEFAULT_MAX_DURATION_MINUTES}
                  value={maxDurationMinutes}
                  onChange={(event) => setMaxDurationMinutes(event.target.value)}
                />
                {!durationValidation.valid ? (
                  <p role="alert" className="text-caption text-destructive">
                    {copy.maxDurationError}
                  </p>
                ) : null}
              </div>
            ) : (
              <span className="text-body tabular-nums text-foreground">
                {readOnlyDurationText}
              </span>
            )}
          </SettingsRow>

          <SettingsRow
            anchor="relay-guardrails-paths"
            label={copy.pathsLabel}
            description={copy.pathsDesc}
            size={canManage ? "text" : undefined}
            align="start"
          >
            <div className="space-y-2.5">
              {protectedPaths.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {protectedPaths.map((path) => (
                    <span
                      key={path}
                      data-testid="protected-path-item"
                      className="inline-flex items-center gap-1 rounded-md border border-surface-border bg-muted/50 px-2 py-0.5 font-mono text-caption text-foreground"
                    >
                      <span className="break-all">{path}</span>
                      {canManage ? (
                        <button
                          type="button"
                          aria-label={removePathAria(path)}
                          onClick={() => handleRemovePath(path)}
                          className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <Trash2 aria-hidden="true" className="size-3" />
                        </button>
                      ) : null}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-caption text-muted-foreground">
                  {copy.pathsEmpty}
                </p>
              )}

              {canManage ? (
                <>
                  <div className="flex items-center gap-2">
                    <Input
                      type="text"
                      aria-label={copy.pathsLabel}
                      placeholder={copy.pathsPlaceholder}
                      value={pathDraft}
                      onChange={(event) => setPathDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          handleAddPath(pathDraft);
                        }
                      }}
                      className="font-mono"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={copy.addPathAria}
                      disabled={!pathDraft.trim()}
                      onClick={() => handleAddPath(pathDraft)}
                    >
                      <Plus aria-hidden="true" className="size-3.5" />
                      <span>{copy.addPath}</span>
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-caption text-muted-foreground">
                      {copy.presetsLabel}
                    </span>
                    {RELAY_GUARDRAIL_PATH_PRESETS.map((preset) => {
                      const added = protectedPaths.includes(preset);
                      return (
                        <Button
                          key={preset}
                          type="button"
                          variant={added ? "secondary" : "outline"}
                          size="xs"
                          disabled={added}
                          onClick={() => handleAddPath(preset)}
                          className="font-mono"
                        >
                          <span>{preset}</span>
                        </Button>
                      );
                    })}
                  </div>
                </>
              ) : null}
            </div>
          </SettingsRow>

          <SettingsRow
            anchor="relay-guardrails-webhook"
            label={copy.webhookLabel}
            description={copy.webhookDesc}
            size={canManage ? "text" : undefined}
            align="start"
          >
            {canManage ? (
              <div className="space-y-1.5">
                {editingWebhook ? (
                  <div className="flex items-center gap-2">
                    <Input
                      type="url"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={copy.webhookLabel}
                      aria-invalid={!webhookValid}
                      placeholder={copy.webhookPlaceholder}
                      value={webhookUrl}
                      onChange={(event) => setWebhookUrl(event.target.value)}
                      className="font-mono"
                    />
                    {webhookUrl.trim() ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={copy.doneEditWebhook}
                        title={copy.doneEditWebhook}
                        onClick={() => setEditingWebhook(false)}
                      >
                        <EyeOff aria-hidden="true" className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-surface-border bg-muted/40 px-2.5 py-1.5">
                    <span
                      data-testid="webhook-masked-value"
                      className="truncate font-mono text-caption text-foreground"
                    >
                      {displayedMaskedWebhook}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-label={copy.editWebhook}
                        onClick={() => setEditingWebhook(true)}
                      >
                        <Eye aria-hidden="true" className="size-3" />
                        <span>{copy.editWebhook}</span>
                      </Button>
                      {webhookUrl.trim() ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setWebhookUrl("");
                            setEditingWebhook(true);
                          }}
                        >
                          <span>{copy.clearWebhook}</span>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                )}
                {!webhookValid ? (
                  <p role="alert" className="text-caption text-destructive">
                    {copy.webhookError}
                  </p>
                ) : null}
              </div>
            ) : (
              <span
                data-testid="webhook-masked-value"
                className="font-mono text-caption text-foreground"
              >
                {displayedMaskedWebhook}
              </span>
            )}
          </SettingsRow>

          {canManage ? (
            <div className="flex justify-end px-4 py-3">
              <Button
                type="button"
                size="sm"
                disabled={saving || hasValidationError || !isDirty}
                aria-busy={saving || undefined}
                onClick={() => void handleSave()}
              >
                {saving ? (
                  <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                ) : null}
                <span>{saving ? copy.saving : copy.save}</span>
              </Button>
            </div>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
