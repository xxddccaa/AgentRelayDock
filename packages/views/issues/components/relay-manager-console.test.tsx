import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import type {
  Agent,
  Issue,
  Project,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { RelayManagerConsole } from "./relay-manager-console";
import { parseRelayCommandCenterView } from "./relay-overview-dialog";

const mockLocale = vi.hoisted(() => ({ current: "en" }));
const mockRelayState = vi.hoisted(() => ({
  relays: [] as WorkspaceRelaySummary[],
}));

const apiMocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listProjects: vi.fn(),
  listIssues: vi.fn(),
  createIssue: vi.fn(),
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({
    issueDetail: (ref: string) => `/acme/issues/${ref}`,
    relay: () => "/acme/relay",
  }),
}));

vi.mock("../hooks/use-workspace-relays", () => ({
  useWorkspaceRelayMap: () => ({
    relays: mockRelayState.relays,
    relayByIssueId: new Map(mockRelayState.relays.map((item) => [item.issue_id, item])),
    b2BlockedIssueIds: new Set<string>(),
    b2BlockedCount: 0,
    isLoading: false,
  }),
}));

vi.mock("../../i18n", async () => {
  const { default: enIssues } = await import("../../locales/en/issues.json");
  const { default: zhIssues } = await import("../../locales/zh-Hans/issues.json");
  const makeProxy = (node: unknown): unknown =>
    new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (typeof prop !== "string") return undefined;
          const next =
            node && typeof node === "object"
              ? (node as Record<string, unknown>)[prop]
              : undefined;
          return typeof next === "string" ? next : makeProxy(next);
        },
      },
    );
  const enRoot = makeProxy(enIssues);
  const zhRoot = makeProxy(zhIssues);
  return {
    useLocale: () => mockLocale.current,
    useT: () => ({
      i18n: { language: mockLocale.current },
      t: (selector: (r: unknown) => string, params?: Record<string, string | number>) => {
        const root = mockLocale.current.startsWith("zh") ? zhRoot : enRoot;
        const template = selector(root);
        if (typeof template !== "string") return "Translated";
        if (!params) return template;
        return template.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params[key] ?? ""));
      },
    }),
  };
});

vi.mock("../../navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../navigation")>()),
  AppLink: ({
    children,
    href,
    onClick,
    className,
    "data-testid": testId,
  }: {
    children: ReactNode;
    href: string;
    onClick?: () => void;
    className?: string;
    "data-testid"?: string;
  }) => (
    <a href={href} onClick={onClick} className={className} data-testid={testId}>
      {children}
    </a>
  ),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const navigation: NavigationAdapter = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  pathname: "/acme/relay",
  searchParams: new URLSearchParams("view=manager"),
  hash: "",
  getShareableUrl: (path) => `https://app.example${path}`,
};

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-mgr-1",
    workspace_id: "ws-1",
    runtime_id: "rt-1",
    name: "Management AI",
    description: "",
    instructions: "",
    system_key: "relay_manager",
    avatar_url: null,
    runtime_mode: "headless",
    runtime_config: {},
    custom_args: [],
    max_concurrent_tasks: 1,
    visibility: "workspace",
    status: "idle",
    archived_at: null,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    ...overrides,
  } as Agent;
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-1",
    workspace_id: "ws-1",
    title: "AgentRelayDock-SelfDev",
    description: null,
    icon: null,
    status: "in_progress",
    priority: "none",
    lead_type: null,
    lead_id: null,
    archived_at: null,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    ...overrides,
  } as Project;
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    identifier: "AGEN-101",
    title: "Audit relay metrics",
    description: "Check daily pass rate",
    status: "in_progress",
    priority: "none",
    assignee_type: "agent",
    assignee_id: "agent-mgr-1",
    labels: [],
    properties: {},
    created_at: "2026-12-25T08:30:00Z",
    updated_at: "2026-12-25T08:30:00Z",
    ...overrides,
  } as unknown as Issue;
}

