import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import { inboxKeys } from "@multica/core/inbox/queries";
import { issueKeys } from "@multica/core/issues/queries";
import type { RelayDelivery, WorkspaceRelaySummary } from "@multica/core/types";
import {
  getDeliveredOpenRelays,
  getStalledOpenRelays,
  RelayBoardCleanupBar,
} from "./relay-board-cleanup-bar";

const localeState = vi.hoisted(() => ({ locale: "en" }));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/api", () => ({
  api: {
    batchUpdateIssues: vi.fn(),
    archiveCompletedInbox: vi.fn(),
  },
}));

vi.mock("../../i18n", () => ({
  useLocale: () => localeState.locale,
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

function makeDelivery(overrides: Partial<RelayDelivery> = {}): RelayDelivery {
  return {
    status: "delivered",
    branch: "selfdev/w8-board-cleanup-actions",
    commit_sha: "c11467f000000000000000000000000000000000",
    diff_stat: "2 files changed",
    dirty_files: [],
    test_summary: "PASS",
    note: null,
    delivered_by_user_id: "user-1",
    delivered_at: "2026-12-25T00:00:00Z",
    ...overrides,
  };
}

function makeRelay(
  overrides: Partial<WorkspaceRelaySummary> = {},
): WorkspaceRelaySummary {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "agent-1",
    reviewer_agent_id: "agent-2",
    lead_agent_id: "agent-3",
    stage: "approved",
    round: 1,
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
    created_at: "2026-12-24T00:00:00Z",
    updated_at: "2026-12-24T20:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: makeDelivery(),
    issue_identifier: "AGEN-101",
    issue_title: "Delivered open issue",
    issue_status: "in_review",
    pending_b2_count: 0,
    pending_b2_decision: null,
    b1_decisions: [],
    ...overrides,
  };
}

function renderWithQuery(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
  const utils = render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
  return { ...utils, queryClient, invalidateSpy };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("getDeliveredOpenRelays", () => {
  it("filters delivered non-done relays and deduplicates by issue_id", () => {
    const relays = [
      makeRelay({
        id: "r-1",
        issue_id: "i-1",
        issue_identifier: "AGEN-1",
        issue_status: "in_review",
        delivery: makeDelivery({ status: "delivered" }),
      }),
      makeRelay({
        id: "r-1-dup",
        issue_id: "i-1",
        issue_identifier: "AGEN-1",
        issue_status: "in_review",
        delivery: makeDelivery({ status: "delivered" }),
      }),
      makeRelay({
        id: "r-done",
        issue_id: "i-2",
        issue_identifier: "AGEN-2",
        issue_status: "done",
        delivery: makeDelivery({ status: "delivered" }),
      }),
      makeRelay({
        id: "r-pending",
        issue_id: "i-3",
        issue_identifier: "AGEN-3",
        issue_status: "in_review",
        delivery: makeDelivery({ status: "pending_review" }),
      }),
      makeRelay({
        id: "r-dismissed",
        issue_id: "i-4",
        issue_identifier: "AGEN-4",
        issue_status: "in_progress",
        delivery: makeDelivery({ status: "dismissed" }),
      }),
      makeRelay({
        id: "r-null-delivery",
        issue_id: "i-5",
        issue_identifier: "AGEN-5",
        issue_status: "in_progress",
        delivery: null,
      }),
      makeRelay({
        id: "r-2",
        issue_id: "i-6",
        issue_identifier: "AGEN-6",
        issue_status: "in_progress",
        delivery: makeDelivery({ status: "delivered" }),
      }),
    ];

    expect(getDeliveredOpenRelays(relays).map((r) => r.issue_id)).toEqual([
      "i-1",
      "i-6",
    ]);
  });
});

describe("getStalledOpenRelays", () => {
  it("filters failed/paused non-done/non-cancelled relays, deduplicates, and respects exclusions", () => {
    const relays = [
      makeRelay({ id: "r-f1", issue_id: "i-f1", stage: "failed", issue_status: "in_progress" }),
      makeRelay({ id: "r-f1-dup", issue_id: "i-f1", stage: "failed", issue_status: "in_progress" }),
      makeRelay({ id: "r-p1", issue_id: "i-p1", stage: "paused", issue_status: "todo" }),
      makeRelay({ id: "r-p-done", issue_id: "i-p-done", stage: "paused", issue_status: "done" }),
      makeRelay({ id: "r-f-cancel", issue_id: "i-f-cancel", stage: "failed", issue_status: "cancelled" }),
      makeRelay({ id: "r-coding", issue_id: "i-coding", stage: "coding", issue_status: "in_progress" }),
      makeRelay({ id: "r-excl", issue_id: "i-excl", stage: "failed", issue_status: "in_progress" }),
    ];

    expect(
      getStalledOpenRelays(relays, new Set(["i-excl"])).map((r) => r.issue_id),
    ).toEqual(["i-f1", "i-p1"]);
  });
});

describe("RelayBoardCleanupBar", () => {
  const batchUpdateIssuesMock = vi.mocked(api.batchUpdateIssues);
  const archiveCompletedInboxMock = vi.mocked(api.archiveCompletedInbox);

  beforeEach(() => {
    localeState.locale = "en";
    batchUpdateIssuesMock.mockReset();
    archiveCompletedInboxMock.mockReset();
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
    vi.mocked(toast.error).mockClear();
  });

  it("shows clean state when no delivered open relays exist and allows inbox archival", async () => {
    archiveCompletedInboxMock.mockResolvedValueOnce({ count: 3 });

    const { invalidateSpy } = renderWithQuery(
      <RelayBoardCleanupBar
        relays={[
          makeRelay({
            issue_id: "i-done",
            issue_status: "done",
            delivery: makeDelivery({ status: "delivered" }),
          }),
        ]}
      />,
    );

    expect(screen.getByTestId("relay-board-cleanup-bar")).toBeInTheDocument();
    expect(screen.getByTestId("relay-board-cleanup-status")).toHaveTextContent(
      "Board is clean",
    );

    fireEvent.click(screen.getByTestId("relay-board-cleanup-trigger"));
    expect(screen.getByTestId("relay-board-cleanup-dialog")).toBeInTheDocument();
    expect(
      screen.queryByTestId("relay-board-cleanup-preview-list"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("relay-board-cleanup-dialog")).toHaveTextContent(
      "only archive completed inbox notifications",
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-board-cleanup-confirm"));
    });

    await waitFor(() => {
      expect(archiveCompletedInboxMock).toHaveBeenCalledTimes(1);
    });
    expect(batchUpdateIssuesMock).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(
      "Marked 0 done, archived 3 completed inbox item(s)",
    );
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelays("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelayMetrics("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelayHealth("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelayAnalytics("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelayQueue("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.all("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: inboxKeys.all("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: inboxKeys.unreadSummary(),
    });
  });

  it("opens preview dialog and makes no API calls when cancelled", () => {
    const relays = [
      makeRelay({
        id: "r-1",
        issue_id: "i-1",
        issue_identifier: "AGEN-111",
        issue_title: "First delivered task",
      }),
      makeRelay({
        id: "r-2",
        issue_id: "i-2",
        issue_identifier: "AGEN-112",
        issue_title: "Second delivered task",
      }),
    ];

    renderWithQuery(<RelayBoardCleanupBar relays={relays} />);

    expect(screen.getByTestId("relay-board-cleanup-status")).toHaveTextContent(
      "2 delivered open",
    );

    fireEvent.click(screen.getByTestId("relay-board-cleanup-trigger"));

    const previewList = screen.getByTestId("relay-board-cleanup-preview-list");
    expect(previewList).toHaveTextContent("AGEN-111");
    expect(previewList).toHaveTextContent("First delivered task");
    expect(previewList).toHaveTextContent("AGEN-112");
    expect(previewList).toHaveTextContent("Second delivered task");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(
      screen.queryByTestId("relay-board-cleanup-dialog"),
    ).not.toBeInTheDocument();
    expect(batchUpdateIssuesMock).not.toHaveBeenCalled();
    expect(archiveCompletedInboxMock).not.toHaveBeenCalled();
  });

  it("batches delivered issue updates via batchUpdateIssues, disables trigger while running, archives inbox, and invalidates caches", async () => {
    const callOrder: string[] = [];
    const batch = createDeferred<{ updated: number; results: { issue_id: string; outcome: "updated" }[] }>();
    const archive = createDeferred<{ count: number }>();

    batchUpdateIssuesMock.mockImplementation((ids, updates) => {
      callOrder.push(`batch:${updates.status}:${ids.join(",")}`);
      return batch.promise as never;
    });
    archiveCompletedInboxMock.mockImplementation(() => {
      callOrder.push("archiveCompletedInbox");
      return archive.promise;
    });

    const relays = [
      makeRelay({
        id: "r-1",
        issue_id: "i-1",
        issue_identifier: "AGEN-111",
        issue_title: "First",
      }),
      makeRelay({
        id: "r-1-dup",
        issue_id: "i-1",
        issue_identifier: "AGEN-111",
        issue_title: "First duplicate",
      }),
      makeRelay({
        id: "r-2",
        issue_id: "i-2",
        issue_identifier: "AGEN-112",
        issue_title: "Second",
      }),
    ];

    const { invalidateSpy } = renderWithQuery(
      <RelayBoardCleanupBar relays={relays} />,
    );

    fireEvent.click(screen.getByTestId("relay-board-cleanup-trigger"));
    fireEvent.click(screen.getByTestId("relay-board-cleanup-confirm"));

    await waitFor(() => {
      expect(callOrder).toEqual(["batch:done:i-1,i-2"]);
    });
    expect(screen.getByTestId("relay-board-cleanup-trigger")).toBeDisabled();
    expect(screen.getByTestId("relay-board-cleanup-trigger")).toHaveTextContent(
      "Cleaning...",
    );
    expect(archiveCompletedInboxMock).not.toHaveBeenCalled();

    await act(async () => {
      batch.resolve({
        updated: 2,
        results: [
          { issue_id: "i-1", outcome: "updated" },
          { issue_id: "i-2", outcome: "updated" },
        ],
      });
    });

    await waitFor(() => {
      expect(callOrder).toEqual(["batch:done:i-1,i-2", "archiveCompletedInbox"]);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      archive.resolve({ count: 4 });
    });

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(
        "Marked 2 done, archived 4 completed inbox item(s)",
      );
    });
    expect(screen.getByTestId("relay-board-cleanup-trigger")).not.toBeDisabled();
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelays("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelayMetrics("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.all("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: inboxKeys.all("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: inboxKeys.unreadSummary(),
    });
  });

  it("keeps stalled relays unchecked by default and cancels them only when explicitly checked", async () => {
    batchUpdateIssuesMock
      .mockResolvedValueOnce({
        updated: 1,
        results: [{ issue_id: "i-done", outcome: "updated" }],
      } as never)
      .mockResolvedValueOnce({
        updated: 2,
        results: [
          { issue_id: "i-fail", outcome: "updated" },
          { issue_id: "i-pause", outcome: "updated" },
        ],
      } as never);
    archiveCompletedInboxMock.mockResolvedValueOnce({ count: 1 });

    const relays = [
      makeRelay({
        id: "r-done",
        issue_id: "i-done",
        issue_identifier: "AGEN-201",
        issue_title: "Delivered task",
      }),
      makeRelay({
        id: "r-fail",
        issue_id: "i-fail",
        issue_identifier: "AGEN-202",
        issue_title: "Old failed task",
        stage: "failed",
        delivery: null,
        issue_status: "in_progress",
      }),
      makeRelay({
        id: "r-pause",
        issue_id: "i-pause",
        issue_identifier: "AGEN-203",
        issue_title: "Old paused task",
        stage: "paused",
        delivery: null,
        issue_status: "todo",
      }),
    ];

    renderWithQuery(<RelayBoardCleanupBar relays={relays} />);

    fireEvent.click(screen.getByTestId("relay-board-cleanup-trigger"));

    const deliveredCheckbox = screen.getByTestId("relay-board-cleanup-delivered-checkbox");
    const stalledCheckbox = screen.getByTestId("relay-board-cleanup-stalled-checkbox");
    expect(deliveredCheckbox).toHaveAttribute("aria-checked", "true");
    expect(stalledCheckbox).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByTestId("relay-board-cleanup-stalled-preview-list"),
    ).toHaveTextContent("AGEN-202");

    fireEvent.click(stalledCheckbox);
    expect(stalledCheckbox).toHaveAttribute("aria-checked", "true");

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-board-cleanup-confirm"));
    });

    await waitFor(() => {
      expect(batchUpdateIssuesMock).toHaveBeenCalledTimes(2);
    });
    expect(batchUpdateIssuesMock).toHaveBeenNthCalledWith(1, ["i-done"], {
      status: "done",
    });
    expect(batchUpdateIssuesMock).toHaveBeenNthCalledWith(2, ["i-fail", "i-pause"], {
      status: "cancelled",
    });
    expect(toast.success).toHaveBeenCalledWith(
      "Marked 1 done, cancelled 2 stalled issue(s), archived 1 completed inbox item(s)",
    );
  });

  it("skips delivered update when unchecked", async () => {
    archiveCompletedInboxMock.mockResolvedValueOnce({ count: 1 });

    renderWithQuery(
      <RelayBoardCleanupBar
        relays={[makeRelay({ id: "r-1", issue_id: "i-1", issue_identifier: "AGEN-111" })]}
      />,
    );

    fireEvent.click(screen.getByTestId("relay-board-cleanup-trigger"));
    const deliveredCheckbox = screen.getByTestId("relay-board-cleanup-delivered-checkbox");
    fireEvent.click(deliveredCheckbox);
    expect(deliveredCheckbox).toHaveAttribute("aria-checked", "false");

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-board-cleanup-confirm"));
    });

    await waitFor(() => {
      expect(archiveCompletedInboxMock).toHaveBeenCalledTimes(1);
    });
    expect(batchUpdateIssuesMock).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(
      "Marked 0 done, archived 1 completed inbox item(s)",
    );
  });

  it("reports partial batch results with warning toast", async () => {
    batchUpdateIssuesMock.mockResolvedValueOnce({
      updated: 1,
      results: [
        { issue_id: "i-1", outcome: "skipped", code: "forbidden" },
        { issue_id: "i-2", outcome: "updated" },
      ],
    } as never);
    archiveCompletedInboxMock.mockResolvedValueOnce({ count: 2 });

    const relays = [
      makeRelay({ id: "r-1", issue_id: "i-1", issue_identifier: "AGEN-111" }),
      makeRelay({ id: "r-2", issue_id: "i-2", issue_identifier: "AGEN-112" }),
    ];

    const { invalidateSpy } = renderWithQuery(
      <RelayBoardCleanupBar relays={relays} />,
    );

    fireEvent.click(screen.getByTestId("relay-board-cleanup-trigger"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-board-cleanup-confirm"));
    });

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith(
        "Cleanup partially completed: 1 marked done, 1 failed, archived 2 completed inbox item(s)",
      );
    });
    expect(batchUpdateIssuesMock).toHaveBeenCalledTimes(1);
    expect(archiveCompletedInboxMock).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelays("ws-1"),
    });
  });

  it("shows error toast when all operations fail", async () => {
    batchUpdateIssuesMock.mockRejectedValueOnce(new Error("boom"));
    archiveCompletedInboxMock.mockRejectedValueOnce(new Error("inbox boom"));

    renderWithQuery(
      <RelayBoardCleanupBar
        relays={[
          makeRelay({ id: "r-1", issue_id: "i-1", issue_identifier: "AGEN-111" }),
        ]}
      />,
    );

    fireEvent.click(screen.getByTestId("relay-board-cleanup-trigger"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-board-cleanup-confirm"));
    });

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Cleanup failed: 0 marked done, 1 failed, inbox archive failed",
      );
    });
  });

  it("renders Chinese copy when locale starts with zh", async () => {
    localeState.locale = "zh-Hans";
    batchUpdateIssuesMock.mockResolvedValueOnce({
      updated: 1,
      results: [{ issue_id: "i-1", outcome: "updated" }],
    } as never);
    archiveCompletedInboxMock.mockResolvedValueOnce({ count: 5 });

    renderWithQuery(
      <RelayBoardCleanupBar
        relays={[
          makeRelay({
            id: "r-1",
            issue_id: "i-1",
            issue_identifier: "AGEN-119",
            issue_title: "看板一键大扫除",
          }),
        ]}
      />,
    );

    expect(screen.getByTestId("relay-board-cleanup-status")).toHaveTextContent(
      "1 项已交付待关单",
    );
    expect(screen.getByTestId("relay-board-cleanup-trigger")).toHaveTextContent(
      "一键大扫除",
    );

    fireEvent.click(screen.getByTestId("relay-board-cleanup-trigger"));
    expect(screen.getByTestId("relay-board-cleanup-dialog")).toHaveTextContent(
      "确认执行看板大扫除",
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-board-cleanup-confirm"));
    });

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(
        "已标记 1 项为完成，归档 5 条已完成收件箱通知",
      );
    });
  });
});
