"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FolderGit2,
  Loader2,
  Server,
  Terminal,
} from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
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
import { copyText } from "@multica/ui/lib/clipboard";
import { cn } from "@multica/ui/lib/utils";
import { api } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
// Import directly from queries so callers mocking @multica/core/projects
// without projectKeys keep working untouched.
import { projectKeys } from "@multica/core/projects/queries";
import { runtimeListOptions } from "@multica/core/runtimes";
import type { Project } from "@multica/core/types";
import { useT } from "../../i18n";
import { useNavigation } from "../../navigation";
import { buildRuntimeMachines } from "../../runtimes/components/runtime-machines";
import {
  derivePathBasename,
  isAbsolutePathInput,
  isMachineOnline,
  localDirectoryMachines,
  selectMachineDaemonId,
} from "./local-directory-input";

export type StackPresetId =
  | "go"
  | "node_pnpm"
  | "python_pytest"
  | "rust_cargo"
  | "full_stack";

export interface StackPreset {
  id: StackPresetId;
  label: string;
  focusedTestCmd: string;
  fullTestCmd: string;
}

export const STACK_PRESETS: readonly StackPreset[] = [
  {
    id: "go",
    label: "Go",
    focusedTestCmd: "go test ./internal/... -count=1",
    fullTestCmd: "go test ./... -count=1 && go vet ./...",
  },
  {
    id: "node_pnpm",
    label: "Node (pnpm)",
    focusedTestCmd: "pnpm test",
    fullTestCmd: "pnpm typecheck && pnpm lint && pnpm test",
  },
  {
    id: "python_pytest",
    label: "Python (pytest)",
    focusedTestCmd: "pytest -q",
    fullTestCmd: "pytest",
  },
  {
    id: "rust_cargo",
    label: "Rust (cargo)",
    focusedTestCmd: "cargo test --lib",
    fullTestCmd: "cargo test && cargo clippy --all-targets",
  },
  {
    id: "full_stack",
    label: "Full-stack",
    focusedTestCmd: "go test ./... -count=1 && pnpm test",
    fullTestCmd: "go test ./... -count=1 && pnpm typecheck && pnpm lint && pnpm test",
  },
];

const DEFAULT_PRESET_ID: StackPresetId = "go";

function getStackPreset(presetId: StackPresetId): StackPreset {
  return STACK_PRESETS.find((preset) => preset.id === presetId) ?? STACK_PRESETS[0]!;
}