function makeRelay(overrides: Partial<WorkspaceRelaySummary> = {}): WorkspaceRelaySummary {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "agent-coder",
    reviewer_agent_id: "agent-reviewer",
    lead_agent_id: "agent-lead",
    stage: "coding",
    round: 2,
    max_context_rounds: 8,
    max_total_rounds: 10,
    focused_test_cmd: null,
    full_test_cmd: null,
    active_task_id: null,
    pending_handoff_note: null,
    last_summary: null,
    blocked_reason: null,
    paused_from_stage: null,
    revision: 1,
    created_by_user_id: "user-1",
    created_at: "2026-12-25T08:30:00Z",
    updated_at: "2026-12-25T08:30:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    issue_identifier: "AGEN-101",
    issue_title: "Audit relay metrics",
    issue_status: "in_progress",
    pending_b2_count: 0,
    pending_b2_decision: null,
    b1_decisions: [],
    ...overrides,
  };
}

let queryClient: QueryClient;

function wrap(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>
      <NavigationProvider value={navigation}>{children}</NavigationProvider>
    </QueryClientProvider>
  );
}

function invokeToastAction(options: Parameters<typeof toast.success>[1]): void {
  const action = options?.action;
  if (
    !action ||
    typeof action !== "object" ||
    !("onClick" in action) ||
    typeof action.onClick !== "function"
  ) {
    throw new Error("Expected toast action with an onClick handler");
  }
  action.onClick({} as ReactMouseEvent<HTMLButtonElement>);
}

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  mockLocale.current = "en";
  mockRelayState.relays = [];
  apiMocks.listAgents.mockReset().mockResolvedValue([makeAgent()]);
  apiMocks.listProjects.mockReset().mockResolvedValue({
    projects: [
      makeProject({ id: "proj-1", title: "Core Platform" }),
      makeProject({
        id: "proj-archived",
        title: "Archived Project",
        archived_at: "2026-12-20T00:00:00Z",
      }),
    ],
  });
  apiMocks.listIssues.mockReset().mockResolvedValue({ issues: [], total: 0 });
  apiMocks.createIssue.mockReset().mockResolvedValue(
    makeIssue({ id: "issue-new", identifier: "AGEN-200", title: "New dispatch" }),
  );
  setApiInstance(apiMocks as unknown as ApiClient);
  vi.mocked(navigation.push).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("parseRelayCommandCenterView", () => {
  it("parses manager view and falls back to list for unknown values", () => {
    expect(parseRelayCommandCenterView("manager")).toBe("manager");
    expect(parseRelayCommandCenterView("unknown")).toBe("list");
    expect(parseRelayCommandCenterView(null)).toBe("list");
  });
});

