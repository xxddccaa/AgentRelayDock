import { AlarmClock, BellOff, CircleDot, CodeXml, Command, FileText, Flag, Folder, FolderKanban, Gauge, Globe, History, Inbox, Layers, ListChecks, ListPlus, Lock, MessageSquarePlus, Mic, Palette, PanelLeft, Pin, Quote, Server, Sparkles, Target, Terminal, Users, WeChat, Workflow, type IconComponent } from "@multica/ui/icons";
import type { SupportedLocale } from "@multica/core/i18n";
import type { WorkspacePaths } from "@multica/core/paths";
import type { ReleaseStamp } from "@multica/core/whats-new";
import { ANNOTATIONS_HERO, CHAT_STEERING_HERO, CHAT_WAKEUP_HERO, DOCS_HERO, ENVIRONMENTS_HERO, INBOX_TABS_HERO, INBOX_TRIAGE_HERO, ISSUE_RELATIONS_HERO, PROJECT_FOLDERS_HERO, PROJECT_OVERVIEW_HERO, QUICK_SWITCH_HERO, SNOOZE_HERO, THEMES_HERO, VOICE_HERO, WEIXIN_HERO, type WhatsNewHero } from "./heroes";

export interface HighlightCopy {
  title: string;
  /** How to use it, in one or two sentences — not what changed internally. */
  body: string;
}

export type HighlightAction =
  | { kind: "command-palette" }
  | { kind: "route"; to: (paths: WorkspacePaths) => string }
  | { kind: "external"; href: string };

export interface WhatsNewHighlight {
  /** Stable within its release; used as the React key and in tests. */
  id: string;
  icon: IconComponent;
  /** English is required; production entries in WHATS_NEW_RELEASES must cover every SupportedLocale. */
  copy: { en: HighlightCopy } & Partial<Record<SupportedLocale, HighlightCopy>>;
  action?: HighlightAction;
  /** Puts the highlight in the What's new deck; highlights without one stay in the panel. */
  hero?: WhatsNewHero;
}

export interface WhatsNewRelease extends ReleaseStamp {
  highlights: WhatsNewHighlight[];
}

/** The first release dealt as a corner deck; see WHATS_NEW_RELEASES. */
export const WHATS_NEW_DECK_SINCE = "0.9.0";

/**
 * In-app highlights per release, newest first. Not the changelog: only
 * user-visible changes worth discovering, with copy that
 * says how to use the feature. Fix-only releases get no entry, so they are
 * never marked as new in the panel. Versions and dates must
 * match the changelog entry the highlights come from.
 *
 * From WHATS_NEW_DECK_SINCE on, every entry needs at least one highlight with
 * hero art: only those reach the corner deck, and an entry without one would
 * reach users only through the Help menu.
 */
export type CompleteWhatsNewRelease = Omit<WhatsNewRelease, "highlights"> & {
  highlights: (Omit<WhatsNewHighlight, "copy"> & {
    copy: Record<SupportedLocale, HighlightCopy>;
  })[];
};

