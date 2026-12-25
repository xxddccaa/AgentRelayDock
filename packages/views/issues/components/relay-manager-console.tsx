"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import { useCreateIssue } from "@multica/core/issues/mutations";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { isProjectArchived } from "@multica/core/projects";
import { projectListOptions } from "@multica/core/projects/queries";
import { agentListOptions } from "@multica/core/workspace/queries";
import type { Agent, Issue, Project } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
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
import {
  AlertTriangle,
  Bot,
  ExternalLink,
  Loader2,
  MessageSquare,
  RefreshCw,
  Scan,
  Send,
} from "@multica/ui/icons";
import { useT } from "../../i18n";
import { AppLink, useNavigation } from "../../navigation";
import { useWorkspaceRelayMap } from "../hooks/use-workspace-relays";
import { IssueRelayBadge } from "./issue-relay-badge";
import { RelayUpstreamAuditDialog } from "./relay-upstream-audit-dialog";

const NONE_PROJECT_VALUE = "__none__";
const MANAGER_HISTORY_LIMIT = 100;

interface ManagerConsoleCopy {
  headerTitle: string;
  headerDescription: string;
  managerLoading: string;
  managerLoadFailed: string;
  managerMissingTitle: string;
  managerMissingDescription: string;
  managerActiveLabel: string;
  upstreamAuditButton: string;
  retry: string;
  dispatchTitle: string;
  dispatchDescription: string;
  titleLabel: string;
  titlePlaceholder: string;
  descriptionLabel: string;
  descriptionPlaceholder: string;
  projectLabel: string;
  projectNone: string;
  submitLabel: string;
  submittingLabel: string;
  submitSuccess: (identifier: string) => string;
  submitFailed: string;
  openIssue: string;
  historyTitle: string;
  historyCount: (count: number) => string;
  historyRefresh: string;
  historyLoading: string;
  historyLoadFailed: string;
  historyEmpty: string;
  historyNoManager: string;
  statusLabels: Record<string, string>;
}