describe("RelayManagerConsole", () => {
  it("shows guidance and disables submission when no active relay_manager exists", async () => {
    apiMocks.listAgents.mockResolvedValue([
      makeAgent({ id: "archived-mgr", archived_at: "2026-12-20T00:00:00Z" }),
      makeAgent({ id: "coder-1", system_key: "relay_coder", name: "Coder" }),
    ]);

    render(wrap(<RelayManagerConsole wsId="ws-1" />));

    expect(screen.getByTestId("relay-manager-console")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("manager-console-agent-missing")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId("manager-console-title-input"), {
      target: { value: "Plan Q1 work" },
    });
    expect(screen.getByTestId("manager-console-submit")).toBeDisabled();
    expect(apiMocks.listIssues).not.toHaveBeenCalled();
  });

  it("shows an error alert with retry when agents fail to load", async () => {
    apiMocks.listAgents.mockRejectedValueOnce(new Error("network down"));

    render(wrap(<RelayManagerConsole wsId="ws-1" />));

    await waitFor(() => {
      expect(screen.getByTestId("manager-console-agent-error")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("manager-console-agent-missing")).toBeNull();
    expect(screen.getByTestId("manager-console-submit")).toBeDisabled();
  });

  it("dispatches a new issue with project selection, refreshes history, and toasts jump action", async () => {
    const user = userEvent.setup();
    render(wrap(<RelayManagerConsole wsId="ws-1" />));

    await waitFor(() => {
      expect(screen.getByTestId("manager-console-active-agent")).toHaveTextContent(
        "Management AI",
      );
      expect(apiMocks.listIssues).toHaveBeenCalledTimes(1);
      expect(apiMocks.listProjects).toHaveBeenCalledTimes(1);
    });

    // Open project dropdown, verify archived project is hidden, and pick Core Platform.
    await user.click(screen.getByTestId("manager-console-project-select"));
    const coreOption = await screen.findByRole("option", { name: "Core Platform" });
    expect(screen.queryByRole("option", { name: "Archived Project" })).toBeNull();
    await user.click(coreOption);
    await waitFor(() => {
      expect(screen.getByTestId("manager-console-project-select")).toHaveTextContent(
        "Core Platform",
      );
    });

    const titleInput = screen.getByTestId(
      "manager-console-title-input",
    ) as HTMLInputElement;
    const descInput = screen.getByTestId(
      "manager-console-description-input",
    ) as HTMLTextAreaElement;

    fireEvent.change(titleInput, { target: { value: "  Break down wave 9  " } });
    fireEvent.change(descInput, { target: { value: "  Scope 3 parallel tasks  " } });
    fireEvent.click(screen.getByTestId("manager-console-submit"));

    await waitFor(() => {
      expect(apiMocks.createIssue).toHaveBeenCalledWith({
        title: "Break down wave 9",
        description: "Scope 3 parallel tasks",
        assignee_type: "agent",
        assignee_id: "agent-mgr-1",
        project_id: "proj-1",
      });
    });

    await waitFor(() => {
      expect(titleInput.value).toBe("");
      expect(descInput.value).toBe("");
      expect(apiMocks.listIssues).toHaveBeenCalledTimes(2);
    });

    expect(toast.success).toHaveBeenCalledWith(
      "Dispatched to Manager AI: AGEN-200",
      expect.objectContaining({
        action: expect.objectContaining({
          label: "Open issue",
          onClick: expect.any(Function),
        }),
      }),
    );
    invokeToastAction(vi.mocked(toast.success).mock.calls[0]?.[1]);
    expect(navigation.push).toHaveBeenCalledWith("/acme/issues/AGEN-200");
  });

  it("shows error toast and preserves input when dispatch fails", async () => {
    apiMocks.createIssue.mockRejectedValueOnce(new Error("server error"));

    render(wrap(<RelayManagerConsole wsId="ws-1" />));
    await waitFor(() => {
      expect(screen.getByTestId("manager-console-active-agent")).toBeInTheDocument();
    });

    const titleInput = screen.getByTestId(
      "manager-console-title-input",
    ) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Keep this title" } });
    fireEvent.click(screen.getByTestId("manager-console-submit"));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to dispatch issue. Please try again.",
      );
    });
    expect(titleInput.value).toBe("Keep this title");
  });

  it("lists manager issues in descending order, filters non-manager rows, and shows relay badges and detail links", async () => {
    const olderIssue = makeIssue({
      id: "issue-old",
      identifier: "AGEN-10",
      title: "Older manager request",
      status: "done",
      created_at: "2026-12-20T09:00:00Z",
    });
    const newerIssue = makeIssue({
      id: "issue-new",
      identifier: "AGEN-55",
      title: "Newer manager request",
      status: "in_progress",
      created_at: "2026-12-25T10:15:00Z",
    });
    const wrongAgent = makeIssue({
      id: "issue-other-agent",
      identifier: "AGEN-60",
      title: "Coder task",
      assignee_type: "agent",
      assignee_id: "agent-coder-9",
      created_at: "2026-12-25T11:00:00Z",
    });
    const wrongType = makeIssue({
      id: "issue-member",
      identifier: "AGEN-61",
      title: "Member task",
      assignee_type: "member",
      assignee_id: "agent-mgr-1",
      created_at: "2026-12-25T11:30:00Z",
    });

    apiMocks.listIssues.mockResolvedValue({
      issues: [olderIssue, wrongAgent, newerIssue, wrongType],
      total: 4,
    });
    mockRelayState.relays = [
      makeRelay({
        id: "run-55",
        issue_id: "issue-new",
        issue_identifier: "AGEN-55",
        stage: "reviewing",
        round: 3,
        max_total_rounds: 10,
      }),
    ];

    render(wrap(<RelayManagerConsole wsId="ws-1" />));

    await waitFor(() => {
      expect(screen.getByTestId("manager-console-history-list")).toBeInTheDocument();
    });

    expect(apiMocks.listIssues).toHaveBeenCalledWith({
      assignee_id: "agent-mgr-1",
      assignee_types: ["agent"],
      limit: 100,
      sort_by: "created_at",
      sort_direction: "desc",
    });

    const listEl = screen.getByTestId("manager-console-history-list");
    const renderedIds = Array.from(
      listEl.querySelectorAll("[data-testid^='manager-console-issue-']"),
    )
      .filter((el) => !el.getAttribute("data-testid")?.includes("-link-"))
      .map((el) => el.getAttribute("data-testid"));
    expect(renderedIds).toEqual([
      "manager-console-issue-issue-new",
      "manager-console-issue-issue-old",
    ]);

    expect(screen.queryByText("Coder task")).toBeNull();
    expect(screen.queryByText("Member task")).toBeNull();

    const newerLink = screen.getByTestId("manager-console-issue-link-issue-new");
    expect(newerLink).toHaveAttribute("href", "/acme/issues/AGEN-55");
    expect(screen.getByTestId("manager-console-issue-link-issue-old")).toHaveAttribute(
      "href",
      "/acme/issues/AGEN-10",
    );

    expect(screen.getByTestId("manager-console-issue-issue-new")).toHaveTextContent(
      "In Progress",
    );
    expect(screen.getByTestId("manager-console-issue-issue-old")).toHaveTextContent(
      "Done",
    );
    // Linked relay badge appears only on AGEN-55.
    expect(screen.getByTestId("manager-console-issue-issue-new")).toHaveTextContent(
      "3/10",
    );
  });

  it("renders Chinese copy cleanly when locale starts with zh and supports manual refresh", async () => {
    mockLocale.current = "zh-Hans";
    apiMocks.listIssues.mockResolvedValue({ issues: [], total: 0 });

    render(wrap(<RelayManagerConsole wsId="ws-1" />));

    await waitFor(() => {
      expect(screen.getByTestId("manager-console-history-empty")).toHaveTextContent(
        "暂无派单记录",
      );
    });
    expect(screen.getByTestId("relay-manager-console")).toHaveTextContent("管理 AI 控制台");
    expect(screen.getByTestId("manager-console-submit")).toHaveTextContent("派发给管理 AI");

    const refreshBtn = screen.getByTestId("manager-console-refresh");
    await act(async () => {
      fireEvent.click(refreshBtn);
    });
    await waitFor(() => {
      expect(apiMocks.listIssues).toHaveBeenCalledTimes(2);
    });
  });

  it("handles listIssues errors and lets the user retry", async () => {
    apiMocks.listIssues.mockRejectedValueOnce(new Error("boom"));

    render(wrap(<RelayManagerConsole wsId="ws-1" />));

    await waitFor(() => {
      expect(screen.getByTestId("manager-console-history-error")).toBeInTheDocument();
    });

    apiMocks.listIssues.mockResolvedValueOnce({ issues: [makeIssue()], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(screen.getByTestId("manager-console-history-list")).toBeInTheDocument();
    });
  });

  it("opens the upstream audit dialog from the console header button", async () => {
    render(wrap(<RelayManagerConsole wsId="ws-1" />));

    await waitFor(() => {
      expect(screen.getByTestId("manager-open-upstream-audit")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("manager-open-upstream-audit"));

    await waitFor(() => {
      expect(screen.getByTestId("relay-upstream-audit-dialog")).toBeInTheDocument();
    });
  });
});
