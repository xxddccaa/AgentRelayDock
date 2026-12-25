import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Agent,
  SkillSummary,
  Workspace,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import { workspaceKeys } from "@multica/core/workspace/queries";
import {
  buildPromptSkillMilestones,
  computeBeforeAfterMetrics,
  RelayPromptAbCard,
} from "./relay-prompt-ab-card";

const mockUpdateWorkspace = vi.hoisted(() => vi.fn());
const mockListAgents = vi.hoisted(() => vi.fn());
const mockListSkills = vi.hoisted(() => vi.fn());
const mockListWorkspaces = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());
const relayState = vi.hoisted(() => ({
  relays: [] as WorkspaceRelaySummary[],
}));
const i18nState = vi.hoisted(() => ({
  language: "en" as string | undefined,
}));

vi.mock("@multica/core/api", () => ({
  api: {
    updateWorkspace: mockUpdateWorkspace,
    listAgents: mockListAgents,
    listSkills: mockListSkills,
    listWorkspaces: mockListWorkspaces,
  },
}));

vi.mock("../hooks/use-workspace-relays", () => ({
  useWorkspaceRelayMap: () => ({
    data: relayState.relays,
    relays: relayState.relays,
    relayByIssueId: new Map(),
    b2BlockedIssueIds: new Set(),
    b2BlockedCount: 0,
    isLoading: false,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: mockToastSuccess,
    error: mockToastError,
  },
}));

vi.mock("../../i18n", () => ({
  useT: () => ({
    t: (selector: unknown) => String(selector),
    i18n:
      i18nState.language === undefined
        ? undefined
        : { language: i18nState.language },
  }),
}));

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    workspace_id: "ws-1",
    runtime_id: "rt-1",
    name: "Reviewer",
    description: "",
    instructions: "",
    system_key: "relay_reviewer",
    avatar_url: null,
    runtime_mode: "local",
    runtime_config: {},
    custom_args: [],
    visibility: "workspace",
    permission_mode: "public_to",
    invocation_targets: [],
    status: "idle",
    max_concurrent_tasks: 1,
    model: "test-model",
    owner_id: "user-1",
    skills: [],
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-10T12:00:00Z",
    archived_at: null,
    archived_by: null,
    ...overrides,
  };
}

function makeSkill(overrides: Partial<SkillSummary> = {}): SkillSummary {
  return {
    id: "skill-1",
    workspace_id: "ws-1",
    name: "code-review-rubric",
    description: "",
    config: {},
    created_by: "user-1",
    created_at: "2026-12-05T08:00:00Z",
    updated_at: "2026-12-05T08:00:30Z",
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    name: "Alpha",
    slug: "alpha",
    description: null,
    context: null,
    settings: {
      relay_guardrails: { max_cost_usd: 5 },
      theme: "dark",
    },
    repos: [],
    issue_prefix: "ALP",
    avatar_url: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    ...overrides,
  };
}

function makeRelay(
  overrides: Partial<WorkspaceRelaySummary> = {},
): WorkspaceRelaySummary {
  return {
    id: "relay-1",
    issue_id: "issue-1",
    issue_identifier: "AGEN-1",
    issue_title: "Sample issue",
    issue_status: "in_review",
    coder_agent_id: "coder-1",
    reviewer_agent_id: "rev-1",
    lead_agent_id: "lead-1",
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
    created_at: "2026-12-09T00:00:00Z",
    updated_at: "2026-12-09T01:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    pending_b2_count: 0,
    pending_b2_decision: null,
    b1_decisions: [],
    ...overrides,
  };
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  }
  return { queryClient, Wrapper };
}

beforeEach(() => {
  vi.clearAllMocks();
  i18nState.language = "en";
  relayState.relays = [];
  mockListAgents.mockResolvedValue([]);
  mockListSkills.mockResolvedValue([]);
  mockListWorkspaces.mockResolvedValue([makeWorkspace()]);
  mockUpdateWorkspace.mockImplementation(
    async (_wsId: string, payload: { settings: Record<string, unknown> }) =>
      makeWorkspace({ settings: payload.settings }),
  );
});

