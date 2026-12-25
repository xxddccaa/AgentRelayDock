import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentTask,
  IssueUsageSummary,
  RelayRun,
  TaskUsage,
  Workspace,
} from "@multica/core/types";
import { api } from "@multica/core/api";
import { issueKeys } from "@multica/core/issues/queries";
import { workspaceKeys } from "@multica/core/workspace/queries";
import {
  IssueRelayCostMeter,
  buildIssueRelayCostRows,
  computeIssueCostSummary,
  estimateTaskRoundCost,
  readMaxCostUsdFromWorkspace,
  resolveBudgetTone,
} from "./issue-relay-cost-meter";

const { i18nState } = vi.hoisted(() => ({
  i18nState: { language: "en" },
}));

vi.mock("../../i18n", () => ({
  useT: () => ({
    i18n: { language: i18nState.language },
    t: (_selector: unknown) => "",
  }),
}));

vi.mock("@multica/core/api", () => ({
  api: {
    getIssueUsage: vi.fn(),
    listWorkspaces: vi.fn(),
  },
}));

function makeRun(overrides: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run-1",
    issue_id: "issue-1",
    workspace_id: "ws-1",
    stage: "reviewing",
    round: 2,
    max_total_rounds: 10,
    coder_agent_id: "agent-coder",
    reviewer_agent_id: "agent-reviewer",
    lead_agent_id: "agent-lead",
    active_task_id: "task-2",
    force_fresh_session: false,
    can_resume: false,
    paused_from: null,
    blocked_reason: null,
    last_summary: null,
    focused_test_cmd: "",
    full_test_cmd: "",
    waiting_on_blockers: [],
    delivery: null,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:10:00Z",
    ...overrides,
  } as RelayRun;
}

function makeTask(overrides: Partial<AgentTask> & { id: string }): AgentTask {
  return {
    workspace_id: "ws-1",
    agent_id: "agent-coder",
    issue_id: "issue-1",
    status: "completed",
    priority: 0,
    created_at: "2026-12-25T00:01:00Z",
    updated_at: "2026-12-25T00:02:00Z",
    dispatched_at: "2026-12-25T00:01:00Z",
    started_at: "2026-12-25T00:01:00Z",
    completed_at: "2026-12-25T00:02:00Z",
    workflow_step: "coding",
    trigger_summary: "",
    error: null,
    restricted: false,
    usage: [],
    ...overrides,
  } as AgentTask;
}

function makeUsage(overrides: Partial<IssueUsageSummary> = {}): IssueUsageSummary {
  return {
    total_input_tokens: 0,
    total_output_tokens: 0,
    total_cache_read_tokens: 0,
    total_cache_write_tokens: 0,
    task_count: 0,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  i18nState.language = "en";
});

