"use client";

import { useMemo } from "react";
import { toast } from "sonner";
import {
  Archive,
  BarChart3,
  CheckCheck,
  FolderPlus,
  ListChecks,
  ListOrdered,
  MessageCircleQuestion,
  MessageSquare,
  Monitor,
  Newspaper,
  Palette,
  Shield,
  SquarePen,
  Workflow,
  Zap,
} from "@multica/ui/icons";
import { useChatStore } from "@multica/core/chat";
import type { CommandBarContext } from "@multica/core/command-bar";
import { useArchiveAllReadInbox, useMarkAllInboxRead } from "@multica/core/inbox/mutations";
import { openCreateIssueWithPreference } from "@multica/core/issues/stores";
import { useModalStore } from "@multica/core/modals";
import { useCurrentWorkspace, useWorkspacePaths } from "@multica/core/paths";
import { useIsGuest } from "@multica/core/permissions";
import { useShortcut } from "@multica/core/shortcuts";
import { isFloatingChatRouteSuppressed } from "../../chat/floating-chat-visibility";
import { useNavigation } from "../../navigation";
import { useT } from "../../i18n";
import { usePalette } from "../palette-context";
import type { PaletteCommand } from "../types";

const MEMBER_ONLY_COMMAND_IDS = new Set([
  "new-issue",
  "chat-with-agent",
  "new-project",
  "new-autopilot",
  "relay-overview",
  "relay-b2-decisions",
  "relay-morning-digest",
  "relay-queue",
  "relay-pipeline-dag",
  "relay-mission-control",
  "relay-analytics",
]);

/**
 * Commands that exist everywhere. `primary` ones form the empty state's New
 * group; the rest surface once the user types.
 */
