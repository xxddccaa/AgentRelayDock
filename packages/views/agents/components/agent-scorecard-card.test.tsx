// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Agent, AgentScorecardResponse } from "@multica/core/types";
import type { SupportedLocale } from "@multica/core/i18n";
import { renderWithI18n } from "../../test/i18n";
import {
  AgentScorecardCard,
  formatScorecardCostUsd,
  formatScorecardPercent,
  formatScorecardTokens,
} from "./agent-scorecard-card";

const getAgentScorecardMock = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/api", () => ({
  api: {
    getAgentScorecard: getAgentScorecardMock,
  },
}));

function makeAgent(id = "agent-1"): Agent {
  return {
    id,
    workspace_id: "ws-1",
    runtime_id: "rt-1",
    name: "Coder Agent",
    description: "",
    instructions: "",
    avatar_url: null,
    runtime_mode: "local",
    runtime_config: {},
    custom_args: [],
    visibility: "workspace",
    permission_mode: "public_to",
    invocation_targets: [],
    status: "idle",
    model: "",
    max_concurrent_tasks: 1,
    owner_id: "user-1",
    archived_at: null,
    archived_by: null,
    skills: [],
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  };
}

const ZERO_SCORECARD: AgentScorecardResponse = {
  total_tasks: 0,
  completed_tasks: 0,
  failed_tasks: 0,
  success_rate: 0,
  relay_coder_runs: 0,
  relay_first_pass_runs: 0,
  relay_first_pass_rate: 0,
  avg_approved_rounds: 0,
  relay_reviewer_runs: 0,
  reviewer_revisions_caught: 0,
  lead_b1_decisions: 0,
  lead_b1_overridden: 0,
  avg_duration_seconds: 0,
  total_input_tokens: 0,
  total_output_tokens: 0,
  total_cache_read_tokens: 0,
  total_cost_usd_ticks: 0,
};

function renderCard(locale: SupportedLocale = "en", agent = makeAgent()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderWithI18n(
    <QueryClientProvider client={qc}>
      <AgentScorecardCard agent={agent} wsId="ws-1" />
    </QueryClientProvider>,
    { locale },
  );
}

describe("AgentScorecardCard helpers", () => {
  it("formats percentages safely", () => {
    expect(formatScorecardPercent(0.754)).toBe("75%");
    expect(formatScorecardPercent(1.4)).toBe("100%");
    expect(formatScorecardPercent(-0.2)).toBe("0%");
    expect(formatScorecardPercent(Number.NaN)).toBe("0%");
  });

  it("formats cost and tokens compactly", () => {
    expect(formatScorecardCostUsd(0)).toBe("$0.00");
    expect(formatScorecardCostUsd(50_000_000)).toBe("<$0.01");
    expect(formatScorecardCostUsd(12_500_000_000)).toBe("$1.25");
    expect(formatScorecardTokens(0)).toBe("0");
    expect(formatScorecardTokens(950)).toBe("950");
    expect(formatScorecardTokens(12_400)).toBe("12.4k");
    expect(formatScorecardTokens(2_350_000)).toBe("2.4M");
  });
});

describe("AgentScorecardCard", () => {
  beforeEach(() => {
    getAgentScorecardMock.mockReset();
  });

  it("renders a cold-start empty state for an agent with zero history", async () => {
    getAgentScorecardMock.mockResolvedValue(ZERO_SCORECARD);

    renderCard("en");

    await waitFor(() => {
      expect(
        screen.getByText("No completed tasks or 8+2 relay runs yet."),
      ).toBeTruthy();
    });
    expect(screen.getByText("Engineering scorecard")).toBeTruthy();
  });

  it("renders aggregated task, relay, B1, duration, and cost metrics in English", async () => {
    getAgentScorecardMock.mockResolvedValue({
      total_tasks: 20,
      completed_tasks: 16,
      failed_tasks: 4,
      success_rate: 0.8,
      relay_coder_runs: 8,
      relay_first_pass_runs: 6,
      relay_first_pass_rate: 0.75,
      avg_approved_rounds: 1.5,
      relay_reviewer_runs: 5,
      reviewer_revisions_caught: 7,
      lead_b1_decisions: 4,
      lead_b1_overridden: 1,
      avg_duration_seconds: 125,
      total_input_tokens: 42_500,
      total_output_tokens: 8_200,
      total_cache_read_tokens: 1_200_000,
      total_cost_usd_ticks: 24_500_000_000,
    } satisfies AgentScorecardResponse);

    renderCard("en");

    await waitFor(() => {
      expect(screen.getByText("80%")).toBeTruthy();
    });
    expect(screen.getByText("16 ok · 4 failed")).toBeTruthy();
    expect(screen.getByText("75%")).toBeTruthy();
    expect(screen.getByText("6 first-pass · 8 total")).toBeTruthy();
    expect(screen.getByText("1.5")).toBeTruthy();
    expect(screen.getByText("7")).toBeTruthy();
    expect(screen.getByText("25%")).toBeTruthy();
    expect(screen.getByText("1 / 4 overridden")).toBeTruthy();
    expect(screen.getByText("2m 05s")).toBeTruthy();
    expect(screen.getByText("$2.45")).toBeTruthy();
    expect(screen.getByText("42.5k")).toBeTruthy();
    expect(screen.getByText("8.2k")).toBeTruthy();
    expect(screen.getByText("1.2M")).toBeTruthy();
  });

  it("does not imply total coder runs is the denominator when unapproved runs exist", async () => {
    getAgentScorecardMock.mockResolvedValue({
      ...ZERO_SCORECARD,
      total_tasks: 4,
      completed_tasks: 2,
      failed_tasks: 1,
      success_rate: 2 / 3,
      relay_coder_runs: 4,
      relay_first_pass_runs: 1,
      relay_first_pass_rate: 0.5,
      avg_approved_rounds: 2.0,
    });

    renderCard("en");

    await waitFor(() => {
      expect(screen.getByText("50%")).toBeTruthy();
    });
    expect(screen.getByText("1 first-pass · 4 total")).toBeTruthy();
    expect(screen.queryByText("1 / 4 runs")).toBeNull();
  });

  it("renders dashes instead of misleading 0% when coder runs are not yet approved", async () => {
    getAgentScorecardMock.mockResolvedValue({
      ...ZERO_SCORECARD,
      total_tasks: 1,
      relay_coder_runs: 1,
    });

    renderCard("zh-Hans");

    await waitFor(() => {
      expect(screen.getByText("0 次直过 · 共 1 次")).toBeTruthy();
    });
    expect(screen.getByText("工程战绩画像")).toBeTruthy();
    expect(screen.getByText("暂无 B1 决策")).toBeTruthy();
    expect(screen.queryByText("0%")).toBeNull();
  });

  it("shows a retry action on error and refetches", async () => {
    getAgentScorecardMock
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(ZERO_SCORECARD);

    renderCard("en");

    const retry = await screen.findByRole("button", { name: "Retry" });
    await userEvent.click(retry);

    await waitFor(() => {
      expect(
        screen.getByText("No completed tasks or 8+2 relay runs yet."),
      ).toBeTruthy();
    });
    expect(getAgentScorecardMock).toHaveBeenCalledTimes(2);
  });
});