describe("issue-relay-cost-meter pure helpers", () => {
  it("estimates gemini-helium variants using fallback pricing rates", () => {
    const slices: TaskUsage[] = [
      {
        provider: "antigravity",
        model: "antigravity:gemini-helium-high",
        input_tokens: 1_000_000,
        output_tokens: 100_000,
        cache_read_tokens: 200_000,
        cache_write_tokens: 50_000,
      },
    ];
    // 1.5 + 0.75 + 0.015 + 0.075 = 2.34 USD
    expect(estimateTaskRoundCost(slices)).toBeCloseTo(2.34, 6);
    expect(
      estimateTaskRoundCost([
        {
          model: "Gemini Helium (Medium)",
          input_tokens: 200_000,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
        },
      ]),
    ).toBeCloseTo(0.3, 6);
  });

  it("does not double-charge a gemini-helium slice that already carries cost_usd_ticks", () => {
    const slices: TaskUsage[] = [
      {
        provider: "antigravity",
        model: "gemini-helium-high",
        input_tokens: 1_000_000,
        output_tokens: 100_000,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd_ticks: 8_400_000_000,
      },
    ];
    expect(estimateTaskRoundCost(slices)).toBeCloseTo(0.84, 6);
  });

  it("combines authoritative IssueUsageSummary cost with uncosted task estimate without double-counting", () => {
    const run = makeRun();
    const tasks = [
      makeTask({
        id: "task-1",
        agent_id: "agent-coder",
        created_at: "2026-12-25T00:01:00Z",
        usage: [
          {
            provider: "claude",
            model: "claude-sonnet-5",
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost_usd_ticks: 5_000_000_000, // $0.50 authoritative
          },
        ],
      }),
      makeTask({
        id: "task-2",
        agent_id: "agent-reviewer",
        workflow_step: "review",
        created_at: "2026-12-25T00:03:00Z",
        usage: [
          {
            provider: "antigravity",
            model: "gemini-helium-high",
            input_tokens: 200_000,
            output_tokens: 20_000,
            cache_read_tokens: 100_000,
            cache_write_tokens: 0,
            // No cost_usd_ticks -> 0.3 + 0.15 + 0.0075 = $0.4575 estimated
          },
        ],
      }),
    ];
    const usage = makeUsage({
      total_input_tokens: 300_000,
      total_output_tokens: 30_000,
      total_cache_read_tokens: 100_000,
      total_cache_write_tokens: 0,
      cost_usd_ticks: 5_000_000_000,
      uncosted_input_tokens: 200_000,
      uncosted_output_tokens: 20_000,
      uncosted_cache_read_tokens: 100_000,
      uncosted_cache_write_tokens: 0,
      task_count: 2,
    });

    const summary = computeIssueCostSummary(usage, tasks, run);
    expect(summary.hasData).toBe(true);
    expect(summary.authoritativeCostUsd).toBeCloseTo(0.5, 6);
    expect(summary.estimatedCostUsd).toBeCloseTo(0.4575, 6);
    expect(summary.totalCostUsd).toBeCloseTo(0.9575, 6);
    expect(summary.totalTokens).toBe(430_000);
    expect(summary.hasFallbackEstimate).toBe(true);
  });

  it("skips task estimate when usage explicitly marks all tokens as costed", () => {
    const usage = makeUsage({
      total_input_tokens: 1_000_000,
      cost_usd_ticks: 8_400_000_000,
      uncosted_input_tokens: 0,
      uncosted_output_tokens: 0,
      uncosted_cache_read_tokens: 0,
      uncosted_cache_write_tokens: 0,
      task_count: 1,
    });
    const tasks = [
      makeTask({
        id: "task-1",
        usage: [
          {
            model: "gemini-helium-high",
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
          },
        ],
      }),
    ];
    const summary = computeIssueCostSummary(usage, tasks);
    expect(summary.totalCostUsd).toBeCloseTo(0.84, 6);
    expect(summary.estimatedCostUsd).toBe(0);
    expect(summary.hasFallbackEstimate).toBe(false);
  });

  it("does not double-count legacy aggregate cost when uncosted_* fields are omitted and tasks lack cost_usd_ticks", () => {
    const usage = makeUsage({
      total_input_tokens: 1_000_000,
      cost_usd_ticks: 8_400_000_000,
      task_count: 1,
    });
    const tasks = [
      makeTask({
        id: "task-1",
        usage: [
          {
            model: "gemini-helium-high",
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
          },
        ],
      }),
    ];
    const summary = computeIssueCostSummary(usage, tasks);
    expect(summary.totalCostUsd).toBeCloseTo(0.84, 6);
    expect(summary.estimatedCostUsd).toBe(0);
    expect(summary.hasFallbackEstimate).toBe(false);
  });

  it("resolves budget tones at exact boundaries", () => {
    expect(resolveBudgetTone(0, 5)).toBe("normal");
    expect(resolveBudgetTone(3.49, 5)).toBe("normal");
    expect(resolveBudgetTone(3.5, 5)).toBe("warning");
    expect(resolveBudgetTone(4.49, 5)).toBe("warning");
    expect(resolveBudgetTone(4.5, 5)).toBe("danger");
    expect(resolveBudgetTone(6.2, 5)).toBe("danger");
  });

  it("validates workspace relay_guardrails.max_cost_usd defensively", () => {
    expect(readMaxCostUsdFromWorkspace(null)).toBeNull();
    expect(readMaxCostUsdFromWorkspace({ settings: {} })).toBeNull();
    expect(readMaxCostUsdFromWorkspace({ settings: { relay_guardrails: { max_cost_usd: 0 } } })).toBeNull();
    expect(readMaxCostUsdFromWorkspace({ settings: { relay_guardrails: { max_cost_usd: -2 } } })).toBeNull();
    expect(readMaxCostUsdFromWorkspace({ settings: { relay_guardrails: { max_cost_usd: "5" } } })).toBeNull();
    expect(readMaxCostUsdFromWorkspace({ settings: { relay_guardrails: { max_cost_usd: Number.POSITIVE_INFINITY } } })).toBeNull();
    expect(readMaxCostUsdFromWorkspace({ settings: { relay_guardrails: { max_cost_usd: 5 } } })).toBe(5);
  });

  it("computes per-round bar widths relative to the highest-cost round", () => {
    const run = makeRun();
    const tasks = [
      makeTask({
        id: "task-1",
        agent_id: "agent-coder",
        created_at: "2026-12-25T00:01:00Z",
        usage: [
          {
            model: "gemini-helium-high",
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 50_000,
            cache_write_tokens: 10_000,
            cost_usd_ticks: 2_500_000_000, // $0.25
          },
        ],
      }),
      makeTask({
        id: "task-2",
        agent_id: "agent-reviewer",
        workflow_step: "review",
        created_at: "2026-12-25T00:03:00Z",
        usage: [
          {
            model: "claude-sonnet-5",
            input_tokens: 200_000,
            output_tokens: 20_000,
            cache_read_tokens: 80_000,
            cache_write_tokens: 20_000,
            cost_usd_ticks: 10_000_000_000, // $1.00
          },
        ],
      }),
    ];

    const rows = buildIssueRelayCostRows(tasks, run);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.roleKey).toBe("coding");
    expect(rows[0]?.barWidthPercent).toBeCloseTo(25, 4);
    expect(rows[0]?.isPeak).toBe(false);
    expect(rows[1]?.roleKey).toBe("review");
    expect(rows[1]?.barWidthPercent).toBeCloseTo(100, 4);
    expect(rows[1]?.isPeak).toBe(true);
  });
});

