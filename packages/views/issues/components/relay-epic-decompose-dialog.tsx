"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useCreateIssue } from "@multica/core/issues/mutations";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { isProjectArchived } from "@multica/core/projects";
import { projectListOptions } from "@multica/core/projects/queries";
import { agentListOptions } from "@multica/core/workspace/queries";
import type { Agent, Project } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { AlertTriangle, Loader2, RotateCcw, Sparkles } from "@multica/ui/icons";
import { useLocale, useT } from "../../i18n";
import { useNavigation } from "../../navigation";

export type EpicExecutionMode = "serial" | "parallel";

export interface EpicDecomposePromptInput {
  title: string;
  goal: string;
  projectName?: string;
  maxSubIssues: number;
  executionMode: EpicExecutionMode;
  locale: string;
}

export const EPIC_MIN_SUB_ISSUES = 2;
export const EPIC_MAX_SUB_ISSUES = 8;
export const EPIC_DEFAULT_SUB_ISSUES = 4;

const NONE_PROJECT_VALUE = "__none__";

export function clampEpicSubIssueLimit(value: number): number {
  if (!Number.isFinite(value)) return EPIC_DEFAULT_SUB_ISSUES;
  return Math.min(EPIC_MAX_SUB_ISSUES, Math.max(EPIC_MIN_SUB_ISSUES, Math.round(value)));
}

function isZhLocale(locale: string): boolean {
  return locale.toLowerCase().startsWith("zh");
}

/**
 * Generates the standard 6-section decomposition brief handed to the workspace
 * `relay_manager` agent. Starts with prose and `##` headings (no H1) so it fits
 * cleanly inside an issue description.
 */
