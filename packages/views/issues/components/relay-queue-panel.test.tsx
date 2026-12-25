import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import type {
  RelayQueueItem,
  WorkspaceRelayQueueResponse,
} from "@multica/core/types";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { RelayQueuePanel } from "./relay-queue-panel";

const i18nState = vi.hoisted(() => ({
  language: "en",
}));

const queueState = vi.hoisted(() => ({
  items: [] as RelayQueueItem[],
}));

const apiMocks = vi.hoisted(() => ({
  reorderWorkspaceRelayQueue: vi.fn(),
  skipWorkspaceRelayQueueItem: vi.fn(),
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({ issueDetail: (id: string) => `/acme/issues/${id}` }),
}));

vi.mock("../hooks/use-workspace-relays", () => ({
  useWorkspaceRelayQueue: () => ({
    items: queueState.items,
    data: { items: queueState.items },
    isLoading: false,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("./relay-epic-decompose-dialog", () => ({
  RelayEpicDecomposeDialog: ({ trigger }: { trigger: ReactNode }) => trigger,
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
    useLocale: () => i18nState.language,
    useT: () => ({
      t: (selector: (r: unknown) => string, params?: Record<string, string | number>) => {
        const root = i18nState.language.startsWith("zh") ? zhRoot : enRoot;
        const template = selector(root);
        if (typeof template !== "string") return "Translated";
        if (!params) return template;
        return template.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params[key] ?? ""));
      },
      i18n: { language: i18nState.language },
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

function makeItem(overrides: Partial<RelayQueueItem>): RelayQueueItem {
  return {
    issue_id: "q-1",
    issue_identifier: "AGEN-1",
    issue_title: "Queue item",
    issue_status: "todo",
    relay_run_id: "run-q1",
    stage: "queued_dependency",
    paused_from_stage: null,
    round: 1,
    max_total_rounds: 10,
    position: 1,
    blocked_by_issue_ids: [],
    can_reorder: true,
    can_skip: true,
    pending_b2_count: 0,
    blocked_reason: null,
    ...overrides,
  };
}

function makeQueueFixture(): RelayQueueItem[] {
  return [
    makeItem({
      issue_id: "head",
      issue_identifier: "AGEN-10",
      issue_title: "Active coding head",
      stage: "coding",
      position: 1,
      can_reorder: false,
      can_skip: false,
    }),
    makeItem({
      issue_id: "b2",
      issue_identifier: "AGEN-11",
      issue_title: "Blocked on B2 redline",
      stage: "b2_blocked",
      position: 2,
      can_reorder: false,
      can_skip: true,
      pending_b2_count: 1,
    }),
    makeItem({
      issue_id: "q1",
      issue_identifier: "AGEN-12",
      issue_title: "First reorderable",
      position: 3,
      blocked_by_issue_ids: ["head"],
    }),
    makeItem({
      issue_id: "q2",
      issue_identifier: "AGEN-13",
      issue_title: "Second reorderable",
      position: 4,
      blocked_by_issue_ids: ["q1"],
    }),
    makeItem({
      issue_id: "q3",
      issue_identifier: "AGEN-14",
      issue_title: "Third reorderable",
      position: 5,
      blocked_by_issue_ids: ["q2"],
    }),
  ];
}

let queryClient: QueryClient;

function wrap(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>
      <NavigationProvider value={navigation}>{children}</NavigationProvider>
    </QueryClientProvider>
  );
}

describe("RelayQueuePanel", () => {
  beforeEach(() => {
    i18nState.language = "en";
    vi.clearAllMocks();
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    queueState.items = makeQueueFixture();
    apiMocks.reorderWorkspaceRelayQueue.mockResolvedValue({
      items: queueState.items,
    } satisfies WorkspaceRelayQueueResponse);
    setApiInstance(apiMocks as unknown as ApiClient);
  });

  it("hides move-to-top on active head, non-reorderable b2_blocked, and first reorderable item", () => {
    render(wrap(<RelayQueuePanel wsId="ws-1" />));

    expect(screen.queryByTestId("relay-queue-move-top-head")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-queue-move-top-b2")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-queue-move-top-q1")).not.toBeInTheDocument();

    expect(screen.getByTestId("relay-queue-move-top-q2")).toHaveTextContent(
      "Move to top",
    );
    expect(screen.getByTestId("relay-queue-move-top-q3")).toHaveTextContent(
      "Move to top",
    );
    // Keep existing up/down buttons intact and ensure no duplicate legacy top button exists.
    expect(screen.getByTestId("relay-queue-up-q1")).toBeDisabled();
    expect(screen.queryByTestId("relay-queue-top-q3")).not.toBeInTheDocument();
  });

  it("reorders only the reorderable zone when clicking move-to-top", async () => {
    render(wrap(<RelayQueuePanel wsId="ws-1" />));

    fireEvent.click(screen.getByTestId("relay-queue-move-top-q3"));

    await waitFor(() => {
      expect(apiMocks.reorderWorkspaceRelayQueue).toHaveBeenCalledWith("ws-1", [
        "q3",
        "q1",
        "q2",
      ]);
    });
    expect(toast.success).toHaveBeenCalledWith("Queue order updated.");
  });

  it("renders Chinese label when language starts with zh", () => {
    i18nState.language = "zh-Hans";
    render(wrap(<RelayQueuePanel wsId="ws-1" />));

    expect(screen.getByTestId("relay-queue-move-top-q2")).toHaveTextContent("置顶");
    expect(screen.getByTestId("relay-queue-move-top-q3")).toHaveTextContent("置顶");
  });
});