describe("IssueRelayCostMeter component", () => {
  it("renders a compact cost badge without a budget bar when no guardrail is configured", () => {
    const usage = makeUsage({
      total_input_tokens: 100_000,
      total_output_tokens: 15_000,
      total_cache_read_tokens: 10_000,
      total_cache_write_tokens: 0,
      cost_usd_ticks: 8_400_000_000,
      task_count: 2,
    });

    render(<IssueRelayCostMeter issueId="issue-1" usage={usage} maxCostUsd={null} />);

    expect(screen.getByTestId("issue-relay-cost-meter")).toBeInTheDocument();
    expect(screen.getByTestId("issue-relay-cost-meter-value")).toHaveTextContent("$0.84 · 125K tok");
    expect(screen.queryByTestId("issue-relay-cost-meter-bar")).not.toBeInTheDocument();
  });

  it("renders budget progress bar with normal, warning, danger, and clamped over-budget states", () => {
    const cases: Array<{ ticks: number; expectedText: string; expectedTone: string; expectedWidth: string }> = [
      { ticks: 20_000_000_000, expectedText: "$2.00 / $5.00", expectedTone: "normal", expectedWidth: "40%" },
      { ticks: 35_000_000_000, expectedText: "$3.50 / $5.00", expectedTone: "warning", expectedWidth: "70%" },
      { ticks: 45_000_000_000, expectedText: "$4.50 / $5.00", expectedTone: "danger", expectedWidth: "90%" },
      { ticks: 65_000_000_000, expectedText: "$6.50 / $5.00", expectedTone: "danger", expectedWidth: "100%" },
    ];

    for (const c of cases) {
      cleanup();
      render(
        <IssueRelayCostMeter
          issueId="issue-1"
          usage={makeUsage({ total_input_tokens: 10_000, cost_usd_ticks: c.ticks, task_count: 1 })}
          maxCostUsd={5}
        />,
      );
      expect(screen.getByTestId("issue-relay-cost-meter-value")).toHaveTextContent(c.expectedText);
      const bar = screen.getByTestId("issue-relay-cost-meter-bar");
      const fill = screen.getByTestId("issue-relay-cost-meter-bar-fill");
      expect(bar).toHaveAttribute("data-tone", c.expectedTone);
      expect(fill).toHaveAttribute("data-tone", c.expectedTone);
      expect(fill).toHaveStyle({ width: c.expectedWidth });
    }
  });

  it("expands the per-round horizontal bar chart with role, model, tokens, cost, and width ratio", () => {
    const run = makeRun();
    const tasks = [
      makeTask({
        id: "task-1",
        agent_id: "agent-coder",
        created_at: "2026-12-25T00:01:00Z",
        usage: [
          {
            model: "gemini-helium-high",
            input_tokens: 100_000,
            output_tokens: 20_000,
            cache_read_tokens: 30_000,
            cache_write_tokens: 10_000,
            cost_usd_ticks: 5_000_000_000, // $0.50
          },
        ],
      }),
      makeTask({
        id: "task-2",
        agent_id: "agent-reviewer",
        workflow_step: "review",
        created_at: "2026-12-25T00:03:00Z",
        usage: [
          {
            model: "claude-sonnet-5",
            input_tokens: 200_000,
            output_tokens: 40_000,
            cache_read_tokens: 50_000,
            cache_write_tokens: 20_000,
            cost_usd_ticks: 10_000_000_000, // $1.00
          },
        ],
      }),
    ];

    render(<IssueRelayCostMeter issueId="issue-1" run={run} tasks={tasks} maxCostUsd={5} />);

    const toggle = screen.getByTestId("issue-relay-cost-meter-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("issue-relay-cost-breakdown")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const breakdown = screen.getByTestId("issue-relay-cost-breakdown");
    const rows = within(breakdown).getAllByTestId("issue-relay-cost-row");
    expect(rows).toHaveLength(2);

    expect(rows[0]).toHaveTextContent("#1");
    expect(rows[0]).toHaveTextContent("Coding");
    expect(rows[0]).toHaveTextContent("gemini-helium-high");
    expect(rows[0]).toHaveTextContent("In 100K · Out 20K · Cache 40K");
    expect(rows[0]).toHaveTextContent("$0.50");
    expect(within(rows[0]!).getByTestId("issue-relay-cost-row-bar")).toHaveStyle({ width: "50%" });

    expect(rows[1]).toHaveTextContent("#2");
    expect(rows[1]).toHaveTextContent("Review");
    expect(rows[1]).toHaveTextContent("claude-sonnet-5");
    expect(rows[1]).toHaveTextContent("In 200K · Out 40K · Cache 70K");
    expect(rows[1]).toHaveTextContent("$1.00");
    expect(within(rows[1]!).getByTestId("issue-relay-cost-row-bar")).toHaveStyle({ width: "100%" });
  });

  it("renders cleanly without QueryClientProvider using passed tasks", () => {
    const tasks = [
      makeTask({
        id: "task-1",
        usage: [
          {
            provider: "antigravity",
            model: "gemini-helium-high",
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
          },
        ],
      }),
    ];

    render(<IssueRelayCostMeter issueId="issue-1" tasks={tasks} />);
    expect(screen.getByTestId("issue-relay-cost-meter-value")).toHaveTextContent("$1.50 · 1M tok");
  });

  it("reads cached issue usage and workspace guardrail budget when QueryClientProvider is present", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const cachedUsage = makeUsage({
      total_input_tokens: 250_000,
      cost_usd_ticks: 18_000_000_000,
      task_count: 1,
    });
    const workspaces = [
      {
        id: "ws-1",
        name: "Main",
        slug: "main",
        description: null,
        context: null,
        settings: { relay_guardrails: { max_cost_usd: 2 } },
        repos: [],
        issue_prefix: "AGEN",
        avatar_url: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ] as Workspace[];

    client.setQueryData(issueKeys.usage("issue-1"), cachedUsage);
    client.setQueryData(workspaceKeys.list(), workspaces);
    vi.mocked(api.getIssueUsage).mockResolvedValue(cachedUsage);
    vi.mocked(api.listWorkspaces).mockResolvedValue(workspaces);

    render(
      <QueryClientProvider client={client}>
        <IssueRelayCostMeter issueId="issue-1" wsId="ws-1" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("issue-relay-cost-meter-value")).toHaveTextContent("$1.80 / $2.00");
    });
    expect(screen.getByTestId("issue-relay-cost-meter-bar")).toHaveAttribute("data-tone", "danger");
  });

  it("renders Chinese copy when i18n language is zh", () => {
    i18nState.language = "zh-Hans";
    render(<IssueRelayCostMeter issueId="issue-1" tasks={[]} defaultExpanded />);
    expect(screen.getByTestId("issue-relay-cost-meter-value")).toHaveTextContent("—");
    expect(screen.getByTestId("issue-relay-cost-breakdown")).toHaveTextContent("每轮费用与 Token 对比");
    expect(screen.getByTestId("issue-relay-cost-breakdown")).toHaveTextContent("暂无每轮用量明细");
  });
});
