import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import type { Agent, Issue, Project, RelayQueueItem } from "@multica/core/types";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import {
  buildEpicDecomposePrompt,
  clampEpicSubIssueLimit,
  RelayEpicDecomposeDialog,
} from "./relay-epic-decompose-dialog";
import { RelayQueuePanel } from "./relay-queue-panel";

const mockLocale = vi.hoisted(() => ({ current: "en" }));
const mockQueueState = vi.hoisted(() => ({
  items: [] as RelayQueueItem[],
  isLoading: false,
  isError: false,
}));

const apiMocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listProjects: vi.fn(),
  createIssue: vi.fn(),
  reorderWorkspaceRelayQueue: vi.fn(),
  skipWorkspaceRelayQueueItem: vi.fn(),
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({ issueDetail: (ref: string) => `/acme/issues/${ref}` }),
}));

vi.mock("../hooks/use-workspace-relays", () => ({
  useWorkspaceRelayQueue: () => ({
    items: mockQueueState.items,
    data: { items: mockQueueState.items },
    isLoading: mockQueueState.isLoading,
    isPending: mockQueueState.isLoading,
    isError: mockQueueState.isError,
    refetch: vi.fn(),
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
  AppLink: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const navigation: NavigationAdapter = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  pathname: "/acme/issues",
  searchParams: new URLSearchParams(),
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
    id: "issue-epic-1",
    identifier: "AGEN-99",
    title: "Unified observability",
    status: "todo",
    priority: "none",
    labels: [],
    properties: {},
    ...overrides,
  } as unknown as Issue;
}

let queryClient: QueryClient;

function wrap(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>
      <NavigationProvider value={navigation}>{children}</NavigationProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  mockLocale.current = "en";
  mockQueueState.items = [];
  mockQueueState.isLoading = false;
  mockQueueState.isError = false;
  apiMocks.listAgents.mockReset().mockResolvedValue([makeAgent()]);
  apiMocks.listProjects.mockReset().mockResolvedValue({ projects: [makeProject()] });
  apiMocks.createIssue.mockReset().mockResolvedValue(makeIssue());
  apiMocks.reorderWorkspaceRelayQueue.mockReset();
  apiMocks.skipWorkspaceRelayQueueItem.mockReset();
  setApiInstance(apiMocks as unknown as ApiClient);
  vi.mocked(navigation.push).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("buildEpicDecomposePrompt", () => {
  it("clamps sub-issue limits to 2..8 and defaults invalid numbers to 4", () => {
    expect(clampEpicSubIssueLimit(1)).toBe(2);
    expect(clampEpicSubIssueLimit(0)).toBe(2);
    expect(clampEpicSubIssueLimit(6)).toBe(6);
    expect(clampEpicSubIssueLimit(20)).toBe(8);
    expect(clampEpicSubIssueLimit(Number.NaN)).toBe(4);
  });

  it("generates a 6-section English brief without an H1 heading", () => {
    const prompt = buildEpicDecomposePrompt({
      title: "Observability workbench",
      goal: "Add queue metrics and filters",
      projectName: "Core Platform",
      maxSubIssues: 12,
      executionMode: "serial",
      locale: "en",
    });

    expect(prompt.startsWith("# ")).toBe(false);
    expect(prompt).toContain("## 1. Workspace and Redlines");
    expect(prompt).toContain("## 2. Verified File Map (Read-Only Research First)");
    expect(prompt).toContain("## 3. Decomposition Plan and Requirements");
    expect(prompt).toContain("## 4. Non-Goals");
    expect(prompt).toContain("## 5. Environment and Execution Constraints");
    expect(prompt).toContain("## 6. Testing and Acceptance Contract");
    expect(prompt).toContain("**8**");
    expect(prompt).toContain("Core Platform");
    expect(prompt).toContain("Observability workbench");
    expect(prompt).toContain("Add queue metrics and filters");
    expect(prompt).toContain("blocked_by");
    expect(prompt).toContain("wait_for_blockers: true");
    expect(prompt).toContain("git push");
  });

  it("generates a 6-section Chinese brief for parallel mode", () => {
    const prompt = buildEpicDecomposePrompt({
      title: "统一日志工作台",
      goal: "支持筛选与脱敏导出",
      projectName: "AgentRelayDock-SelfDev",
      maxSubIssues: 3,
      executionMode: "parallel",
      locale: "zh-Hans",
    });

    expect(prompt.startsWith("# ")).toBe(false);
    expect(prompt).toContain("## 1. 工作区与红线");
    expect(prompt).toContain("## 2. 已核实的 File Map（请先只读调研）");
    expect(prompt).toContain("## 3. 拆解计划与改动需求");
    expect(prompt).toContain("## 4. 明确不做（Non-Goals）");
    expect(prompt).toContain("## 5. 环境与执行约束");
    expect(prompt).toContain("## 6. 测试与验收契约");
    expect(prompt).toContain("按模块并行");
    expect(prompt).toContain("blocked_by");
    expect(prompt).toContain("wait_for_blockers: true");
    expect(prompt).toContain("严禁 `管理 AI` 直接修改任何业务源码");
    expect(prompt).toContain("git push");
  });
});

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

describe("RelayEpicDecomposeDialog", () => {
  it("shows a load error instead of manager_missing and disables submission when agents query fails", async () => {
    apiMocks.listAgents.mockRejectedValue(new Error("network failure"));

    render(
      wrap(<RelayEpicDecomposeDialog open onOpenChange={() => {}} wsId="ws-1" />),
    );

    await waitFor(() => {
      expect(screen.getByTestId("relay-epic-manager-error")).toHaveTextContent(
        "Could not load workspace Management AI. Please try again.",
      );
    });
    expect(screen.queryByTestId("relay-epic-manager-missing")).toBeNull();

    fireEvent.change(screen.getByTestId("relay-epic-title-input"), {
      target: { value: "Epic when agents fail to load" },
    });
    expect(screen.getByTestId("relay-epic-submit")).toBeDisabled();
  });

  it("warns and disables submission when no active relay_manager exists", async () => {
    apiMocks.listAgents.mockResolvedValue([
      makeAgent({ id: "archived-mgr", archived_at: "2026-12-20T00:00:00Z" }),
      makeAgent({ id: "coder-1", system_key: "relay_coder", name: "Coder" }),
    ]);

    render(
      wrap(<RelayEpicDecomposeDialog open onOpenChange={() => {}} wsId="ws-1" />),
    );

    await waitFor(() => {
      expect(screen.getByTestId("relay-epic-manager-missing")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId("relay-epic-title-input"), {
      target: { value: "Epic without manager" },
    });
    expect(screen.getByTestId("relay-epic-submit")).toBeDisabled();
  });

  it("updates the 6-section prompt live and supports manual edits with reset", async () => {
    render(
      wrap(<RelayEpicDecomposeDialog open onOpenChange={() => {}} wsId="ws-1" />),
    );

    await waitFor(() => {
      expect(screen.getByTestId("relay-epic-manager-badge")).toHaveTextContent(
        "Management AI",
      );
    });

    fireEvent.change(screen.getByTestId("relay-epic-title-input"), {
      target: { value: "Queue wizard" },
    });
    fireEvent.change(screen.getByTestId("relay-epic-goal-input"), {
      target: { value: "Decompose epics into ordered relays" },
    });
    fireEvent.change(screen.getByTestId("relay-epic-max-sub-issues-input"), {
      target: { value: "6" },
    });
    fireEvent.click(screen.getByTestId("relay-epic-mode-parallel"));

    const promptArea = screen.getByTestId(
      "relay-epic-prompt-textarea",
    ) as HTMLTextAreaElement;
    expect(promptArea.value).toContain("Queue wizard");
    expect(promptArea.value).toContain("Decompose epics into ordered relays");
    expect(promptArea.value).toContain("**6**");
    expect(promptArea.value).toContain("Parallel by module");
    expect(screen.queryByTestId("relay-epic-prompt-reset")).toBeNull();

    // Manual edit locks the preview until reset.
    fireEvent.change(promptArea, { target: { value: "Custom brief text" } });
    expect(promptArea.value).toBe("Custom brief text");
    expect(screen.getByTestId("relay-epic-prompt-reset")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("relay-epic-title-input"), {
      target: { value: "Renamed epic" },
    });
    expect(promptArea.value).toBe("Custom brief text");

    fireEvent.click(screen.getByTestId("relay-epic-prompt-reset"));
    expect(promptArea.value).toContain("Renamed epic");
    expect(screen.queryByTestId("relay-epic-prompt-reset")).toBeNull();
  });

  it("submits through useCreateIssue, awaits server response, toasts with jump action, and closes", async () => {
    let resolveCreate!: (value: Issue) => void;
    apiMocks.createIssue.mockImplementation(
      () =>
        new Promise<Issue>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const onOpenChange = vi.fn();

    render(
      wrap(
        <RelayEpicDecomposeDialog
          open
          onOpenChange={onOpenChange}
          wsId="ws-1"
          defaultProjectId="proj-1"
        />,
      ),
    );

    await waitFor(() => {
      expect(screen.getByTestId("relay-epic-manager-badge")).toBeInTheDocument();
      expect(screen.getByTestId("relay-epic-project-select")).toHaveTextContent(
        "AgentRelayDock-SelfDev",
      );
    });

    fireEvent.change(screen.getByTestId("relay-epic-title-input"), {
      target: { value: "  Launch Wave 7  " },
    });
    fireEvent.change(screen.getByTestId("relay-epic-goal-input"), {
      target: { value: "Deliver queue wizard" },
    });

    const submitBtn = screen.getByTestId("relay-epic-submit");
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(apiMocks.createIssue).toHaveBeenCalledTimes(1);
    });
    // Must not optimistically close before the server resolves.
    expect(onOpenChange).not.toHaveBeenCalled();

    const payload = apiMocks.createIssue.mock.calls[0]![0];
    expect(payload.title).toBe("Launch Wave 7");
    expect(payload.assignee_type).toBe("agent");
    expect(payload.assignee_id).toBe("agent-mgr-1");
    expect(payload.project_id).toBe("proj-1");
    expect(payload.description).toContain("## 1. Workspace and Redlines");
    expect(payload.description).toContain("## 6. Testing and Acceptance Contract");

    await act(async () => {
      resolveCreate(makeIssue({ id: "epic-42", identifier: "AGEN-42" }));
    });

    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    expect(toast.success).toHaveBeenCalledWith(
      "Created decomposition issue AGEN-42.",
      expect.objectContaining({
        action: expect.objectContaining({
          label: "Open",
          onClick: expect.any(Function),
        }),
      }),
    );
    invokeToastAction(vi.mocked(toast.success).mock.calls[0]?.[1]);
    expect(navigation.push).toHaveBeenCalledWith("/acme/issues/AGEN-42");
  });

  it("preserves input and stays open when createIssue fails", async () => {
    apiMocks.createIssue.mockRejectedValue(new Error("server down"));
    const onOpenChange = vi.fn();

    render(
      wrap(<RelayEpicDecomposeDialog open onOpenChange={onOpenChange} wsId="ws-1" />),
    );

    await waitFor(() => {
      expect(screen.getByTestId("relay-epic-manager-badge")).toBeInTheDocument();
      expect(apiMocks.listProjects).toHaveBeenCalledTimes(1);
    });

    const titleInput = screen.getByTestId("relay-epic-title-input") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Keep this input" } });
    fireEvent.click(screen.getByTestId("relay-epic-submit"));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Could not create decomposition issue.");
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(titleInput.value).toBe("Keep this input");
  });

  it("still shows toast and working jump action if unmounted mid-flight", async () => {
    let resolveCreate!: (value: Issue) => void;
    apiMocks.createIssue.mockImplementation(
      () =>
        new Promise<Issue>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const onOpenChange = vi.fn();

    const { unmount } = render(
      wrap(<RelayEpicDecomposeDialog open onOpenChange={onOpenChange} wsId="ws-1" />),
    );

    await waitFor(() => {
      expect(screen.getByTestId("relay-epic-manager-badge")).toBeInTheDocument();
      expect(apiMocks.listProjects).toHaveBeenCalledTimes(1);
    });

    fireEvent.change(screen.getByTestId("relay-epic-title-input"), {
      target: { value: "Unmount test epic" },
    });
    fireEvent.click(screen.getByTestId("relay-epic-submit"));

    await waitFor(() => {
      expect(apiMocks.createIssue).toHaveBeenCalledTimes(1);
    });
    unmount();

    await act(async () => {
      resolveCreate(makeIssue({ id: "epic-77", identifier: "AGEN-77" }));
    });

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(
        "Created decomposition issue AGEN-77.",
        expect.objectContaining({
          action: expect.objectContaining({
            label: "Open",
            onClick: expect.any(Function),
          }),
        }),
      );
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    invokeToastAction(vi.mocked(toast.success).mock.calls[0]?.[1]);
    expect(navigation.push).toHaveBeenCalledWith("/acme/issues/AGEN-77");
  });

  it("overrides DialogFooter negative margins and constrains horizontal overflow", async () => {
    render(
      wrap(<RelayEpicDecomposeDialog open onOpenChange={() => {}} wsId="ws-1" />),
    );

    const dialog = await screen.findByTestId("relay-epic-decompose-dialog");
    expect(dialog).toHaveClass("min-w-0", "overflow-hidden");

    const form = dialog.querySelector("form");
    expect(form).not.toBeNull();
    expect(form).toHaveClass("min-w-0");

    const scrollArea = form?.querySelector(".overflow-y-auto");
    expect(scrollArea).not.toBeNull();
    expect(scrollArea).toHaveClass("min-w-0", "overflow-x-hidden");

    const projectSelect = screen.getByTestId("relay-epic-project-select");
    expect(projectSelect).toHaveClass("min-w-0");

    const footer = dialog.querySelector('[data-slot="dialog-footer"]');
    expect(footer).not.toBeNull();
    expect(footer).toHaveClass("mx-0", "mb-0");
    expect(footer).not.toHaveClass("-mx-4");
    expect(footer).not.toHaveClass("-mb-4");
  });
});

describe("RelayQueuePanel Epic decompose trigger", () => {
  it("shows the trigger even when the queue is empty and opens the dialog", async () => {
    mockQueueState.items = [];
    render(wrap(<RelayQueuePanel wsId="ws-1" />));

    expect(screen.getByTestId("relay-queue-empty")).toBeInTheDocument();
    const trigger = screen.getByTestId("relay-epic-decompose-trigger");
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(screen.getByTestId("relay-epic-decompose-dialog")).toBeInTheDocument();
    });
  });
});