function escapeDoubleQuotedShell(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function buildDockBridgeAskCommand(projectTitle: string): string {
  const safeTitle = escapeDoubleQuotedShell(projectTitle.trim() || "my-project");
  return `node scripts/dock-bridge.mjs ask --to "管理 AI" --project "${safeTitle}" --body-file /tmp/brief.md --wait --timeout 600 --json`;
}

export interface BriefTemplateParams {
  repoPath: string;
  projectTitle: string;
  presetId: StackPresetId;
  isZh?: boolean;
}

export function buildSixSectionBriefTemplate({
  repoPath,
  projectTitle,
  presetId,
  isZh = false,
}: BriefTemplateParams): string {
  const preset = getStackPreset(presetId);
  const pathValue = repoPath.trim() || (isZh ? "/绝对路径/到你的仓库" : "/absolute/path/to/repo");
  const titleValue = projectTitle.trim() || (isZh ? "你的项目名" : "your-project");

  if (isZh) {
    return [
      `## 1. 工作区与红线`,
      `- 固定目录：\`${pathValue}\``,
      `- 项目：\`${titleValue}\`（技术栈：${preset.label}）`,
      `- 严禁触碰：\`git push\`、无关目录、压制注释或空 \`catch {}\`。`,
      ``,
      `## 2. 已核实的 File Map`,
      `- \`path/to/file\`：说明改动点与现有调用链路（动工前请核实真实路径）`,
      ``,
      `## 3. 改动需求（按条编号）`,
      `1. 在此描述第一条具体需求与验收行为。`,
      `2. 在此描述第二条具体需求与边界条件。`,
      ``,
      `## 4. 明确不做（Non-Goals）`,
      `- 不改动与本任务无关的模块或依赖。`,
      ``,
      `## 5. 环境与执行约束`,
      `- 所有测试/检查命令必须前台同步等待退出，禁止后台化执行。`,
      `- 完成后保留干净的本地 commit（不要执行 \`git push\`）。`,
      ``,
      `## 6. 测试与验收契约`,
      `- \`focused_test_cmd\`: \`${preset.focusedTestCmd}\``,
      `- \`full_test_cmd\`: \`${preset.fullTestCmd}\``,
    ].join("\n");
  }

  return [
    `## 1. Workspace & Redlines`,
    `- Working directory: \`${pathValue}\``,
    `- Project: \`${titleValue}\` (Stack: ${preset.label})`,
    `- Do not run \`git push\`, touch unrelated directories, add suppression comments, or leave empty \`catch {}\` blocks.`,
    ``,
    `## 2. Verified File Map`,
    `- \`path/to/file\`: describe the target change and call path (verify real paths before coding)`,
    ``,
    `## 3. Requirements`,
    `1. Describe the first concrete behavior change and expected result.`,
    `2. Describe the second concrete requirement and edge cases.`,
    ``,
    `## 4. Non-Goals`,
    `- Do not modify unrelated modules or add unnecessary dependencies.`,
    ``,
    `## 5. Environment & Constraints`,
    `- Run all test and check commands synchronously in the foreground; do not background them.`,
    `- Leave a clean local git commit when done (never run \`git push\`).`,
    ``,
    `## 6. Test & Acceptance Contract`,
    `- \`focused_test_cmd\`: \`${preset.focusedTestCmd}\``,
    `- \`full_test_cmd\`: \`${preset.fullTestCmd}\``,
  ].join("\n");
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

export interface LocalRepoOnboardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function LocalRepoOnboardDialog({
  open,
  onOpenChange,
}: LocalRepoOnboardDialogProps) {
  const { i18n } = useT("projects");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const wsId = useWorkspaceId();
  const wsPaths = useWorkspacePaths();
  const nav = useNavigation();
  const qc = useQueryClient();

  const [step, setStep] = useState<"configure" | "complete">("configure");
  const [repoPath, setRepoPath] = useState("");
  const [projectTitle, setProjectTitle] = useState("");
  const [lastAutoTitle, setLastAutoTitle] = useState("");
  const [titleManuallyEdited, setTitleManuallyEdited] = useState(false);
  const [chosenDaemonId, setChosenDaemonId] = useState<string | null>(null);
  const [presetId, setPresetId] = useState<StackPresetId>(DEFAULT_PRESET_ID);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [createdProject, setCreatedProject] = useState<Project | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"brief" | "command" | null>(null);
  const [referenceNow] = useState(() => Date.now());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const resetForm = () => {
    setStep("configure");
    setRepoPath("");
    setProjectTitle("");
    setLastAutoTitle("");
    setTitleManuallyEdited(false);
    setChosenDaemonId(null);
    setPresetId(DEFAULT_PRESET_ID);
    setIsSubmitting(false);
    setCreatedProject(null);
    setSubmitError(null);
    setCopiedField(null);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isSubmitting) return;
    if (!nextOpen) {
      resetForm();
    }
    onOpenChange(nextOpen);
  };

  const {
    data: runtimes = [],
    isLoading: isRuntimesLoading,
    isError: isRuntimesError,
  } = useQuery({
    ...runtimeListOptions(wsId),
    enabled: open && !!wsId,
  });

  const machines = useMemo(
    () => localDirectoryMachines(buildRuntimeMachines(runtimes, { now: referenceNow })),
    [runtimes, referenceNow],
  );
  const onlineMachines = useMemo(
    () => machines.filter(isMachineOnline),
    [machines],
  );
  const hasOnlineMachine = onlineMachines.length > 0;
  const selectedDaemonId = selectMachineDaemonId(machines, chosenDaemonId);
  const selectedMachine =
    machines.find((machine) => machine.daemonId === selectedDaemonId) ?? null;
  const isSelectedMachineOnline = selectedMachine !== null && isMachineOnline(selectedMachine);

  const trimmedPath = repoPath.trim();
  const trimmedTitle = (createdProject?.title ?? projectTitle).trim();
  const isPathValid = trimmedPath.length > 0 && isAbsolutePathInput(trimmedPath);
  const showPathError = trimmedPath.length > 0 && !isPathValid;
  const activePreset = getStackPreset(presetId);

  const briefTemplate = useMemo(
    () =>
      buildSixSectionBriefTemplate({
        repoPath: trimmedPath,
        projectTitle: trimmedTitle,
        presetId,
        isZh,
      }),
    [trimmedPath, trimmedTitle, presetId, isZh],
  );
  const dockBridgeCommand = useMemo(
    () => buildDockBridgeAskCommand(trimmedTitle),
    [trimmedTitle],
  );

  const canSubmit =
    !isSubmitting &&
    isPathValid &&
    trimmedTitle.length > 0 &&
    Boolean(selectedDaemonId) &&
    hasOnlineMachine &&
    isSelectedMachineOnline;

  const handleRepoPathChange = (nextPath: string) => {
    setRepoPath(nextPath);
    if (createdProject) return;
    const shouldAutoFill =
      !titleManuallyEdited ||
      projectTitle.trim() === "" ||
      projectTitle === lastAutoTitle;
    if (shouldAutoFill) {
      const nextTrimmed = nextPath.trim();
      const derived = nextTrimmed ? derivePathBasename(nextTrimmed) : "";
      setProjectTitle(derived);
      setLastAutoTitle(derived);
      setTitleManuallyEdited(false);
    }
  };

  const handleProjectTitleChange = (nextTitle: string) => {
    if (createdProject) return;
    setProjectTitle(nextTitle);
    setTitleManuallyEdited(nextTitle.trim() !== "" && nextTitle !== lastAutoTitle);
  };

  // All copy strings stay in local variables to satisfy packages/views ESLint i18n rules.
  const copy = {
    dialogTitle: isZh ? "30 秒接入本地仓库" : "Onboard Local Repo in 30s",
    dialogDescription: isZh
      ? "绑定本机目录并生成 6 段任务书与 dock-bridge 调用命令。"
      : "Bind a local directory and generate a 6-section brief plus dock-bridge command.",
    stepConfigureLabel: isZh ? "1. 配置仓库" : "1. Configure",
    stepCompleteLabel: isZh ? "2. 准备就绪" : "2. Ready",
    repoPathLabel: isZh ? "本地仓库绝对路径" : "Local repository absolute path",
    repoPathPlaceholder: isZh ? "/Users/you/code/my-repo" : "/Users/you/code/my-repo",
    repoPathInvalid: isZh
      ? "请输入绝对路径（如 /path/to/repo 或 C:\\path\\to\\repo）。"
      : "Enter an absolute path (e.g. /path/to/repo or C:\\path\\to\\repo).",
    projectNameLabel: isZh ? "项目名称" : "Project name",
    projectNamePlaceholder: isZh ? "留空将根据目录名自动推导" : "Auto-derived from folder name",
    daemonLabel: isZh ? "本机在线 Daemon" : "Online Daemon",
    daemonLoading: isZh ? "正在加载本机 Daemon..." : "Loading daemons...",
    daemonLoadError: isZh ? "加载 Daemon 列表失败，请稍后重试。" : "Failed to load daemons. Please retry.",
    daemonNoOnline: isZh
      ? "当前没有在线的本机 Daemon。请先启动 multica daemon 后再提交。"
      : "No online local daemon found. Start a multica daemon before submitting.",
    daemonSelectedOffline: isZh
      ? "当前所选 Daemon 处于离线状态，请切换到在线机器。"
      : "The selected daemon is offline. Switch to an online machine.",
    daemonEmptyOption: isZh ? "暂无可用 Daemon" : "No daemons available",
    onlineBadge: isZh ? "在线" : "online",
    offlineBadge: isZh ? "离线" : "offline",
    presetLabel: isZh ? "技术栈预设" : "Stack preset",
    focusedCmdLabel: isZh ? "focused_test_cmd" : "focused_test_cmd",
    fullCmdLabel: isZh ? "full_test_cmd" : "full_test_cmd",
    briefPreviewLabel: isZh ? "6 段式任务书预览" : "6-section brief preview",
    briefTemplateLabel: isZh ? "6 段式任务书模板" : "6-section brief template",
    dockBridgeLabel: isZh ? "dock-bridge.mjs 调用命令" : "dock-bridge.mjs command",
    cancel: isZh ? "取消" : "Cancel",
    close: isZh ? "关闭" : "Close",
    submit: isZh ? "创建并绑定仓库" : "Create & Bind Repo",
    retryBinding: isZh ? "重试绑定" : "Retry Binding",
    submitting: isZh ? "正在提交..." : "Submitting...",
    partialFailureHint: isZh
      ? "项目已创建，绑定本地目录失败。点击“重试绑定”将仅重试资源绑定，不会重复创建项目。"
      : "Project was already created, but binding the local directory failed. Clicking Retry Binding will only re-run binding without creating a duplicate project.",
    createFailedFallback: isZh ? "创建项目失败，请重试。" : "Failed to create project.",
    bindFailedFallback: isZh ? "绑定本地目录失败，请重试。" : "Failed to bind local directory.",
    bindSuccessToast: isZh ? "项目已创建并绑定本地仓库" : "Project created and local repository bound",
    completeBannerTitle: isZh ? "本地仓库已接入完成" : "Local repository onboarded",
    completeProjectLabel: isZh ? "项目" : "Project",
    completePathLabel: isZh ? "绑定目录" : "Directory",
    completeDaemonLabel: isZh ? "Daemon ID" : "Daemon ID",
    completeModeLabel: isZh ? "执行模式" : "Execution mode",
    executionModeValue: "in_place",
    copyBtn: isZh ? "复制" : "Copy",
    copiedBtn: isZh ? "已复制" : "Copied",
    copiedBriefToast: isZh ? "已复制 6 段式任务书模板" : "Copied 6-section brief template",
    copiedCmdToast: isZh ? "已复制 dock-bridge 命令" : "Copied dock-bridge command",
    copyFailedToast: isZh ? "复制失败，请手动复制" : "Copy failed. Please copy manually.",
    openProject: isZh ? "进入项目" : "Open Project",
  };

  const handleCopy = async (field: "brief" | "command", text: string) => {
    const successToast = field === "brief" ? copy.copiedBriefToast : copy.copiedCmdToast;
    try {
      const ok = await copyText(text);
      if (!ok) {
        toast.error(copy.copyFailedToast);
        return;
      }
      setCopiedField(field);
      toast.success(successToast);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedField((current) => (current === field ? null : current));
      }, 1500);
    } catch {
      toast.error(copy.copyFailedToast);
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !selectedDaemonId) return;

    setIsSubmitting(true);
    setSubmitError(null);

    let targetProject = createdProject;
    if (!targetProject) {
      try {
        targetProject = await api.createProject({ title: trimmedTitle });
        setCreatedProject(targetProject);
      } catch (error) {
        const message = getErrorMessage(error, copy.createFailedFallback);
        setSubmitError(message);
        toast.error(message);
        setIsSubmitting(false);
        return;
      }
    }

    const repoLabel = derivePathBasename(trimmedPath) || targetProject.title;
    try {
      await api.createProjectResource(targetProject.id, {
        resource_type: "local_directory",
        label: repoLabel,
        resource_ref: {
          local_path: trimmedPath,
          daemon_id: selectedDaemonId,
          execution_mode: "in_place",
          label: repoLabel,
        },
      });
    } catch (error) {
      const message = getErrorMessage(error, copy.bindFailedFallback);
      setSubmitError(message);
      toast.error(message);
      setIsSubmitting(false);
      return;
    }

    void qc.invalidateQueries({ queryKey: projectKeys.list(wsId) });
    void qc.invalidateQueries({
      queryKey: [...projectKeys.detail(wsId, targetProject.id), "resources"],
    });
    toast.success(copy.bindSuccessToast);
    setIsSubmitting(false);
    setStep("complete");
  };

  const handleOpenProject = () => {
    if (!createdProject) return;
    const targetUrl = wsPaths.projectDetail(createdProject.id);
    resetForm();
    onOpenChange(false);
    nav.push(targetUrl);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid="local-repo-onboard-dialog"
        className="min-w-0 max-w-[calc(100%-2rem)] overflow-x-hidden sm:max-w-xl"
      >
        <DialogHeader className="min-w-0">
          <DialogTitle className="flex items-center gap-2">
            <FolderGit2 className="size-4 shrink-0 text-primary" />
            <span className="truncate">{copy.dialogTitle}</span>
          </DialogTitle>
          <DialogDescription className="min-w-0 break-words">
            {copy.dialogDescription}
          </DialogDescription>
          <div className="flex items-center gap-2 pt-1 text-caption">
            <span
              className={cn(
                "rounded-md px-2 py-0.5 font-medium",
                step === "configure"
                  ? "bg-primary/10 text-primary"
                  : "bg-muted text-muted-foreground",
              )}
            >
              {copy.stepConfigureLabel}
            </span>
            <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
            <span
              className={cn(
                "rounded-md px-2 py-0.5 font-medium",
                step === "complete"
                  ? "bg-primary/10 text-primary"
                  : "bg-muted text-muted-foreground",
              )}
            >
              {copy.stepCompleteLabel}
            </span>
          </div>
        </DialogHeader>

        {step === "configure" ? (
          <form onSubmit={handleSubmit} className="grid min-w-0 max-w-full gap-4">
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="onboard-repo-path-input">{copy.repoPathLabel}</Label>
              <Input
                id="onboard-repo-path-input"
                data-testid="onboard-repo-path-input"
                value={repoPath}
                onChange={(event) => handleRepoPathChange(event.target.value)}
                placeholder={copy.repoPathPlaceholder}
                aria-invalid={showPathError}
                disabled={isSubmitting}
                className="min-w-0 font-mono"
                autoComplete="off"
              />
              {showPathError ? (
                <p role="alert" className="text-caption text-destructive">
                  {copy.repoPathInvalid}
                </p>
              ) : null}
            </div>

            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="onboard-project-name-input">{copy.projectNameLabel}</Label>
              <Input
                id="onboard-project-name-input"
                data-testid="onboard-project-name-input"
                value={createdProject ? createdProject.title : projectTitle}
                onChange={(event) => handleProjectTitleChange(event.target.value)}
                placeholder={copy.projectNamePlaceholder}
                disabled={isSubmitting || createdProject !== null}
                className="min-w-0"
                autoComplete="off"
              />
            </div>

            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="onboard-daemon-select" className="flex items-center gap-1.5">
                <Server className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{copy.daemonLabel}</span>
              </Label>
              {isRuntimesLoading ? (
                <div className="flex h-8 items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5 text-caption text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>{copy.daemonLoading}</span>
                </div>
              ) : (
                <select
                  id="onboard-daemon-select"
                  data-testid="onboard-daemon-select"
                  value={selectedDaemonId ?? ""}
                  onChange={(event) => setChosenDaemonId(event.target.value || null)}
                  disabled={isSubmitting || machines.length === 0}
                  className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-body text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {machines.length === 0 ? (
                    <option value="">{copy.daemonEmptyOption}</option>
                  ) : (
                    machines.map((machine) => {
                      const statusLabel = isMachineOnline(machine)
                        ? copy.onlineBadge
                        : copy.offlineBadge;
                      const optionLabel = `${machine.title} (${statusLabel})`;
                      return (
                        <option key={machine.daemonId} value={machine.daemonId ?? ""}>
                          {optionLabel}
                        </option>
                      );
                    })
                  )}
                </select>
              )}
              {isRuntimesError ? (
                <p role="alert" className="flex items-start gap-1.5 text-caption text-destructive">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{copy.daemonLoadError}</span>
                </p>
              ) : !isRuntimesLoading && !hasOnlineMachine ? (
                <p
                  role="alert"
                  data-testid="onboard-no-online-daemon"
                  className="flex items-start gap-1.5 text-caption text-destructive"
                >
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{copy.daemonNoOnline}</span>
                </p>
              ) : !isRuntimesLoading && !isSelectedMachineOnline ? (
                <p role="alert" className="flex items-start gap-1.5 text-caption text-destructive">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{copy.daemonSelectedOffline}</span>
                </p>
              ) : null}
            </div>

            <div className="grid min-w-0 gap-2">
              <Label>{copy.presetLabel}</Label>
              <div className="flex flex-wrap gap-1.5">
                {STACK_PRESETS.map((preset) => {
                  const active = preset.id === presetId;
                  return (
                    <Button
                      key={preset.id}
                      type="button"
                      variant={active ? "brand" : "outline"}
                      size="sm"
                      aria-pressed={active}
                      data-testid={`onboard-preset-${preset.id}`}
                      onClick={() => setPresetId(preset.id)}
                      disabled={isSubmitting}
                    >
                      {preset.label}
                    </Button>
                  );
                })}
              </div>

              <div className="grid min-w-0 gap-2 rounded-md border border-border bg-muted/30 p-3">
                <div className="grid min-w-0 gap-1">
                  <span className="text-caption font-medium text-muted-foreground">
                    {copy.focusedCmdLabel}
                  </span>
                  <code
                    data-testid="onboard-focused-cmd"
                    className="block min-w-0 max-w-full overflow-x-auto break-all rounded bg-background px-2 py-1 font-mono text-caption text-foreground"
                  >
                    {activePreset.focusedTestCmd}
                  </code>
                </div>
                <div className="grid min-w-0 gap-1">
                  <span className="text-caption font-medium text-muted-foreground">
                    {copy.fullCmdLabel}
                  </span>
                  <code
                    data-testid="onboard-full-cmd"
                    className="block min-w-0 max-w-full overflow-x-auto break-all rounded bg-background px-2 py-1 font-mono text-caption text-foreground"
                  >
                    {activePreset.fullTestCmd}
                  </code>
                </div>
                <div className="grid min-w-0 gap-1">
                  <span className="text-caption font-medium text-muted-foreground">
                    {copy.briefPreviewLabel}
                  </span>
                  <pre
                    data-testid="onboard-brief-preview"
                    className="max-h-36 min-w-0 max-w-full overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words rounded bg-background p-2 font-mono text-caption text-foreground"
                  >
                    {briefTemplate}
                  </pre>
                </div>
              </div>
            </div>

            {submitError ? (
              <div
                role="alert"
                data-testid="onboard-submit-error"
                className="flex min-w-0 items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-caption text-destructive"
              >
                <AlertCircle className="mt-0.5 size-4 shrink-0" />
                <div className="grid min-w-0 gap-1">
                  {createdProject ? <p className="font-medium">{copy.partialFailureHint}</p> : null}
                  <p className="break-words">{submitError}</p>
                </div>
              </div>
            ) : null}

            <DialogFooter className="min-w-0">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={isSubmitting}
              >
                {copy.cancel}
              </Button>
              <Button
                type="submit"
                data-testid="onboard-submit-btn"
                disabled={!canSubmit}
                aria-busy={isSubmitting}
              >
                {isSubmitting ? <Loader2 className="size-3.5 animate-spin" /> : null}
                {isSubmitting
                  ? copy.submitting
                  : createdProject
                    ? copy.retryBinding
                    : copy.submit}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div data-testid="onboard-step-complete" className="grid min-w-0 max-w-full gap-4">
            <div className="grid min-w-0 gap-2 rounded-md border border-border bg-muted/30 p-3">
              <div className="flex items-center gap-2 text-body font-medium text-foreground">
                <CheckCircle2 className="size-4 shrink-0 text-primary" />
                <span className="min-w-0 truncate">{copy.completeBannerTitle}</span>
              </div>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-caption">
                <dt className="text-muted-foreground">{copy.completeProjectLabel}</dt>
                <dd className="min-w-0 break-words font-medium text-foreground">
                  {createdProject?.title ?? trimmedTitle}
                </dd>
                <dt className="text-muted-foreground">{copy.completePathLabel}</dt>
                <dd className="min-w-0 break-all font-mono text-foreground">{trimmedPath}</dd>
                <dt className="text-muted-foreground">{copy.completeDaemonLabel}</dt>
                <dd className="min-w-0 break-all font-mono text-foreground">
                  {selectedDaemonId ?? ""}
                </dd>
                <dt className="text-muted-foreground">{copy.completeModeLabel}</dt>
                <dd className="min-w-0 font-mono text-foreground">{copy.executionModeValue}</dd>
              </dl>
            </div>

            <div className="grid min-w-0 gap-1.5">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="truncate text-caption font-medium text-foreground">
                  {copy.briefTemplateLabel}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="onboard-copy-brief-btn"
                  onClick={() => void handleCopy("brief", briefTemplate)}
                >
                  {copiedField === "brief" ? (
                    <Check className="size-3" />
                  ) : (
                    <Copy className="size-3" />
                  )}
                  {copiedField === "brief" ? copy.copiedBtn : copy.copyBtn}
                </Button>
              </div>
              <pre
                data-testid="onboard-complete-brief"
                className="max-h-40 min-w-0 max-w-full overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-2.5 font-mono text-caption text-foreground"
              >
                {briefTemplate}
              </pre>
            </div>

            <div className="grid min-w-0 gap-1.5">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium text-foreground">
                  <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{copy.dockBridgeLabel}</span>
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="onboard-copy-command-btn"
                  onClick={() => void handleCopy("command", dockBridgeCommand)}
                >
                  {copiedField === "command" ? (
                    <Check className="size-3" />
                  ) : (
                    <Copy className="size-3" />
                  )}
                  {copiedField === "command" ? copy.copiedBtn : copy.copyBtn}
                </Button>
              </div>
              <pre
                data-testid="onboard-complete-command"
                className="min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-muted/40 p-2.5 font-mono text-caption text-foreground"
              >
                {dockBridgeCommand}
              </pre>
            </div>

            <DialogFooter className="min-w-0">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
              >
                {copy.close}
              </Button>
              <Button
                type="button"
                data-testid="onboard-open-project-btn"
                onClick={handleOpenProject}
              >
                {copy.openProject}
                <ArrowRight className="size-3.5" />
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
