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
  RelayBoardCleanupBar,
} from "./relay-board-cleanup-bar";

const localeState = vi.hoisted(() => ({ locale: "en" }));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/api", () => ({
  api: {
    updateIssue: vi.fn(),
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

describe("RelayBoardCleanupBar", () => {
  const updateIssueMock = vi.mocked(api.updateIssue);
  const archiveCompletedInboxMock = vi.mocked(api.archiveCompletedInbox);

  beforeEach(() => {
    localeState.locale = "en";
    updateIssueMock.mockReset();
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
    expect(updateIssueMock).not.toHaveBeenCalled();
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
    expect(updateIssueMock).not.toHaveBeenCalled();
    expect(archiveCompletedInboxMock).not.toHaveBeenCalled();
  });

  it("awaits updateIssue calls sequentially, disables trigger while running, archives inbox, and invalidates caches", async () => {
    const callOrder: string[] = [];
    const first = createDeferred<unknown>();
    const second = createDeferred<unknown>();
    const archive = createDeferred<{ count: number }>();

    updateIssueMock.mockImplementation((id) => {
      callOrder.push(`update:${id}`);
      return (id === "i-1" ? first.promise : second.promise) as never;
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
      expect(callOrder).toEqual(["update:i-1"]);
    });
    expect(screen.getByTestId("relay-board-cleanup-trigger")).toBeDisabled();
    expect(screen.getByTestId("relay-board-cleanup-trigger")).toHaveTextContent(
      "Cleaning...",
    );

    await act(async () => {
      first.resolve({ id: "i-1" });
    });

    await waitFor(() => {
      expect(callOrder).toEqual(["update:i-1", "update:i-2"]);
    });
    expect(archiveCompletedInboxMock).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve({ id: "i-2" });
    });

    await waitFor(() => {
      expect(callOrder).toEqual([
        "update:i-1",
        "update:i-2",
        "archiveCompletedInbox",
      ]);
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

  it("continues after partial update failure, archives inbox, and shows warning toast", async () => {
    updateIssueMock
      .mockRejectedValueOnce(new Error("conflict"))
      .mockResolvedValueOnce({ id: "i-2" } as never);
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
    expect(updateIssueMock).toHaveBeenCalledTimes(2);
    expect(archiveCompletedInboxMock).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: issueKeys.workspaceRelays("ws-1"),
    });
  });

  it("shows error toast when all operations fail", async () => {
    updateIssueMock.mockRejectedValueOnce(new Error("boom"));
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
    updateIssueMock.mockResolvedValueOnce({ id: "i-1" } as never);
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
