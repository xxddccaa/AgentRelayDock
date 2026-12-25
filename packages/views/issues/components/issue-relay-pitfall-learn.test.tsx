// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import type { AgentTask, RelayRun } from "@multica/core/types";
import enCommon from "../../locales/en/common.json";
import enIssues from "../../locales/en/issues.json";
import enSkills from "../../locales/en/skills.json";
import zhCommon from "../../locales/zh-Hans/common.json";
import zhIssues from "../../locales/zh-Hans/issues.json";
import zhSkills from "../../locales/zh-Hans/skills.json";
import { PitfallLearnDialog } from "../../skills/components/pitfall-learn-dialog";
import { IssueRelayDetails } from "./issue-relay-details";

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getActorName: (_type: string, id: string) => `Agent ${id}`,
  }),
}));

vi.mock("@multica/core/issues/mutations", () => ({
  useUpdateIssueRelayCommands: () => ({
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock("@multica/core/api", () => ({
  api: {
    createSkill: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

const RESOURCES = {
  en: { common: enCommon, issues: enIssues, skills: enSkills },
  "zh-Hans": { common: zhCommon, issues: zhIssues, skills: zhSkills },
};

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
}

function makeRun(overrides: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "coder-1",
    reviewer_agent_id: "reviewer-1",
    lead_agent_id: null,
    stage: "coding",
    round: 2,
    max_context_rounds: 8,
    max_total_rounds: 10,
    focused_test_cmd: "pnpm vitest run focused",
    full_test_cmd: "pnpm vitest run full",
    active_task_id: null,
    pending_handoff_note: null,
    last_summary: null,
    blocked_reason: null,
    paused_from_stage: null,
    revision: 2,
    created_by_user_id: "user-1",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T01:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-review-1",
    agent_id: "reviewer-1",
    runtime_id: "runtime-1",
    issue_id: "issue-1",
    status: "completed",
    priority: 0,
    dispatched_at: null,
    started_at: "2026-12-25T00:10:00Z",
    completed_at: "2026-12-25T00:11:00Z",
    result: null,
    error: null,
    created_at: "2026-12-25T00:10:00Z",
    workflow_step: "review",
    ...overrides,
  };
}

function renderDetails({
  run,
  tasks = [],
  locale = "en",
}: {
  run: RelayRun;
  tasks?: AgentTask[];
  locale?: "en" | "zh-Hans";
}) {
  const qc = makeQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <I18nProvider resources={RESOURCES} locale={locale}>
        <IssueRelayDetails run={run} agents={[]} runtimes={[]} tasks={tasks} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("IssueRelayDetails Save as Pitfall Skill", () => {
  it("opens PitfallLearnDialog prefilled with pending_handoff_note and extracts [A] rules", async () => {
    const handoffNote =
      "VERDICT: REVISE\n- [A] Validate API response schema before rendering.\n- [B1] Keep retry backoff bounded.";
    renderDetails({
      run: makeRun({ pending_handoff_note: handoffNote }),
    });

    const button = screen.getByTestId("relay-save-pitfall-skill");
    expect(button).toHaveTextContent("Save as Skill");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(button);

    await screen.findByRole("dialog");
    expect(screen.getByLabelText("Review feedback")).toHaveValue(handoffNote);
    expect(screen.getByText("Extracted rules (2/2)")).toBeInTheDocument();
    const preview = screen.getByTestId("pitfall-skill-preview");
    expect(preview).toHaveTextContent("[A] Validate API response schema before rendering.");
    expect(preview).toHaveTextContent("[B1] Keep retry backoff bounded.");
  });

  it("hides the button when there is no pending_handoff_note and no critique summary or history", () => {
    renderDetails({
      run: makeRun({
        pending_handoff_note: "   ",
        last_summary: "Approved cleanly.",
      }),
      tasks: [makeTask({ result: { comment: "VERDICT: APPROVE\nLooks great." } })],
    });

    expect(screen.queryByTestId("relay-save-pitfall-skill")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-history-save-pitfall-skill")).not.toBeInTheDocument();
  });

  it("shows the button for a review critique in last_summary when pending_handoff_note is empty", async () => {
    const summary = "REVISE\n- [A] Guard against undefined workspace id.";
    renderDetails({
      run: makeRun({
        pending_handoff_note: null,
        last_summary: summary,
      }),
    });

    const button = screen.getByTestId("relay-save-pitfall-skill");
    fireEvent.click(button);

    await screen.findByRole("dialog");
    expect(screen.getByLabelText("Review feedback")).toHaveValue(summary);
    expect(screen.getByTestId("pitfall-skill-preview")).toHaveTextContent(
      "[A] Guard against undefined workspace id.",
    );
  });

  it("shows the action on review history rows containing critique text or errors", async () => {
    const critique = "VERDICT: REVISE\n- [A] Avoid mutating query cache without rollback.";
    renderDetails({
      run: makeRun({ pending_handoff_note: null }),
      tasks: [
        makeTask({
          id: "task-review-revise",
          result: { comment: critique },
        }),
      ],
    });

    expect(screen.queryByTestId("relay-save-pitfall-skill")).not.toBeInTheDocument();
    const historyBtn = screen.getByTestId("relay-history-save-pitfall-skill");
    expect(historyBtn).toHaveTextContent("Save as Skill");

    fireEvent.click(historyBtn);

    await screen.findByRole("dialog");
    expect(screen.getByLabelText("Review feedback")).toHaveValue(critique);
    expect(screen.getByTestId("pitfall-skill-preview")).toHaveTextContent(
      "[A] Avoid mutating query cache without rollback.",
    );
  });

  it("syncs initialText when switching between different feedback notes or reopening", async () => {
    const first = "- [A] First critique item to learn.";
    const second = "- [B2] Second critical rule to enforce.";
    const qc = makeQueryClient();

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <I18nProvider resources={RESOURCES} locale="en">
          <PitfallLearnDialog open initialText={first} onOpenChange={vi.fn()} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("Review feedback")).toHaveValue(first);
    expect(screen.getByTestId("pitfall-skill-preview")).toHaveTextContent(
      "[A] First critique item to learn.",
    );

    // Edit input locally and switch initialText to verify sync.
    fireEvent.change(screen.getByLabelText("Review feedback"), {
      target: { value: "- [A] User draft edit." },
    });
    rerender(
      <QueryClientProvider client={qc}>
        <I18nProvider resources={RESOURCES} locale="en">
          <PitfallLearnDialog open initialText={second} onOpenChange={vi.fn()} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Review feedback")).toHaveValue(second),
    );
    expect(screen.getByTestId("pitfall-skill-preview")).toHaveTextContent(
      "[B2] Second critical rule to enforce.",
    );
    expect(screen.getByTestId("pitfall-skill-preview")).not.toHaveTextContent(
      "First critique item",
    );

    // Close and reopen with first text after local edit.
    rerender(
      <QueryClientProvider client={qc}>
        <I18nProvider resources={RESOURCES} locale="en">
          <PitfallLearnDialog open={false} initialText={second} onOpenChange={vi.fn()} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <I18nProvider resources={RESOURCES} locale="en">
          <PitfallLearnDialog open initialText={first} onOpenChange={vi.fn()} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Review feedback")).toHaveValue(first),
    );
    expect(screen.getByTestId("pitfall-skill-preview")).toHaveTextContent(
      "[A] First critique item to learn.",
    );
  });

  it("renders Chinese label in zh-Hans locale", async () => {
    const handoffNote = "VERDICT: REVISE\n- [A] 关闭弹窗前等待服务端响应。";
    renderDetails({
      locale: "zh-Hans",
      run: makeRun({ pending_handoff_note: handoffNote }),
    });

    const button = screen.getByTestId("relay-save-pitfall-skill");
    expect(button).toHaveTextContent("沉淀为 Skill");

    fireEvent.click(button);
    await screen.findByRole("dialog");
    expect(screen.getByLabelText("评审返工记录")).toHaveValue(handoffNote);
    expect(screen.getByTestId("pitfall-skill-preview")).toHaveTextContent(
      "[A] 关闭弹窗前等待服务端响应。",
    );
  });

  it("also syncs initialText when switching from handoff note to a history row inside IssueRelayDetails", async () => {
    const handoffNote = "- [A] Handoff critique rule.";
    const historyCritique = "VERDICT: REVISE\n- [B1] History critique rule.";
    renderDetails({
      run: makeRun({ pending_handoff_note: handoffNote }),
      tasks: [makeTask({ id: "task-r2", result: { comment: historyCritique } })],
    });

    fireEvent.click(screen.getByTestId("relay-save-pitfall-skill"));
    await screen.findByRole("dialog");
    expect(screen.getByLabelText("Review feedback")).toHaveValue(handoffNote);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId("relay-history-save-pitfall-skill"));
    await screen.findByRole("dialog");
    expect(screen.getByLabelText("Review feedback")).toHaveValue(historyCritique);
    expect(screen.getByTestId("pitfall-skill-preview")).toHaveTextContent(
      "[B1] History critique rule.",
    );
  });
});