export function useGlobalCommands(contexts: readonly CommandBarContext[]): PaletteCommand[] {
  const { t } = useT("search");
  const { t: tInbox } = useT("inbox");
  const palette = usePalette();
  const p = useWorkspacePaths();
  const navigation = useNavigation();
  const createIssueShortcut = useShortcut("createIssue");
  const toggleChatShortcut = useShortcut("toggleChat");
  const markAllRead = useMarkAllInboxRead();
  const archiveAllRead = useArchiveAllReadInbox();
  // A guest (MUL-9420) creates nothing and never chats with agents.
  const guest = useIsGuest(useCurrentWorkspace()?.id);

  const projectContext = contexts.find((c) => c.kind === "project");
  const projectId = projectContext?.kind === "project" ? projectContext.project.id : null;
  const inboxContext = contexts.find((c) => c.kind === "inbox");
  const inbox = inboxContext?.kind === "inbox" ? inboxContext : null;
  const { pathname } = navigation;

  return useMemo<PaletteCommand[]>(() => {
    const chatPath = p.chat();
    const relayPath = p.relay();
    const commands: PaletteCommand[] = [
      {
        id: "new-issue",
        label: t(($) => $.commands.new_issue),
        icon: SquarePen,
        keywords: ["new", "issue", "create", "add", "新建", "任务"],
        shortcut: createIssueShortcut,
        run: () => openCreateIssueWithPreference(projectId ? { project_id: projectId } : undefined),
        primary: true,
      },
      {
        id: "chat-with-agent",
        label: t(($) => $.commands.chat_with_agent),
        icon: MessageSquare,
        keywords: ["chat", "agent", "talk", "ask", "对话", "聊天", "智能体"],
        shortcut: toggleChatShortcut,
        run: () => {
          // ⌘J opens the floating chat where it is available; elsewhere (the
          // Chat page itself, or with the overlay turned off) go to Chat.
          const chat = useChatStore.getState();
          if (chat.floatingChatEnabled && !isFloatingChatRouteSuppressed(pathname, chatPath)) {
            chat.setOpen(true);
          } else {
            navigation.push(chatPath);
          }
        },
        primary: true,
      },
      {
        id: "new-project",
        label: t(($) => $.commands.new_project),
        icon: FolderPlus,
        keywords: ["new", "project", "create", "add", "新建", "项目"],
        run: () => useModalStore.getState().open("create-project"),
      },
      {
        id: "new-autopilot",
        label: t(($) => $.commands.new_autopilot),
        icon: Zap,
        keywords: ["new", "autopilot", "automation", "schedule", "create", "新建", "自动化"],
        run: () => palette.openHostDialog({ type: "new-autopilot" }),
      },
      {
        id: "inbox-mark-all-read",
        label: t(($) => $.inbox.mark_all_read),
        icon: CheckCheck,
        keywords: ["inbox", "read", "all", "收件箱", "已读"],
        run: () => {
          if (inbox) {
            inbox.markAllRead();
            return;
          }
          markAllRead.mutateAsync(undefined).catch((err: unknown) =>
            toast.error(
              err instanceof Error && err.message
                ? err.message
                : tInbox(($) => $.errors.mark_all_read_failed),
            ),
          );
        },
      },
      {
        id: "inbox-archive-all-read",
        label: t(($) => $.inbox.archive_all_read),
        icon: Archive,
        keywords: ["inbox", "archive", "read", "收件箱", "归档"],
        run: () => {
          if (inbox) {
            inbox.archiveAllRead();
            return;
          }
          archiveAllRead.mutateAsync(undefined).catch((err: unknown) =>
            toast.error(
              err instanceof Error && err.message
                ? err.message
                : tInbox(($) => $.errors.archive_all_read_failed),
            ),
          );
        },
      },
      {
        id: "theme",
        label: t(($) => $.commands.change_theme),
        icon: Palette,
        keywords: ["theme", "appearance", "dark", "light", "system", "mode", "color", "colour", "主题", "深色", "浅色", "配色"],
        page: { type: "theme" },
      },
      {
        id: "feedback",
        label: t(($) => $.commands.send_feedback),
        icon: MessageCircleQuestion,
        keywords: ["feedback", "bug", "report", "support", "反馈"],
        run: () => useModalStore.getState().open("feedback"),
      },
      {
        id: "relay-overview",
        label: t(($) => $.commands.relay_overview),
        icon: ListChecks,
        keywords: ["relay", "8+2", "overview", "dock", "board", "接力", "总览", "面板"],
        run: () => navigation.push(relayPath),
      },
      {
        id: "relay-b2-decisions",
        label: t(($) => $.commands.relay_b2_decisions),
        icon: Shield,
        keywords: ["relay", "8+2", "b2", "decision", "decisions", "approval", "redline", "blocked", "接力", "红线", "审批", "待决", "决策"],
        run: () => navigation.push(`${relayPath}?view=list`),
      },
      {
        id: "relay-morning-digest",
        label: t(($) => $.commands.relay_morning_digest),
        icon: Newspaper,
        keywords: ["relay", "8+2", "digest", "morning", "daily", "summary", "report", "接力", "晨报", "日报", "简报", "汇总"],
        run: () => navigation.push(`${relayPath}?view=digest`),
      },
      {
        id: "relay-queue",
        label: t(($) => $.commands.relay_queue),
        icon: ListOrdered,
        keywords: ["relay", "8+2", "queue", "ordered", "backlog", "dev", "接力", "队列", "研发", "有序", "排队"],
        run: () => navigation.push(`${relayPath}?view=queue`),
      },
      {
        id: "relay-pipeline-dag",
        label: t(($) => $.commands.relay_pipeline_dag),
        icon: Workflow,
        keywords: ["relay", "8+2", "dag", "pipeline", "dependency", "dependencies", "graph", "flow", "接力", "流水线", "依赖", "拓扑", "流程图"],
        run: () => navigation.push(`${relayPath}?view=pipeline`),
      },
      {
        id: "relay-mission-control",
        label: t(($) => $.commands.relay_mission_control),
        icon: Monitor,
        keywords: ["relay", "8+2", "mission", "wall", "live", "control", "接力", "作战墙", "监控", "实时"],
        run: () => navigation.push(`${relayPath}?view=mission`),
      },
      {
        id: "relay-analytics",
        label: t(($) => $.commands.relay_analytics),
        icon: BarChart3,
        keywords: ["relay", "8+2", "analytics", "failure", "rework", "quality", "接力", "质量", "复盘", "归因"],
        run: () => navigation.push(`${relayPath}?view=analytics`),
      },
    ];
    return guest ? commands.filter((command) => !MEMBER_ONLY_COMMAND_IDS.has(command.id)) : commands;
  }, [
    archiveAllRead,
    createIssueShortcut,
    guest,
    inbox,
    markAllRead,
    navigation,
    p,
    palette,
    pathname,
    projectId,
    t,
    tInbox,
    toggleChatShortcut,
  ]);
}