export function buildEpicDecomposePrompt(input: EpicDecomposePromptInput): string {
  const limit = clampEpicSubIssueLimit(input.maxSubIssues);
  const title = input.title.trim();
  const goal = input.goal.trim();
  const projectName = input.projectName?.trim() ?? "";

  if (isZhLocale(input.locale)) {
    const titleText = title || "<填写大需求标题>";
    const goalText = goal || "<补充目标范围、业务背景与验收期望>";
    const projectLine = projectName
      ? `目标 Project：\`${projectName}\``
      : "目标 Project：按工作区当前默认项目或与需求最匹配的项目处理";
    const modeLine =
      input.executionMode === "serial"
        ? `执行模式：串行有序队列——按依赖顺序为子 Issue 配置 \`blocked_by\` 串行链路，并以 \`wait_for_blockers: true\` 启动 8+2 接力，确保上一单通过后再自动拉起下一单。`
        : `执行模式：按模块并行——尽量按独立模块切分边界互不冲突的子 Issue；凡存在前后依赖的子 Issue 仍需配置 \`blocked_by\` 并以 \`wait_for_blockers: true\` 启动 8+2 接力。`;

    return [
      `请将以下 Epic 大需求拆解为不超过 **${limit}** 个可独立验收的子 Issue，并编排为 8+2 研发队列。${projectLine}。`,
      "",
      "## 1. 工作区与红线",
      `- Epic 标题：${titleText}`,
      `- ${projectLine}`,
      "- 严禁 `管理 AI` 直接修改任何业务源码，严禁执行 `git push` 或改动无关目录。",
      "- 所有子 Issue 必须复用项目已绑定的工作目录/隔离沙箱；禁止擅自发布或合并远端。",
      "",
      "## 2. 已核实的 File Map（请先只读调研）",
      "- 请先对目标仓库执行只读调研（`rg`、读关键入口与现有单测），核实每张子单将触碰的精确文件路径、模块边界与共享依赖。",
      "- 将核实后的精确 File Map 写入每个子 Issue 的第 2 段，禁止把盲搜全仓的工作留给编码模型。",
      "",
      "## 3. 拆解计划与改动需求",
      `- 需求目标：${goalText}`,
      `- 子单上限：最多 **${limit}** 个子 Issue（宁精勿碎，每单保持可独立编译与验收的最小闭环）。`,
      `- ${modeLine}`,
      "- 创建全部子 Issue 后，逐一使用 `relay_start` 启动 8+2 接力（有前置依赖的子单务必传 `wait_for_blockers: true`），并在本单评论区汇总子单清单、依赖关系与启动状态。",
      "",
      "## 4. 明确不做（Non-Goals）",
      "- 不直接编写业务代码、不跳过评审工程师审核、不擅自扩充范围做未要求的顺手重构。",
      "- 若调研发现需要破坏性数据库迁移、公开契约变更或缺失关键决策，请先停下在评论区列出选项交由人类确认。",
      "",
      "## 5. 环境与执行约束",
      "- 每张子 Issue 必须采用标准 6 段式任务书格式，明确目录、File Map、按条编号的需求、Non-Goals、环境激活命令与前台同步执行约束。",
      "- 测试与构建命令必须在子单中写明前台同步等待退出，严禁后台运行后提前结束。",
      "",
      "## 6. 测试与验收契约",
      "- 为每张子单指定最小精确的 `focused_test_cmd` 与 `full_test_cmd`，确保编码与终验可直接运行。",
      "- 完成拆解与队列启动后，在本 Epic 编排单汇总每张子单的 `identifier`、依赖链（`blocked_by`）、`wait_for_blockers` 设置与当前接力阶段。",
    ].join("\n");
  }

  const titleText = title || "<Epic title>";
  const goalText = goal || "<Describe goal, scope, and expected outcomes>";
  const projectLine = projectName
    ? `Target project: \`${projectName}\``
    : "Target project: use the workspace default or closest matching project";
  const modeLine =
    input.executionMode === "serial"
      ? "Execution mode: Serial ordered queue — chain child issues via `blocked_by` dependencies and start each 8+2 relay with `wait_for_blockers: true` so the next issue starts automatically after its blocker completes."
      : "Execution mode: Parallel by module — split into non-overlapping modules where safe; for any cross-module dependency, attach `blocked_by` and start those 8+2 relays with `wait_for_blockers: true`.";

  return [
    `Decompose the following Epic into at most **${limit}** independently verifiable child issues and schedule them as an 8+2 engineering relay queue. ${projectLine}.`,
    "",
    "## 1. Workspace and Redlines",
    `- Epic title: ${titleText}`,
    `- ${projectLine}`,
    "- Management AI must NOT edit repository source code directly and must NOT run `git push`.",
    "- Every child issue must reuse the project's bound workspace/sandbox; do not push or release externally.",
    "",
    "## 2. Verified File Map (Read-Only Research First)",
    "- Start with read-only research (`rg`, reading entry points and existing tests) to confirm exact file paths, module boundaries, and shared dependencies for every planned child issue.",
    "- Write the verified File Map into section 2 of each child issue so coding agents do not need to search blindly.",
    "",
    "## 3. Decomposition Plan and Requirements",
    `- Goal: ${goalText}`,
    `- Sub-issue limit: at most **${limit}** child issues (prefer tight, independently verifiable vertical slices).`,
    `- ${modeLine}`,
    "- After creating all child issues, start each 8+2 relay via `relay_start` (always setting `wait_for_blockers: true` for dependent issues), then post a summary comment on this issue with all child identifiers, dependencies, and relay states.",
    "",
    "## 4. Non-Goals",
    "- Do not modify product code directly, bypass reviewer approval, or expand scope with unrelated refactors.",
    "- If research uncovers destructive migrations, public contract changes, or missing product decisions, pause and ask the human in a comment before dispatching relays.",
    "",
    "## 5. Environment and Execution Constraints",
    "- Write every child issue using the standard 6-section task brief (workspace/redlines, verified File Map, numbered requirements, Non-Goals, environment constraints, testing contract).",
    "- Specify foreground synchronous test/build commands in every child issue; never instruct agents to background checks and exit early.",
    "",
    "## 6. Testing and Acceptance Contract",
    "- Provide exact `focused_test_cmd` and `full_test_cmd` commands for every child issue.",
    "- Once queued, report each child's `identifier`, `blocked_by` chain, `wait_for_blockers` flag, and current relay stage on this Epic issue.",
  ].join("\n");
}

function findRelayManager(agents: readonly Agent[]): Agent | null {
  return (
    agents.find(
      (agent) => !agent.archived_at && agent.system_key === "relay_manager",
    ) ?? null
  );
}