export const WHATS_NEW_RELEASES: CompleteWhatsNewRelease[] = [
  {
    version: "0.14.0",
    date: "2026-12-02",
    highlights: [
      {
        id: "workspace-docs",
        icon: FileText,
        hero: DOCS_HERO,
        action: { kind: "route", to: (p) => p.docs() },
        copy: {
          en: {
            title: "Write docs with your team and agents",
            body: "Click Docs in the app rail to keep notes, decisions, and runbooks. Select text and choose Comment to discuss it, and @-mention an agent there to hand it the edit.",
          },
          "zh-Hans": {
            title: "和团队、智能体一起写文档",
            body: "点击应用侧栏的「知识库」，记录笔记、决策和操作手册。选中文字后点「评论」即可讨论，在评论里 @ 智能体就能让它来改。",
          },
        },
      },
    ],
  },
  {
    version: "0.13.0",
    date: "2026-11-25",
    highlights: [
      {
        id: "issue-relations",
        icon: Flag,
        hero: ISSUE_RELATIONS_HERO,
        copy: {
          en: {
            title: "Let an issue wait for others",
            body: "In an issue's menu, choose Relations → Wait for another task, or add one under Relations in its sidebar. When those issues end, an agent assignee starts on its own and a person is notified.",
          },
          "zh-Hans": {
            title: "让任务等其他任务完成再开始",
            body: "在任务菜单中选择「关系 → 等待其他任务」，或在侧栏的「关系」里添加。这些任务结束后，负责的智能体会自动开始，负责的成员会收到通知。",
          },
        },
      },
      {
        id: "squad-direct-handoff",
        icon: Users,
        action: { kind: "route", to: (p) => p.squads() },
        copy: {
          en: {
            title: "Let squad members hand off directly",
            body: "If you manage a squad, open it and set Collaboration to Members hand off directly. Members then pass the issue to each other, and the leader steps in only when a limit is reached or a run fails.",
          },
          "zh-Hans": {
            title: "让小队成员直接交接",
            body: "如果你管理一个小队，打开它，把「协作方式」设为「成员直接交接」。成员之间会直接传递任务，只有达到上限或运行失败时才交回队长。",
          },
        },
      },
      {
        id: "chat-wakeup-timing",
        icon: AlarmClock,
        action: { kind: "route", to: (p) => p.chat() },
        copy: {
          en: {
            title: "Change when a wakeup checks back",
            body: "In a chat, open Wakeups from the strip above the message box or the alarm clock in the header, then click the clock beside a wakeup to change its timing.",
          },
          "zh-Hans": {
            title: "修改唤醒的时间",
            body: "在聊天中，点输入框上方的提示条或页头的闹钟打开「唤醒」，再点某条唤醒旁的时钟即可修改时间。",
          },
        },
      },
    ],
  },
  {
    version: "0.12.2",
    date: "2026-11-24",
    highlights: [
      {
        id: "quick-switch-agents",
        icon: Users,
        hero: QUICK_SWITCH_HERO,
        copy: {
          en: {
            title: "Pick your usual agent in one keystroke",
            body: "When you create an issue with an agent, your three most-used agents and squads sit next to Created by. Click one or press Alt/Option+1–3 to switch, or click the arrow beside them to search them all.",
          },
          "zh-Hans": {
            title: "一键切换常用智能体",
            body: "通过智能体创建任务时，「创建者」旁会列出你最常用的三个智能体或小队。点击或按 Alt/Option+1–3 即可切换，点旁边的箭头可以搜索全部。",
          },
        },
      },
      {
        id: "squad-handoff-notifications",
        icon: BellOff,
        action: { kind: "route", to: (p) => `${p.settings()}?tab=notifications` },
        copy: {
          en: {
            title: "Keep squad handoffs out of your Inbox",
            body: "In Settings → Notifications, turn off Include squad handoffs under Comments to stop the comments a squad's leader and agents pass work with. @mentions of you and runs that need attention still arrive.",
          },
          "zh-Hans": {
            title: "让小队内部交接不进收件箱",
            body: "在「设置 → 通知」的「评论」下关闭「包含小队内部交接」，小队队长和成员之间派活、回报的评论就不再通知你。@你的评论和需要关注的运行照常通知。",
          },
        },
      },
      {
        id: "squad-usage",
        icon: Gauge,
        action: { kind: "route", to: (p) => p.usage() },
        copy: {
          en: {
            title: "See usage by squad",
            body: "On Analytics, pick a squad in the Attribution filter to scope every chart to it, or group the leaderboard and errors by squad. Expand a squad to see what each member spent.",
          },
          "zh-Hans": {
            title: "按小队查看用量",
            body: "在「统计」页的「归属」筛选里选一个小队，所有图表就只看它；也可以把排行榜和错误按小队分组。展开小队能看到每个成员的消耗。",
          },
        },
      },
    ],
  },
  {
    version: "0.12.1",
    date: "2026-11-24",
    highlights: [
      {
        id: "inbox-triage",
        icon: Inbox,
        hero: INBOX_TRIAGE_HERO,
        action: { kind: "route", to: (p) => p.inbox() },
        copy: {
          en: {
            title: "Triage the Inbox from the keyboard",
            body: "On the Inbox page, press J and K to move to the next or previous notification without archiving, and U to mark the open one unread. Right-click a notification in the Work panel's Inbox to mark it unread, archive, or delete it.",
          },
          "zh-Hans": {
            title: "用键盘处理收件箱",
            body: "在收件箱页面按 J、K 切换到下一条或上一条通知，不会归档；按 U 把当前通知标为未读。在「工作」面板的收件箱里右键一条通知，可以标为未读、归档或删除。",
          },
        },
      },
    ],
  },
  {
    version: "0.12.0",
    date: "2026-11-23",
    highlights: [
      {
        id: "inbox-tabs",
        icon: Inbox,
        hero: INBOX_TABS_HERO,
        action: { kind: "route", to: (p) => p.inbox() },
        copy: {
          en: {
            title: "Handle every notification on the Inbox page",
            body: "Click a notification in the Work panel's Inbox and it opens on the Inbox page, with its actions in one bar. Switch between the Inbox, Snoozed, and Archived tabs at the top of the section; press E to archive and H to snooze.",
          },
          "zh-Hans": {
            title: "在收件箱页面处理所有通知",
            body: "在「工作」面板的收件箱里点一条通知，它会在收件箱页面打开，相关操作都在同一个操作栏里。分区顶部可切换「收件箱」「已延后」「已归档」三个页签；按 E 归档，按 H 延后。",
          },
        },
      },
      {
        id: "project-overview",
        icon: Target,
        hero: PROJECT_OVERVIEW_HERO,
        action: { kind: "route", to: (p) => p.projects() },
        copy: {
          en: {
            title: "See how a project is going",
            body: "Open a project: the Overview tab shows its description at full width, next to progress, a weekly trend, and the finish date the recent pace points to. The Activity tab lists what changed. Cancelled issues don't count toward progress.",
          },
          "zh-Hans": {
            title: "随时了解项目进展",
            body: "打开一个项目，「概览」页签会整宽显示项目说明，旁边是进度、每周趋势，以及按近期速度预计的完成日期。「活动」页签列出项目的变化。已取消的任务不计入进度。",
          },
        },
      },
      {
        id: "editor-live-blocks",
        icon: CodeXml,
        copy: {
          en: {
            title: "Preview HTML and Mermaid while you edit",
            body: "In an issue description you're editing, start a code block with ```html or ```mermaid and the preview renders in place. Click its title bar to add or rename the title, and press Enter on the selected block to edit the source.",
          },
          "zh-Hans": {
            title: "编辑时直接预览 HTML 和 Mermaid",
            body: "编辑任务描述时，用 ```html 或 ```mermaid 开始一个代码块，预览会直接显示在原位。点标题栏可添加或重命名标题；选中代码块后按 Enter 即可编辑源码。",
          },
        },
      },
    ],
  },
  {
    version: "0.11.0",
    date: "2026-11-18",
    highlights: [
      {
        id: "chat-wakeups",
        icon: AlarmClock,
        hero: CHAT_WAKEUP_HERO,
        action: { kind: "route", to: (p) => p.chat() },
        copy: {
          en: {
            title: "Agents come back to report in chat",
            body: "Ask an agent in chat to tell you when an issue is done or a PR merges, and it reports back in the same conversation; it also follows up when it asks someone else for you. The strip above the message box shows what it's waiting for.",
          },
          "zh-Hans": {
            title: "智能体会回到聊天里汇报",
            body: "在聊天中让智能体在任务完成或 PR 合并时告诉你，它会回到同一个对话里汇报；替你找人要答复或评审时，它也会自动跟进。输入框上方的提示条会显示它正在等什么。",
          },
        },
      },
      {
        id: "chat-steering",
        icon: MessageSquarePlus,
        hero: CHAT_STEERING_HERO,
        action: { kind: "route", to: (p) => p.chat() },
        copy: {
          en: {
            title: "Add to a reply while it's running",
            body: "While an agent replies in chat, keep typing and send: when the box says Add to current run, your message joins that reply without stopping it. With an attachment, among other cases, it says Start after this run and waits for the next turn.",
          },
          "zh-Hans": {
            title: "在回复进行中补充要求",
            body: "智能体在聊天中回复时，可以继续输入并发送：输入框显示「插话到当前运行」时，消息会并入这次回复，不会打断它。带附件等情况会显示「本轮结束后开始」，消息会等到下一轮再处理。",
          },
        },
      },
      {
        id: "weixin-channel",
        icon: WeChat,
        hero: WEIXIN_HERO,
        action: { kind: "route", to: (p) => p.agents() },
        copy: {
          en: {
            title: "Chat with an agent from WeChat",
            body: "Open an agent you own, choose Add messaging channel under Messaging, pick WeChat, and scan the QR code with your own WeChat. Then message the bot privately in WeChat; replies and files come back there.",
          },
          "zh-Hans": {
            title: "在微信里和智能体对话",
            body: "打开你拥有的智能体，在「消息渠道」中选择「添加消息渠道」→「微信」，用你自己的微信扫码。之后在微信里私聊这个机器人，回复和文件都会发回微信。",
          },
        },
      },
      {
        id: "project-folders",
        icon: Folder,
        hero: PROJECT_FOLDERS_HERO,
        action: { kind: "route", to: (p) => p.projects() },
        copy: {
          en: {
            title: "Organize projects into folders",
            body: "In the sidebar, click + next to Projects and choose New folder, then drag projects into it or pick Move to folder from a project's menu. On Projects, open Display settings to group by folder.",
          },
          "zh-Hans": {
            title: "用文件夹整理项目",
            body: "在侧栏「项目」旁点「+」→「新建文件夹」，再把项目拖进去，或在项目菜单里选「移动到文件夹」。在「项目」页打开「显示设置」，还可以按文件夹分组。",
          },
        },
      },
    ],
  },
  {
    version: "0.10.0",
    date: "2026-11-16",
    highlights: [
      {
        id: "inbox-snooze",
        icon: AlarmClock,
        hero: SNOOZE_HERO,
        action: { kind: "route", to: (p) => p.inbox() },
        copy: {
          en: {
            title: "Snooze a notification until later",
            body: "Your Inbox now sits at the top of the Work panel. Hover a notification and click the clock, or press H on an open issue, to pick when it comes back; until then it waits in the Snoozed view.",
          },
          "zh-Hans": {
            title: "把通知延后处理",
            body: "收件箱现在位于「工作」面板顶部。悬停一条通知并点闹钟按钮，或在打开的任务上按 H，选好它回来的时间；在那之前，它会待在「已延后」视图里。",
          },
        },
      },
      {
        id: "desktop-voice-input",
        icon: Mic,
        hero: VOICE_HERO,
        copy: {
          en: {
            title: "Dictate instead of typing on desktop",
            body: "In the desktop app, turn on Settings → Voice input, then tap the mic in chat, a comment, or a reply to dictate, or hold it while you talk. The first time, pick a speech model to download; audio is transcribed on your computer.",
          },
          "zh-Hans": {
            title: "在桌面端用语音代替打字",
            body: "在桌面端打开「设置 → 语音输入」，然后在聊天、评论或回复的输入框里点麦克风开始听写，也可以按住麦克风说话。第一次使用时选一个语音模型下载，录音只在你的电脑上转写。",
          },
        },
      },
      {
        id: "project-board-archive",
        icon: FolderKanban,
        action: { kind: "route", to: (p) => p.projects() },
        copy: {
          en: {
            title: "Plan projects on a board, and archive finished ones",
            body: "On Projects, open Display settings to switch to Board or group by status, priority, or lead, and search from the header. Archive a project from its menu to hide it, and restore it any time from Archived projects.",
          },
          "zh-Hans": {
            title: "用看板管理项目，并归档已完成的项目",
            body: "在「项目」页打开「显示设置」，可以切换到看板，或按状态、优先级、负责人分组，也可以在页头搜索。在项目菜单里选「归档」即可把它隐藏，之后随时可以在「已归档的项目」里恢复。",
          },
        },
      },
      {
        id: "quieter-others-issues",
        icon: BellOff,
        action: { kind: "route", to: (p) => `${p.settings()}?tab=notifications` },
        copy: {
          en: {
            title: "Hear less from other people's issues",
            body: "At the top of someone else's issue, click Unsubscribe & archive or press Shift+E to stop its updates in one step. Their issues now send only key updates; to get everything, set Other people's issues to All activity in Settings → Notifications.",
          },
          "zh-Hans": {
            title: "少收一些别人任务的通知",
            body: "在别人的任务顶部点「取消订阅并归档」，或按 Shift+E，一步停掉它的更新。别人的任务现在默认只通知关键更新；想收到全部，可在「设置 → 通知」把「别人的任务」改为「全部动态」。",
          },
        },
      },
      {
        id: "batch-edit",
        icon: ListChecks,
        action: { kind: "route", to: (p) => p.issues() },
        copy: {
          en: {
            title: "Edit many issues at once",
            body: "Select issues in a list, then use the bar at the bottom to change labels, project, or due date; More actions covers start date, parent, and custom properties. If some are skipped, click Select only these to fix and retry them.",
          },
          "zh-Hans": {
            title: "一次修改多个任务",
            body: "在列表里选中多个任务，用底部的操作栏修改标签、项目或截止日期；开始日期、父任务和自定义属性在「更多操作」里。有任务被跳过时，点「只选中这些」单独处理它们。",
          },
        },
      },
      {
        id: "agent-made-themes",
        icon: Sparkles,
        action: { kind: "route", to: (p) => `${p.settings()}?tab=appearance` },
        copy: {
          en: {
            title: "Have an agent make your theme",
            body: "In a chat or an issue, ask any agent for a theme and describe the colors, background, or glass look you want. It builds and checks the theme and hands it to you; then switch to it in Settings → Appearance.",
          },
          "zh-Hans": {
            title: "让智能体帮你做主题",
            body: "在聊天或任务里请任意智能体做一个主题，说清想要的颜色、背景或玻璃效果。它会制作并检查好主题交给你，之后在「设置 → 外观」里切换即可。",
          },
        },
      },
    ],
  },
  {
    version: "0.9.0",
    date: "2026-11-13",
    highlights: [
      {
        id: "community-themes",
        icon: Palette,
        hero: THEMES_HERO,
        action: { kind: "route", to: (p) => `${p.settings()}?tab=appearance` },
        copy: {
          en: {
            title: "Install, import, or make a theme",
            body: "In Settings → Appearance, click Manage next to Theme to browse and install community themes, or use Import theme for a .zip or folder. Switch themes any time from Theme in the account menu.",
          },
          "zh-Hans": {
            title: "安装、导入或制作主题",
            body: "在「设置 → 外观」里点「主题」旁的「管理」，浏览并安装社区主题；也可以用「导入主题」导入 .zip 文件或文件夹。之后随时在账户菜单的「主题」里切换。",
          },
        },
      },
      {
        id: "environment-controls",
        icon: Server,
        hero: ENVIRONMENTS_HERO,
        copy: {
          en: {
            title: "Run an issue's services from its sidebar",
            body: "Open an issue and use Start an environment under Environments in its sidebar. Each service's menu can view its logs, restart, or stop it, and desktop apps can be brought forward with Switch to window.",
          },
          "zh-Hans": {
            title: "在任务侧栏里管理服务",
            body: "打开一个任务，在侧栏「环境」里点「启动环境」。每个服务的菜单里可以查看日志、重启或停止；桌面应用可以用「切到窗口」切到前台。",
          },
        },
      },
      {
        id: "chat-annotations",
        icon: Quote,
        hero: ANNOTATIONS_HERO,
        action: { kind: "route", to: (p) => p.chat() },
        copy: {
          en: {
            title: "Annotate an agent's chat reply",
            body: "In Chat, select text in an agent's reply and add a note. Saved notes wait in the message box and are sent with your next message, with or without more text.",
          },
          "zh-Hans": {
            title: "批注智能体的聊天回复",
            body: "在「聊天」里选中智能体回复中的文字并添加批注。保存的批注会留在输入框里，随下一条消息一起发送，也可以不另写文字直接发送。",
          },
        },
      },
    ],
  },
  {
    version: "0.8.2",
    date: "2026-11-10",
    highlights: [
      {
        id: "appearance-themes",
        icon: Palette,
        action: { kind: "route", to: (p) => `${p.settings()}?tab=appearance` },
        copy: {
          en: {
            title: "Pick a theme and fonts in Appearance",
            body: "Go to Settings → Appearance to choose one of five built-in themes. You can also set fonts and sizes for the interface and for content, and adjust density and contrast. Your choices are saved on this device.",
          },
          "zh-Hans": {
            title: "在「外观」里选择主题和字体",
            body: "进入「设置 → 外观」，从 5 套内置主题中选一套。还可以分别设置界面文字和内容文字的字体与字号，并调整信息密度和对比度。这些选择保存在本设备上。",
          },
        },
      },
      {
        id: "private-projects",
        icon: Lock,
        action: { kind: "route", to: (p) => p.projects() },
        copy: {
          en: {
            title: "Keep a project to its members",
            body: "When you create a project, or later in its properties, set Access to Project members only and add the people who need it. Its issues, comments, and attachments are then visible only to them and to workspace owners and admins.",
          },
          "zh-Hans": {
            title: "让项目只对成员可见",
            body: "创建项目时，或之后在项目属性里，把「访问权限」设为「仅项目成员」，再添加需要的人。项目中的任务、评论和附件就只有他们以及工作区所有者和管理员能看到。",
          },
        },
      },
      {
        id: "issue-environments",
        icon: Server,
        copy: {
          en: {
            title: "See the services an issue started",
            body: "Open an issue and check Environments in its sidebar for the services its agent runs started, with status, link, and time left. On macOS and Linux, agents can keep a service running with multica env start.",
          },
          "zh-Hans": {
            title: "查看任务启动的服务",
            body: "打开一个任务，在侧栏的「环境」里查看智能体运行时启动的服务，以及状态、链接和剩余时间。在 macOS 和 Linux 上，智能体可以用 multica env start 让服务持续运行。",
          },
        },
      },
    ],
  },
  {
    version: "0.8.1",
    date: "2026-11-06",
    highlights: [
      {
        id: "skill-versions",
        icon: History,
        action: { kind: "route", to: (p) => p.skills() },
        copy: {
          en: {
            title: "Restore an earlier version of a skill",
            body: "Open a skill and go to History to see what each saved version contained. Restore one, and it becomes the newest version for your agents' next runs.",
          },
          "zh-Hans": {
            title: "把 skill 恢复到旧版本",
            body: "打开一个 skill，进入「历史」查看每个已保存版本的内容。恢复其中一个后，它会成为最新版本，智能体下次运行时使用。",
          },
        },
      },
      {
        id: "unread-view",
        icon: CircleDot,
        action: { kind: "route", to: (p) => p.views() },
        copy: {
          en: {
            title: "See only unread issues",
            body: "In Views, star the built-in Unread view to add it to the sidebar. You can also filter any view by Read state → Unread.",
          },
          "zh-Hans": {
            title: "只看未读任务",
            body: "在「视图」里给内置的「未读」视图加星标，就能把它放进侧栏。也可以在任何视图里按「阅读状态 → 未读」筛选。",
          },
        },
      },
      {
        id: "pin-workspaces",
        icon: Pin,
        copy: {
          en: {
            title: "Pin your main workspaces",
            body: "Open the workspace switcher and click the pin next to a workspace to keep it at the top. Unread dots still show on pinned workspaces.",
          },
          "zh-Hans": {
            title: "置顶常用工作区",
            body: "打开工作区切换菜单，点工作区旁的图钉即可把它固定在顶部。置顶的工作区照样显示未读提示。",
          },
        },
      },
    ],
  },
  {
    version: "0.8.0",
    date: "2026-11-03",
    highlights: [
      {
        id: "workspace-layout",
        icon: PanelLeft,
        copy: {
          en: {
            title: "A new workspace layout",
            body: "The bar on the left switches between Work, Team, Chat, Inbox, and Auto. Collapse or resize the side panel next to it to make room.",
          },
          "zh-Hans": {
            title: "全新工作区布局",
            body: "左侧的导航栏在 工作、团队、聊天、收件箱 和 自动化 之间切换，旁边的侧边面板可以折叠，也可以拖动调整宽度。",
          },
        },
      },
      {
        id: "views",
        icon: Layers,
        action: { kind: "route", to: (p) => p.views() },
        copy: {
          en: {
            title: "Rebuilt views",
            body: "Save views as favorites, combine or exclude filters, and filter by agent status or “Me and my agents”.",
          },
          "zh-Hans": {
            title: "重做的视图",
            body: "可以收藏视图、组合或排除筛选条件，还能按智能体状态或“我和我的智能体”筛选。",
          },
        },
      },
      {
        id: "runtime-concurrency",
        icon: Gauge,
        action: { kind: "route", to: (p) => p.runtimes() },
        copy: {
          en: {
            title: "Limit concurrent runs per runtime",
            body: "Open a runtime and set how many runs it handles at once. Extra runs wait in the queue.",
          },
          "zh-Hans": {
            title: "限制运行时的并发数",
            body: "打开某个运行时，设置它同时处理多少个运行，超出的运行会排队等待。",
          },
        },
      },
    ],
  },
  {
    version: "0.7.2",
    date: "2026-10-30",
    highlights: [
      {
        id: "command-bar",
        icon: Command,
        action: { kind: "command-palette" },
        copy: {
          en: {
            title: "A new command bar",
            body: "Select a few issues and open the command bar to change them all at once. It also searches the workspace and turns a sentence into a new issue for an agent.",
          },
          "zh-Hans": {
            title: "全新命令栏",
            body: "选中几个任务后打开命令栏，就能一起修改。它还能搜索整个工作区，或把一句话变成交给智能体的新任务。",
          },
        },
      },
      {
        id: "property-options",
        icon: ListPlus,
        copy: {
          en: {
            title: "Up to 200 property options",
            body: "Single- and multi-select properties can hold up to 200 options, searchable by text or pinyin.",
          },
          "zh-Hans": {
            title: "属性选项增至 200 个",
            body: "单选和多选属性最多可设 200 个选项，支持按文字或拼音搜索。",
          },
        },
      },
    ],
  },
  {
    version: "0.7.1",
    date: "2026-10-27",
    highlights: [
      {
        id: "devin-cli",
        icon: Terminal,
        action: { kind: "route", to: (p) => p.runtimes() },
        copy: {
          en: {
            title: "Run tasks on Devin CLI",
            body: "Agents can run on your local Devin CLI, with session resume, project skills, and MCP.",
          },
          "zh-Hans": {
            title: "用本机的 Devin CLI 运行任务",
            body: "智能体可以在你本机的 Devin CLI 上运行，支持恢复会话、项目 skill 和 MCP。",
          },
        },
      },
      {
        id: "traditional-chinese",
        icon: Globe,
        action: { kind: "route", to: (p) => `${p.settings()}?tab=preferences` },
        copy: {
          en: {
            title: "Multica in Traditional Chinese",
            body: "Switch the app language in Settings → Preferences.",
          },
          "zh-Hans": {
            title: "支持繁体中文",
            body: "在 设置 → 偏好设置 中切换界面语言。",
          },
        },
      },
    ],
  },
  {
    version: "0.7.0",
    date: "2026-10-23",
    highlights: [
      {
        id: "workflows-for-everyone",
        icon: Workflow,
        action: { kind: "route", to: (p) => `${p.settings()}?tab=workflows` },
        copy: {
          en: {
            title: "Every member can create workflows",
            body: "Any member can create and duplicate workflows. Creators and admins can edit them and set up handoffs.",
          },
          "zh-Hans": {
            title: "所有成员都能创建工作流",
            body: "任何成员都可以创建和复制工作流，创建者和管理员可以编辑并设置交接。",
          },
        },
      },
      {
        id: "runtime-sharing",
        icon: Users,
        action: { kind: "route", to: (p) => p.runtimes() },
        copy: {
          en: {
            title: "Share a runtime with chosen members",
            body: "Pick exactly who can use a runtime, not just everyone or only you. Tightening access shows the affected agents first.",
          },
          "zh-Hans": {
            title: "把运行时共享给指定成员",
            body: "可以精确选择谁能使用某个运行时，而不只是所有人或仅自己。收紧权限前会先列出受影响的智能体。",
          },
        },
      },
    ],
  },
];

export function highlightCopy(highlight: WhatsNewHighlight, language: string): HighlightCopy {
  return highlight.copy[language as SupportedLocale] ?? highlight.copy.en;
}