describe("buildPromptSkillMilestones", () => {
  it("aggregates 8+2 agents, skills, and manual checkpoints sorted newest first and filters invalid entries", () => {
    const milestones = buildPromptSkillMilestones({
      agents: [
        makeAgent({
          id: "a-reviewer",
          name: "Reviewer",
          system_key: "relay_reviewer",
          updated_at: "2026-12-12T10:00:00Z",
        }),
        makeAgent({
          id: "a-coder",
          name: "Coder",
          system_key: "relay_coder",
          updated_at: "not-a-date",
          created_at: "also-invalid",
        }),
        makeAgent({
          id: "a-other",
          name: "Custom Bot",
          system_key: "mika",
          updated_at: "2026-12-20T00:00:00Z",
        }),
        makeAgent({
          id: "a-lead",
          name: "Lead",
          system_key: "relay_lead",
          updated_at: "2026-12-14T00:00:00Z",
        }),
      ],
      skills: [
        // Within dedupe window -> single node
        makeSkill({
          id: "s-dedup",
          name: "dedup-skill",
          created_at: "2026-12-11T08:00:00Z",
          updated_at: "2026-12-11T08:00:20Z",
        }),
        // Updated far after creation -> two nodes
        makeSkill({
          id: "s-split",
          name: "split-skill",
          created_at: "2026-12-08T00:00:00Z",
          updated_at: "2026-12-15T00:00:00Z",
        }),
        // Invalid timestamps -> skipped
        makeSkill({
          id: "s-bad",
          name: "bad-skill",
          created_at: "",
          updated_at: "invalid",
        }),
      ],
      settings: {
        relay_ab_milestones: [
          {
            id: "m-1",
            label: "Prompt v2",
            note: "Tightened checklist",
            kind: "prompt",
            timestamp: "2026-12-16T00:00:00Z",
          },
          {
            id: "m-bad-ts",
            label: "Bad ts",
            note: "",
            kind: "skill",
            timestamp: "nope",
          },
          {
            id: "m-blank-label",
            label: "   ",
            note: "",
            kind: "prompt",
            timestamp: "2026-12-17T00:00:00Z",
          },
          "garbage-entry",
          null,
        ],
      },
    });

    expect(milestones.map((m) => m.id)).toEqual([
      "m-1",
      "skill:s-split:updated",
      "agent:a-lead",
      "agent:a-reviewer",
      "skill:s-dedup",
      "skill:s-split:created",
    ]);
    expect(milestones[0]).toMatchObject({
      source: "manual",
      kind: "prompt",
      readonly: false,
      note: "Tightened checklist",
    });
    expect(milestones[1]).toMatchObject({
      source: "skill",
      kind: "skill",
      readonly: true,
      action: "updated",
    });
    expect(milestones[2]).toMatchObject({
      source: "agent",
      kind: "prompt",
      readonly: true,
      systemKey: "relay_lead",
    });
  });

  it("handles malformed settings values safely", () => {
    for (const settings of [undefined, null, "bad", 42, { relay_ab_milestones: "nope" }]) {
      expect(buildPromptSkillMilestones({ settings })).toEqual([]);
    }
  });
});