export interface RelayEpicDecomposeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  wsId: string;
  defaultProjectId?: string;
  trigger?: ReactElement;
}

/**
 * Wizard dialog that turns a high-level Epic into a standard 6-section brief
 * assigned to the workspace's `relay_manager` agent.
 */
export function RelayEpicDecomposeDialog({
  open,
  onOpenChange,
  wsId,
  defaultProjectId,
  trigger,
}: RelayEpicDecomposeDialogProps) {
  const { t } = useT("issues");
  const locale = useLocale();
  const navigation = useNavigation();
  const paths = useWorkspacePaths();
  const createIssue = useCreateIssue();

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [maxSubIssuesInput, setMaxSubIssuesInput] = useState(
    String(EPIC_DEFAULT_SUB_ISSUES),
  );
  const [executionMode, setExecutionMode] = useState<EpicExecutionMode>("serial");
  const [customPrompt, setCustomPrompt] = useState<string | null>(null);

  const agentsQuery = useQuery({
    ...agentListOptions(wsId),
    enabled: open && Boolean(wsId),
  });
  const projectsQuery = useQuery({
    ...projectListOptions(wsId),
    enabled: open && Boolean(wsId),
  });

  const managerAgent = useMemo(
    () => findRelayManager(agentsQuery.data ?? []),
    [agentsQuery.data],
  );
  const agentsLoading = open && agentsQuery.isPending;
  const agentsError = open && agentsQuery.isError;
  const managerMissing =
    open && !agentsQuery.isPending && !agentsQuery.isError && !managerAgent;

  const activeProjects = useMemo(
    () =>
      (projectsQuery.data ?? []).filter(
        (project): project is Project => !isProjectArchived(project),
      ),
    [projectsQuery.data],
  );

  const rawProjectId = selectedProjectId ?? defaultProjectId ?? NONE_PROJECT_VALUE;
  const selectedProject = useMemo(
    () =>
      rawProjectId !== NONE_PROJECT_VALUE
        ? activeProjects.find((project) => project.id === rawProjectId) ?? null
        : null,
    [activeProjects, rawProjectId],
  );
  const effectiveProjectId = selectedProject ? selectedProject.id : NONE_PROJECT_VALUE;

  const projectItems = useMemo(() => {
    const items: Record<string, string> = {
      [NONE_PROJECT_VALUE]: t(($) => $.relay.overview.queue.epic_decompose.project_none),
    };
    for (const project of activeProjects) {
      items[project.id] = project.title;
    }
    return items;
  }, [activeProjects, t]);

  const numericMaxSubIssues = clampEpicSubIssueLimit(
    Number.parseInt(maxSubIssuesInput, 10),
  );

  const generatedPrompt = useMemo(
    () =>
      buildEpicDecomposePrompt({
        title,
        goal,
        projectName: selectedProject?.title,
        maxSubIssues: numericMaxSubIssues,
        executionMode,
        locale,
      }),
    [title, goal, selectedProject?.title, numericMaxSubIssues, executionMode, locale],
  );

  const activePrompt = customPrompt ?? generatedPrompt;

  const canSubmit =
    Boolean(managerAgent) &&
    !agentsLoading &&
    !agentsError &&
    title.trim().length > 0 &&
    activePrompt.trim().length > 0 &&
    !createIssue.isPending;

  const resetForm = () => {
    setTitle("");
    setGoal("");
    setSelectedProjectId(null);
    setMaxSubIssuesInput(String(EPIC_DEFAULT_SUB_ISSUES));
    setExecutionMode("serial");
    setCustomPrompt(null);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !managerAgent) return;

    const projectId =
      effectiveProjectId && effectiveProjectId !== NONE_PROJECT_VALUE
        ? effectiveProjectId
        : undefined;

    // Attach toast and navigation to the request promise so closing or
    // unmounting the dialog mid-flight still delivers feedback to the user.
    createIssue
      .mutateAsync({
        title: title.trim(),
        description: activePrompt.trim(),
        assignee_type: "agent",
        assignee_id: managerAgent.id,
        ...(projectId ? { project_id: projectId } : {}),
      })
      .then(
        (created) => {
          const ref = issueRouteRef(created);
          toast.success(
            t(($) => $.relay.overview.queue.epic_decompose.submit_success, {
              identifier: created.identifier,
            }),
            {
              action: {
                label: t(($) => $.relay.overview.queue.epic_decompose.open_issue),
                onClick: () => navigation.push(paths.issueDetail(ref)),
              },
            },
          );
          if (mountedRef.current) {
            resetForm();
            onOpenChange(false);
          }
        },
        () => {
          toast.error(t(($) => $.relay.overview.queue.epic_decompose.submit_failed));
        },
      );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger && <DialogTrigger render={trigger} />}
      <DialogContent
        className="flex max-h-[85vh] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
        data-testid="relay-epic-decompose-dialog"
      >
        <DialogHeader className="border-b px-5 py-4">
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary" aria-hidden />
            {t(($) => $.relay.overview.queue.epic_decompose.title)}
          </DialogTitle>
          <DialogDescription>
            {t(($) => $.relay.overview.queue.epic_decompose.description)}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-5 py-4">
            {agentsLoading ? (
              <div
                className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-caption text-muted-foreground"
                data-testid="relay-epic-manager-loading"
              >
                <Loader2
                  className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                  aria-hidden
                />
                <span>{t(($) => $.relay.overview.queue.epic_decompose.manager_loading)}</span>
              </div>
            ) : agentsError ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-caption text-destructive"
                data-testid="relay-epic-manager-error"
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>{t(($) => $.relay.overview.queue.epic_decompose.manager_load_failed)}</span>
              </div>
            ) : managerMissing ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-caption text-destructive"
                data-testid="relay-epic-manager-missing"
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>{t(($) => $.relay.overview.queue.epic_decompose.manager_missing)}</span>
              </div>
            ) : managerAgent ? (
              <div
                className="flex items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2 text-caption"
                data-testid="relay-epic-manager-badge"
              >
                <span className="text-muted-foreground">
                  {t(($) => $.relay.overview.queue.epic_decompose.manager_label)}
                </span>
                <span className="truncate font-medium text-foreground">
                  {managerAgent.name}
                </span>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="relay-epic-title">
                {t(($) => $.relay.overview.queue.epic_decompose.epic_title_label)}
              </Label>
              <Input
                id="relay-epic-title"
                data-testid="relay-epic-title-input"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={t(
                  ($) => $.relay.overview.queue.epic_decompose.epic_title_placeholder,
                )}
                disabled={createIssue.isPending}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="relay-epic-goal">
                {t(($) => $.relay.overview.queue.epic_decompose.goal_label)}
              </Label>
              <Textarea
                id="relay-epic-goal"
                data-testid="relay-epic-goal-input"
                value={goal}
                onChange={(event) => setGoal(event.target.value)}
                placeholder={t(
                  ($) => $.relay.overview.queue.epic_decompose.goal_placeholder,
                )}
                rows={3}
                disabled={createIssue.isPending}
              />
            </div>

            <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="relay-epic-project">
                  {t(($) => $.relay.overview.queue.epic_decompose.project_label)}
                </Label>
                <Select
                  items={projectItems}
                  value={effectiveProjectId}
                  onValueChange={(value) => {
                    if (typeof value === "string") setSelectedProjectId(value);
                  }}
                  disabled={createIssue.isPending}
                >
                  <SelectTrigger
                    id="relay-epic-project"
                    data-testid="relay-epic-project-select"
                    className="w-full min-w-0"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE_PROJECT_VALUE}>
                      {t(($) => $.relay.overview.queue.epic_decompose.project_none)}
                    </SelectItem>
                    {activeProjects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="relay-epic-max-sub-issues">
                  {t(($) => $.relay.overview.queue.epic_decompose.max_sub_issues_label)}
                </Label>
                <Input
                  id="relay-epic-max-sub-issues"
                  data-testid="relay-epic-max-sub-issues-input"
                  type="number"
                  min={EPIC_MIN_SUB_ISSUES}
                  max={EPIC_MAX_SUB_ISSUES}
                  step={1}
                  value={maxSubIssuesInput}
                  onChange={(event) => setMaxSubIssuesInput(event.target.value)}
                  onBlur={() => setMaxSubIssuesInput(String(numericMaxSubIssues))}
                  disabled={createIssue.isPending}
                />
                <p className="text-caption text-muted-foreground">
                  {t(($) => $.relay.overview.queue.epic_decompose.max_sub_issues_hint, {
                    min: EPIC_MIN_SUB_ISSUES,
                    max: EPIC_MAX_SUB_ISSUES,
                  })}
                </p>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>
                {t(($) => $.relay.overview.queue.epic_decompose.execution_mode_label)}
              </Label>
              <div
                className="grid min-w-0 gap-2 sm:grid-cols-2"
                role="group"
                aria-label={t(
                  ($) => $.relay.overview.queue.epic_decompose.execution_mode_label,
                )}
              >
                <Button
                  type="button"
                  variant={executionMode === "serial" ? "brand" : "outline"}
                  aria-pressed={executionMode === "serial"}
                  data-testid="relay-epic-mode-serial"
                  className="h-auto min-w-0 flex-col items-start gap-0.5 py-2 text-left whitespace-normal"
                  disabled={createIssue.isPending}
                  onClick={() => setExecutionMode("serial")}
                >
                  <span className="font-medium">
                    {t(($) => $.relay.overview.queue.epic_decompose.mode_serial)}
                  </span>
                  <span className="text-caption font-normal opacity-80">
                    {t(($) => $.relay.overview.queue.epic_decompose.mode_serial_hint)}
                  </span>
                </Button>
                <Button
                  type="button"
                  variant={executionMode === "parallel" ? "brand" : "outline"}
                  aria-pressed={executionMode === "parallel"}
                  data-testid="relay-epic-mode-parallel"
                  className="h-auto min-w-0 flex-col items-start gap-0.5 py-2 text-left whitespace-normal"
                  disabled={createIssue.isPending}
                  onClick={() => setExecutionMode("parallel")}
                >
                  <span className="font-medium">
                    {t(($) => $.relay.overview.queue.epic_decompose.mode_parallel)}
                  </span>
                  <span className="text-caption font-normal opacity-80">
                    {t(($) => $.relay.overview.queue.epic_decompose.mode_parallel_hint)}
                  </span>
                </Button>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="relay-epic-prompt">
                  {t(($) => $.relay.overview.queue.epic_decompose.prompt_label)}
                </Label>
                {customPrompt !== null && (
                  <div className="flex items-center gap-2">
                    <span className="text-caption text-muted-foreground">
                      {t(($) => $.relay.overview.queue.epic_decompose.prompt_customized)}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-testid="relay-epic-prompt-reset"
                      disabled={createIssue.isPending}
                      onClick={() => setCustomPrompt(null)}
                    >
                      <RotateCcw className="size-3" aria-hidden />
                      {t(($) => $.relay.overview.queue.epic_decompose.prompt_reset)}
                    </Button>
                  </div>
                )}
              </div>
              <Textarea
                id="relay-epic-prompt"
                data-testid="relay-epic-prompt-textarea"
                value={activePrompt}
                onChange={(event) => setCustomPrompt(event.target.value)}
                placeholder={t(
                  ($) => $.relay.overview.queue.epic_decompose.prompt_placeholder,
                )}
                rows={10}
                className="font-mono text-caption"
                disabled={createIssue.isPending}
              />
            </div>
          </div>

          <DialogFooter className="mx-0 mb-0 border-t px-5 py-3">
            <DialogClose
              render={
                <Button
                  type="button"
                  variant="outline"
                  disabled={createIssue.isPending}
                  data-testid="relay-epic-cancel"
                />
              }
            >
              {t(($) => $.relay.overview.queue.epic_decompose.cancel)}
            </DialogClose>
            <Button
              type="submit"
              disabled={!canSubmit}
              aria-busy={createIssue.isPending}
              data-testid="relay-epic-submit"
            >
              {createIssue.isPending && (
                <Loader2
                  className="size-3.5 animate-spin motion-reduce:animate-none"
                  aria-hidden
                />
              )}
              {createIssue.isPending
                ? t(($) => $.relay.overview.queue.epic_decompose.submitting)
                : t(($) => $.relay.overview.queue.epic_decompose.submit)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