function getManagerConsoleCopy(isZh: boolean): ManagerConsoleCopy {
  if (isZh) {
    return {
      headerTitle: "管理 AI 控制台",
      headerDescription: "直接向工作区管理 AI 下发新需求，并集中查看派单记录与关联接力状态。",
      managerLoading: "正在检测工作区管理 AI…",
      managerLoadFailed: "无法加载工作区智能体列表，请重试。",
      managerMissingTitle: "未配置管理 AI（relay_manager）",
      managerMissingDescription:
        "当前工作区尚未配置系统标识为 relay_manager 的可用智能体。请先在智能体设置中创建或启用管理 AI，再发起派单。",
      managerActiveLabel: "当前管理 AI",
      upstreamAuditButton: "上游巡检台",
      retry: "重试",
      dispatchTitle: "向管理 AI 下达指令",
      dispatchDescription: "创建一个直接指派给管理 AI 的 Issue，便于在详情页持续沟通与跟进。",
      titleLabel: "标题",
      titlePlaceholder: "例如：拆解 Q1 观测性改进计划",
      descriptionLabel: "需求描述",
      descriptionPlaceholder: "补充背景、目标、约束或期望交付物…",
      projectLabel: "目标项目（可选）",
      projectNone: "不指定项目",
      submitLabel: "派发给管理 AI",
      submittingLabel: "派发中…",
      submitSuccess: (identifier) => `已派发给管理 AI：${identifier}`,
      submitFailed: "派发失败，请稍后重试。",
      openIssue: "查看详情",
      historyTitle: "管理 AI 派单记录",
      historyCount: (count) => `共 ${count} 条`,
      historyRefresh: "刷新",
      historyLoading: "正在加载派单记录…",
      historyLoadFailed: "无法加载管理 AI 派单记录，请重试。",
      historyEmpty: "暂无派单记录。使用上方表单向管理 AI 下发第一条需求。",
      historyNoManager: "配置管理 AI 后将在此显示派单历史。",
      statusLabels: {
        backlog: "待规划",
        todo: "待办",
        in_progress: "进行中",
        in_review: "待验收",
        done: "已完成",
        blocked: "已阻塞",
        cancelled: "已取消",
      },
    };
  }

  return {
    headerTitle: "Manager AI Console",
    headerDescription:
      "Dispatch new requests directly to the workspace Manager AI and track past dispatches and linked relays.",
    managerLoading: "Checking workspace Manager AI…",
    managerLoadFailed: "Could not load workspace agents. Please try again.",
    managerMissingTitle: "Manager AI (relay_manager) not configured",
    managerMissingDescription:
      "No active agent with system_key \"relay_manager\" was found in this workspace. Configure or restore one in agent settings before dispatching.",
    managerActiveLabel: "Active Manager AI",
    upstreamAuditButton: "Upstream Audit",
    retry: "Retry",
    dispatchTitle: "Dispatch to Manager AI",
    dispatchDescription:
      "Create an issue assigned directly to Manager AI so you can follow its replies in the issue thread.",
    titleLabel: "Title",
    titlePlaceholder: "e.g. Break down Q1 observability improvements",
    descriptionLabel: "Description",
    descriptionPlaceholder: "Share context, goals, constraints, or expected deliverables…",
    projectLabel: "Project (optional)",
    projectNone: "No project",
    submitLabel: "Send to Manager AI",
    submittingLabel: "Sending…",
    submitSuccess: (identifier) => `Dispatched to Manager AI: ${identifier}`,
    submitFailed: "Failed to dispatch issue. Please try again.",
    openIssue: "Open issue",
    historyTitle: "Manager AI Dispatch History",
    historyCount: (count) => `${count} total`,
    historyRefresh: "Refresh",
    historyLoading: "Loading dispatch history…",
    historyLoadFailed: "Could not load dispatch history. Please try again.",
    historyEmpty: "No dispatches yet. Use the form above to send your first request.",
    historyNoManager: "Dispatch history will appear here once a Manager AI is configured.",
    statusLabels: {
      backlog: "Backlog",
      todo: "Todo",
      in_progress: "In Progress",
      in_review: "In Review",
      done: "Done",
      blocked: "Blocked",
      cancelled: "Cancelled",
    },
  };
}

function findRelayManager(agents: readonly Agent[]): Agent | null {
  return (
    agents.find(
      (agent) => !agent.archived_at && agent.system_key === "relay_manager",
    ) ?? null
  );
}