describe("computeBeforeAfterMetrics", () => {
  it("splits relays around pivot T using created_at (fallback updated_at) and computes metrics + deltas", () => {
    const pivot = "2026-12-10T00:00:00Z";
    const result = computeBeforeAfterMetrics(
      [
        // Before: 2 approved (1 first-pass R1, 1 reworked R3), 1 failed R2 -> 2/3, FPR 50%, avg 2.0, rework 2/3
        makeRelay({ id: "r1", stage: "approved", round: 1, created_at: "2026-12-08T00:00:00Z" }),
        makeRelay({ id: "r2", stage: "approved", round: 3, created_at: "2026-12-09T00:00:00Z" }),
        makeRelay({
          id: "r3",
          stage: "failed",
          round: 2,
          created_at: "invalid",
          updated_at: "2026-12-09T12:00:00Z",
        }),
        // Invalid timestamps -> skipped
        makeRelay({ id: "r-skip", stage: "failed", round: 5, created_at: "", updated_at: "bad" }),
        // After (>= pivot): 3 approved (3 first-pass R1), 1 coding R2 -> 3/4, FPR 100%, avg 1.0, rework 1/4
        makeRelay({ id: "r4", stage: "approved", round: 1, created_at: "2026-12-10T00:00:00Z" }),
        makeRelay({ id: "r5", stage: "approved", round: 1, created_at: "2026-12-11T00:00:00Z" }),
        makeRelay({ id: "r6", stage: "approved", round: 1, created_at: "2026-12-12T00:00:00Z" }),
        makeRelay({ id: "r7", stage: "coding", round: 2, created_at: "2026-12-13T00:00:00Z" }),
      ],
      pivot,
    );

    expect(result.before.totalCount).toBe(3);
    expect(result.before.approvedCount).toBe(2);
    expect(result.before.firstPassRate).toBeCloseTo(0.5);
    expect(result.before.avgApprovedRounds).toBeCloseTo(2.0);
    expect(result.before.multiRoundReworkRate).toBeCloseTo(2 / 3);

    expect(result.after.totalCount).toBe(4);
    expect(result.after.approvedCount).toBe(3);
    expect(result.after.firstPassRate).toBeCloseTo(1.0);
    expect(result.after.avgApprovedRounds).toBeCloseTo(1.0);
    expect(result.after.multiRoundReworkRate).toBeCloseTo(0.25);

    expect(result.firstPassRateDelta).toBeCloseTo(0.5);
    expect(result.avgApprovedRoundsDelta).toBeCloseTo(-1.0);
    expect(result.multiRoundReworkRateDelta).toBeCloseTo(0.25 - 2 / 3);
  });

  it("returns null rates and deltas without NaN or Infinity when either side has zero samples", () => {
    const result = computeBeforeAfterMetrics(
      [makeRelay({ id: "r1", stage: "approved", round: 1, created_at: "2026-12-12T00:00:00Z" })],
      "2026-12-10T00:00:00Z",
    );

    expect(result.before.totalCount).toBe(0);
    expect(result.before.firstPassRate).toBeNull();
    expect(result.before.avgApprovedRounds).toBeNull();
    expect(result.before.multiRoundReworkRate).toBeNull();
    expect(result.after.totalCount).toBe(1);
    expect(result.after.firstPassRate).toBe(1);
    expect(result.firstPassRateDelta).toBeNull();
    expect(result.avgApprovedRoundsDelta).toBeNull();
    expect(result.multiRoundReworkRateDelta).toBeNull();
  });
});

describe("RelayPromptAbCard", () => {
  it("shows empty state when no checkpoints exist and renders safely when i18n is omitted", async () => {
    i18nState.language = undefined;
    const { Wrapper } = createWrapper();
    render(<RelayPromptAbCard wsId="ws-1" />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId("relay-ab-empty")).toBeInTheDocument();
    });
    expect(screen.getByTestId("relay-ab-form")).toBeInTheDocument();
  });

  it("renders positive and negative delta tones and handles zero-sample dashes", async () => {
    mockListAgents.mockResolvedValue([
      makeAgent({
        id: "a-rev",
        name: "Reviewer",
        system_key: "relay_reviewer",
        updated_at: "2026-12-10T00:00:00Z",
      }),
    ]);
    relayState.relays = [
      // Before: 2 approved (1 first-pass, 1 R3 -> avg 2.0, rework 50%)
      makeRelay({ id: "b1", stage: "approved", round: 1, created_at: "2026-12-08T00:00:00Z" }),
      makeRelay({ id: "b2", stage: "approved", round: 3, created_at: "2026-12-09T00:00:00Z" }),
      // After: 2 approved (2 first-pass, avg 1.0, rework 0%) -> improved!
      makeRelay({ id: "a1", stage: "approved", round: 1, created_at: "2026-12-11T00:00:00Z" }),
      makeRelay({ id: "a2", stage: "approved", round: 1, created_at: "2026-12-12T00:00:00Z" }),
    ];

    const { Wrapper } = createWrapper();
    render(<RelayPromptAbCard wsId="ws-1" />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId("relay-ab-comparison")).toBeInTheDocument();
    });
    expect(screen.getByTestId("relay-ab-stat-samples")).toHaveTextContent("2 / 2");
    expect(screen.getByTestId("relay-ab-delta-first-pass")).toHaveTextContent("+50%");
    expect(screen.getByTestId("relay-ab-delta-first-pass")).toHaveAttribute(
      "data-delta-tone",
      "positive",
    );
    expect(screen.getByTestId("relay-ab-delta-avg-rounds")).toHaveTextContent("-1.0");
    expect(screen.getByTestId("relay-ab-delta-avg-rounds")).toHaveAttribute(
      "data-delta-tone",
      "positive",
    );
    expect(screen.getByTestId("relay-ab-delta-rework")).toHaveTextContent("-50%");
    expect(screen.getByTestId("relay-ab-delta-rework")).toHaveAttribute(
      "data-delta-tone",
      "positive",
    );

    // Auto agent node is read-only (no delete button)
    expect(screen.queryByTestId("relay-ab-delete-agent:a-rev")).not.toBeInTheDocument();

    // Regression case: worse after checkpoint -> negative (red) tone
    relayState.relays = [
      makeRelay({ id: "b1", stage: "approved", round: 1, created_at: "2026-12-08T00:00:00Z" }),
      makeRelay({ id: "a1", stage: "approved", round: 3, created_at: "2026-12-11T00:00:00Z" }),
    ];
    const { Wrapper: Wrapper2 } = createWrapper();
    render(<RelayPromptAbCard wsId="ws-1" />, { wrapper: Wrapper2 });

    await waitFor(() => {
      expect(screen.getAllByTestId("relay-ab-delta-first-pass")).toHaveLength(2);
    });
    const firstPassBadges = screen.getAllByTestId("relay-ab-delta-first-pass");
    expect(firstPassBadges[1]).toHaveTextContent("-100%");
    expect(firstPassBadges[1]).toHaveAttribute("data-delta-tone", "negative");
    const avgRoundsBadges = screen.getAllByTestId("relay-ab-delta-avg-rounds");
    expect(avgRoundsBadges[1]).toHaveTextContent("+2.0");
    expect(avgRoundsBadges[1]).toHaveAttribute("data-delta-tone", "negative");
    const reworkBadges = screen.getAllByTestId("relay-ab-delta-rework");
    expect(reworkBadges[1]).toHaveTextContent("+100%");
    expect(reworkBadges[1]).toHaveAttribute("data-delta-tone", "negative");
  });

  it("shows dashes when one side has zero runs", async () => {
    mockListAgents.mockResolvedValue([
      makeAgent({ id: "a-rev", updated_at: "2026-12-10T00:00:00Z" }),
    ]);
    relayState.relays = [
      makeRelay({ id: "a1", stage: "approved", round: 1, created_at: "2026-12-11T00:00:00Z" }),
    ];
    const { Wrapper } = createWrapper();
    render(<RelayPromptAbCard wsId="ws-1" />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId("relay-ab-stat-first-pass")).toBeInTheDocument();
    });
    expect(screen.getByTestId("relay-ab-stat-first-pass")).toHaveTextContent("—");
    expect(screen.getByTestId("relay-ab-stat-avg-rounds")).toHaveTextContent("—");
    expect(screen.getByTestId("relay-ab-stat-rework")).toHaveTextContent("—");
    expect(screen.queryByTestId("relay-ab-delta-first-pass")).not.toBeInTheDocument();
  });

  it("adds and deletes manual checkpoints while preserving sibling workspace settings keys", async () => {
    const { queryClient, Wrapper } = createWrapper();
    render(<RelayPromptAbCard wsId="ws-1" />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId("relay-ab-form")).toBeInTheDocument();
    });

    const labelInput = screen.getByTestId("relay-ab-input-label");
    const noteInput = screen.getByTestId("relay-ab-input-note");
    const submitBtn = screen.getByTestId("relay-ab-submit");

    // Whitespace-only label keeps submit disabled
    fireEvent.change(labelInput, { target: { value: "   " } });
    expect(submitBtn).toBeDisabled();

    // Switch to Skill type, fill label and note, submit
    fireEvent.click(screen.getByRole("button", { name: "Skill" }));
    fireEvent.change(labelInput, { target: { value: "  Strict review skill  " } });
    fireEvent.change(noteInput, { target: { value: "Added lint check" } });

    await waitFor(() => {
      expect(submitBtn).toBeEnabled();
    });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(mockUpdateWorkspace).toHaveBeenCalledTimes(1);
    });
    const addPayload = mockUpdateWorkspace.mock.calls[0]?.[1] as {
      settings: Record<string, unknown>;
    };
    expect(addPayload.settings.relay_guardrails).toEqual({ max_cost_usd: 5 });
    expect(addPayload.settings.theme).toBe("dark");
    const savedList = addPayload.settings.relay_ab_milestones as Array<{
      id: string;
      label: string;
      note: string;
      kind: string;
    }>;
    expect(savedList).toHaveLength(1);
    expect(savedList[0]).toMatchObject({
      label: "Strict review skill",
      note: "Added lint check",
      kind: "skill",
    });

    // Query cache is updated and newly created checkpoint is selected
    const cachedWorkspaces = queryClient.getQueryData<Workspace[]>(
      workspaceKeys.list(),
    );
    expect(cachedWorkspaces?.[0]?.settings.relay_ab_milestones).toHaveLength(1);
    const createdId = savedList[0]!.id;
    await waitFor(() => {
      expect(screen.getByTestId(`relay-ab-milestone-${createdId}`)).toBeInTheDocument();
    });
    expect(mockToastSuccess).toHaveBeenCalledWith("Checkpoint saved.");

    // Delete manual checkpoint safely preserving sibling keys
    fireEvent.click(screen.getByTestId(`relay-ab-delete-${createdId}`));
    await waitFor(() => {
      expect(mockUpdateWorkspace).toHaveBeenCalledTimes(2);
    });
    const deletePayload = mockUpdateWorkspace.mock.calls[1]?.[1] as {
      settings: Record<string, unknown>;
    };
    expect(deletePayload.settings.relay_guardrails).toEqual({ max_cost_usd: 5 });
    expect(deletePayload.settings.theme).toBe("dark");
    expect(deletePayload.settings.relay_ab_milestones).toEqual([]);
    expect(mockToastSuccess).toHaveBeenCalledWith("Checkpoint removed.");
  });

  it("toasts an error and preserves existing state when saving a checkpoint fails", async () => {
    mockListWorkspaces.mockResolvedValue([
      makeWorkspace({
        settings: {
          relay_guardrails: { max_cost_usd: 9 },
          relay_ab_milestones: [
            {
              id: "existing-1",
              label: "Existing checkpoint",
              note: "",
              kind: "prompt",
              timestamp: "2026-12-10T00:00:00Z",
            },
          ],
        },
      }),
    ]);
    mockUpdateWorkspace.mockRejectedValueOnce(new Error("network down"));

    const { queryClient, Wrapper } = createWrapper();
    render(<RelayPromptAbCard wsId="ws-1" />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(
        screen.getByTestId("relay-ab-milestone-existing-1"),
      ).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId("relay-ab-input-label"), {
      target: { value: "Unsaved checkpoint" },
    });
    fireEvent.click(screen.getByTestId("relay-ab-submit"));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("network down");
    });
    expect(
      screen.getByTestId("relay-ab-milestone-existing-1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("relay-ab-input-label"),
    ).toHaveValue("Unsaved checkpoint");
    const cached = queryClient.getQueryData<Workspace[]>(workspaceKeys.list());
    expect(cached?.[0]?.settings.relay_ab_milestones).toHaveLength(1);
  });

  it("blocks adding a checkpoint while a delete request is in flight", async () => {
    mockListWorkspaces.mockResolvedValue([
      makeWorkspace({
        settings: {
          relay_guardrails: { max_cost_usd: 5 },
          relay_ab_milestones: [
            {
              id: "existing-1",
              label: "Existing checkpoint",
              note: "",
              kind: "prompt",
              timestamp: "2026-12-10T00:00:00Z",
            },
          ],
        },
      }),
    ]);

    let resolveDelete!: (ws: Workspace) => void;
    mockUpdateWorkspace.mockImplementationOnce(
      () =>
        new Promise<Workspace>((resolve) => {
          resolveDelete = resolve;
        }),
    );

    const { Wrapper } = createWrapper();
    render(<RelayPromptAbCard wsId="ws-1" />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(
        screen.getByTestId("relay-ab-milestone-existing-1"),
      ).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId("relay-ab-input-label"), {
      target: { value: "Queued checkpoint" },
    });
    const submitBtn = screen.getByTestId("relay-ab-submit");
    expect(submitBtn).toBeEnabled();

    fireEvent.click(screen.getByTestId("relay-ab-delete-existing-1"));
    expect(mockUpdateWorkspace).toHaveBeenCalledTimes(1);
    expect(submitBtn).toBeDisabled();

    // Direct form submit must also be ignored while delete is still pending
    fireEvent.submit(screen.getByTestId("relay-ab-form"));
    expect(mockUpdateWorkspace).toHaveBeenCalledTimes(1);

    resolveDelete(
      makeWorkspace({
        settings: {
          relay_guardrails: { max_cost_usd: 5 },
          relay_ab_milestones: [],
        },
      }),
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("relay-ab-milestone-existing-1"),
      ).not.toBeInTheDocument();
    });
    expect(submitBtn).toBeEnabled();
  });
});