function formatDispatchTime(iso: string, isZh: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(isZh ? "zh-CN" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function parseTimestamp(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case "done":
      return "border-success/40 bg-success/10 text-success";
    case "in_progress":
    case "in_review":
      return "border-info/40 bg-info/10 text-info";
    case "blocked":
      return "border-warning/40 bg-warning/10 text-warning";
    case "cancelled":
      return "border-border bg-muted/40 text-muted-foreground";
    default:
      return "border-border bg-muted/60 text-muted-foreground";
  }
}

function getStatusLabel(status: string, copy: ManagerConsoleCopy): string {
  return copy.statusLabels[status] ?? status.replace(/_/g, " ");
}

export function managerConsoleIssuesKey(wsId: string, managerId: string) {
  return ["issues", wsId, "relay-manager-console", managerId] as const;
}

export interface RelayManagerConsoleProps {
  wsId: string;
}

export function RelayManagerConsole({ wsId }: RelayManagerConsoleProps) {
  const { i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const copy = useMemo(() => getManagerConsoleCopy(isZh), [isZh]);
  const paths = useWorkspacePaths();
  const navigation = useNavigation();
  const queryClient = useQueryClient();
  const createIssue = useCreateIssue();
  const { relayByIssueId } = useWorkspaceRelayMap(wsId);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState<string>(NONE_PROJECT_VALUE);
  const [upstreamAuditOpen, setUpstreamAuditOpen] = useState(false);

  const agentsQuery = useQuery({
    ...agentListOptions(wsId),
    enabled: Boolean(wsId),
  });

  const projectsQuery = useQuery({
    ...projectListOptions(wsId),
    enabled: Boolean(wsId),
  });

  const agents = useMemo(
    () => (Array.isArray(agentsQuery.data) ? agentsQuery.data : []),
    [agentsQuery.data],
  );
  const managerAgent = useMemo(() => findRelayManager(agents), [agents]);

  const activeProjects = useMemo(() => {
    const rawProjects = Array.isArray(projectsQuery.data) ? projectsQuery.data : [];
    return rawProjects.filter(
      (project): project is Project => !isProjectArchived(project),
    );
  }, [projectsQuery.data]);

  const projectItems = useMemo(() => {
    const items: Record<string, string> = {
      [NONE_PROJECT_VALUE]: copy.projectNone,
    };
    for (const project of activeProjects) {
      items[project.id] = project.title;
    }
    return items;
  }, [activeProjects, copy.projectNone]);

  const effectiveProjectId = useMemo(() => {
    if (selectedProjectId === NONE_PROJECT_VALUE) return NONE_PROJECT_VALUE;
    return activeProjects.some((project) => project.id === selectedProjectId)
      ? selectedProjectId
      : NONE_PROJECT_VALUE;
  }, [activeProjects, selectedProjectId]);

  const managerId = managerAgent?.id ?? "";
  const issuesQuery = useQuery({
    queryKey: managerConsoleIssuesKey(wsId, managerId),
    queryFn: () =>
      api.listIssues({
        assignee_id: managerId,
        assignee_types: ["agent"],
        limit: MANAGER_HISTORY_LIMIT,
        sort_by: "created_at",
        sort_direction: "desc",
      }),
    select: (res) => (Array.isArray(res?.issues) ? res.issues : []),
    enabled: Boolean(wsId && managerId),
  });

  const dispatchedIssues = useMemo(() => {
    if (!managerAgent) return [] as Issue[];
    const rawIssues = Array.isArray(issuesQuery.data) ? issuesQuery.data : [];
    return rawIssues
      .filter(
        (issue) =>
          issue.assignee_type === "agent" &&
          issue.assignee_id === managerAgent.id,
      )
      .slice()
      .sort((a, b) => parseTimestamp(b.created_at) - parseTimestamp(a.created_at));
  }, [issuesQuery.data, managerAgent]);

  const agentsLoading = agentsQuery.isPending;
  const agentsError = agentsQuery.isError;
  const managerMissing = !agentsLoading && !agentsError && !managerAgent;

  const canSubmit =
    Boolean(managerAgent) &&
    !agentsLoading &&
    !agentsError &&
    title.trim().length > 0 &&
    !createIssue.isPending;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !managerAgent) return;

    const projectId =
      effectiveProjectId !== NONE_PROJECT_VALUE ? effectiveProjectId : undefined;
    const trimmedTitle = title.trim();
    const trimmedDescription = description.trim();
    const currentManagerId = managerAgent.id;

    createIssue
      .mutateAsync({
        title: trimmedTitle,
        description: trimmedDescription,
        assignee_type: "agent",
        assignee_id: currentManagerId,
        ...(projectId ? { project_id: projectId } : {}),
      })
      .then(
        (created) => {
          const ref = issueRouteRef(created);
          const successMessage = copy.submitSuccess(created.identifier);
          const actionLabel = copy.openIssue;

          void queryClient.invalidateQueries({
            queryKey: managerConsoleIssuesKey(wsId, currentManagerId),
          });
          toast.success(successMessage, {
            action: {
              label: actionLabel,
              onClick: () => navigation.push(paths.issueDetail(ref)),
            },
          });

          if (mountedRef.current) {
            setTitle("");
            setDescription("");
          }
        },
        () => {
          const errorMessage = copy.submitFailed;
          toast.error(errorMessage);
        },
      );
  };

  return (
    <div
      className="min-w-0 space-y-4"
      data-testid="relay-manager-console"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h2 className="flex items-center gap-1.5 text-title-sm font-semibold text-foreground">
            <Bot className="size-4 shrink-0 text-primary" aria-hidden />
            <span>{copy.headerTitle}</span>
          </h2>
          <p className="text-caption text-muted-foreground">
            {copy.headerDescription}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {managerAgent && (
            <div
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-1 text-caption"
              data-testid="manager-console-active-agent"
            >
              <span className="text-muted-foreground">{copy.managerActiveLabel}</span>
              <span className="max-w-40 truncate font-medium text-foreground">
                {managerAgent.name}
              </span>
            </div>
          )}
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="manager-open-upstream-audit"
            onClick={() => setUpstreamAuditOpen(true)}
          >
            <Scan className="size-3" aria-hidden />
            {copy.upstreamAuditButton}
          </Button>
        </div>
      </div>

      {agentsLoading ? (
        <div
          className="flex items-center gap-2 rounded-md border bg-muted/30 px-3 py-2.5 text-caption text-muted-foreground"
          data-testid="manager-console-agent-loading"
        >
          <Loader2
            className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
            aria-hidden
          />
          <span>{copy.managerLoading}</span>
        </div>
      ) : agentsError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-caption text-destructive"
          data-testid="manager-console-agent-error"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            <span>{copy.managerLoadFailed}</span>
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              void agentsQuery.refetch();
            }}
          >
            <RefreshCw className="size-3" aria-hidden />
            {copy.retry}
          </Button>
        </div>
      ) : managerMissing ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2.5 text-caption text-foreground"
          data-testid="manager-console-agent-missing"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <div className="min-w-0 space-y-0.5">
            <p className="font-medium">{copy.managerMissingTitle}</p>
            <p className="text-muted-foreground">{copy.managerMissingDescription}</p>
          </div>
        </div>
      ) : null}

      <section
        className="space-y-3 rounded-lg border bg-card p-4"
        aria-label={copy.dispatchTitle}
        data-testid="manager-console-dispatch-card"
      >
        <div className="space-y-0.5">
          <h3 className="flex items-center gap-1.5 text-body font-medium text-foreground">
            <Send className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span>{copy.dispatchTitle}</span>
          </h3>
          <p className="text-caption text-muted-foreground">
            {copy.dispatchDescription}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="manager-console-title">{copy.titleLabel}</Label>
            <Input
              id="manager-console-title"
              data-testid="manager-console-title-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={copy.titlePlaceholder}
              disabled={createIssue.isPending}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="manager-console-description">
              {copy.descriptionLabel}
            </Label>
            <Textarea
              id="manager-console-description"
              data-testid="manager-console-description-input"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={copy.descriptionPlaceholder}
              rows={3}
              disabled={createIssue.isPending}
            />
          </div>

          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1.5 sm:max-w-xs">
              <Label htmlFor="manager-console-project">
                {copy.projectLabel}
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
                  id="manager-console-project"
                  data-testid="manager-console-project-select"
                  className="w-full min-w-0"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_PROJECT_VALUE}>
                    {copy.projectNone}
                  </SelectItem>
                  {activeProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <Button
              type="submit"
              size="sm"
              disabled={!canSubmit}
              data-testid="manager-console-submit"
            >
              {createIssue.isPending ? (
                <>
                  <Loader2
                    className="size-3.5 animate-spin motion-reduce:animate-none"
                    aria-hidden
                  />
                  {copy.submittingLabel}
                </>
              ) : (
                <>
                  <Send className="size-3.5" aria-hidden />
                  {copy.submitLabel}
                </>
              )}
            </Button>
          </div>
        </form>
      </section>

      <section
        className="space-y-3 rounded-lg border bg-card p-4"
        aria-label={copy.historyTitle}
        data-testid="manager-console-history-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="flex items-center gap-1.5 text-body font-medium text-foreground">
              <MessageSquare
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span>{copy.historyTitle}</span>
            </h3>
            {managerAgent && !issuesQuery.isPending && !issuesQuery.isError && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-caption tabular-nums text-muted-foreground">
                {copy.historyCount(dispatchedIssues.length)}
              </span>
            )}
          </div>
          {managerAgent && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={issuesQuery.isFetching}
              data-testid="manager-console-refresh"
              onClick={() => {
                void issuesQuery.refetch();
              }}
            >
              <RefreshCw
                className={`size-3 ${
                  issuesQuery.isFetching
                    ? "animate-spin motion-reduce:animate-none"
                    : ""
                }`}
                aria-hidden
              />
              {copy.historyRefresh}
            </Button>
          )}
        </div>

        {!managerAgent ? (
          <p className="py-4 text-center text-caption text-muted-foreground">
            {copy.historyNoManager}
          </p>
        ) : issuesQuery.isPending ? (
          <div
            className="flex items-center justify-center gap-2 py-6 text-caption text-muted-foreground"
            data-testid="manager-console-history-loading"
          >
            <Loader2
              className="size-3.5 animate-spin motion-reduce:animate-none"
              aria-hidden
            />
            <span>{copy.historyLoading}</span>
          </div>
        ) : issuesQuery.isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-caption text-destructive"
            data-testid="manager-console-history-error"
          >
            <span className="flex items-center gap-2">
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
              <span>{copy.historyLoadFailed}</span>
            </span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                void issuesQuery.refetch();
              }}
            >
              {copy.retry}
            </Button>
          </div>
        ) : dispatchedIssues.length === 0 ? (
          <p
            className="rounded-md border border-dashed py-6 text-center text-caption text-muted-foreground"
            data-testid="manager-console-history-empty"
          >
            {copy.historyEmpty}
          </p>
        ) : (
          <div
            className="space-y-2"
            data-testid="manager-console-history-list"
          >
            {dispatchedIssues.map((issue) => {
              const relay = relayByIssueId.get(issue.id);
              const detailHref = paths.issueDetail(issueRouteRef(issue));
              return (
                <div
                  key={issue.id}
                  className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-md border bg-background px-3 py-2.5 transition-colors hover:bg-muted/30"
                  data-testid={`manager-console-issue-${issue.id}`}
                >
                  <AppLink
                    href={detailHref}
                    className="flex min-w-0 flex-1 items-center gap-2 text-caption hover:underline"
                    data-testid={`manager-console-issue-link-${issue.id}`}
                  >
                    <span className="shrink-0 font-mono text-muted-foreground">
                      {issue.identifier}
                    </span>
                    <span className="min-w-0 truncate font-medium text-foreground">
                      {issue.title}
                    </span>
                    <ExternalLink
                      className="size-3 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  </AppLink>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-caption font-medium ${statusBadgeClass(issue.status)}`}
                    >
                      {getStatusLabel(issue.status, copy)}
                    </span>
                    {relay && <IssueRelayBadge relay={relay} />}
                    <span
                      className="text-caption tabular-nums text-muted-foreground"
                      title={issue.created_at}
                    >
                      {formatDispatchTime(issue.created_at, isZh)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <RelayUpstreamAuditDialog
        open={upstreamAuditOpen}
        onOpenChange={setUpstreamAuditOpen}
        wsId={wsId}
        managerAgent={managerAgent}
        activeProjects={activeProjects}
        onDispatched={() => {
          if (managerAgent) {
            void queryClient.invalidateQueries({
              queryKey: managerConsoleIssuesKey(wsId, managerAgent.id),
            });
          }
        }}
      />
    </div>
  );
}
