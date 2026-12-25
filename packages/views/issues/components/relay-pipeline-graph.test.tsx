import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRelaySummary } from "@multica/core/types";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { buildRelayPipelineLayout, RelayPipelineGraph } from "./relay-pipeline-graph";

let mockLanguage: string | undefined;

afterEach(() => {
  mockLanguage = undefined;
});

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({ issueDetail: (id: string) => `/acme/issues/${id}` }),
}));

vi.mock("../../i18n", () => ({
  useT: () => ({
    t: (selector: (dict: Record<string, unknown>) => unknown, vars?: Record<string, unknown>) => {
      const text = String(selector);
      if (vars && "round" in vars && "total" in vars) {
        return `R${vars.round}/${vars.total}`;
      }
      if (vars && "index" in vars) {
        return `Stage ${vars.index}`;
      }
      if (vars && "count" in vars) {
        return `count:${vars.count}`;
      }
      return text;
    },
    ...(mockLanguage ? { i18n: { language: mockLanguage } } : {}),
  }),
}));

vi.mock("../../navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../navigation")>()),
  AppLink: ({ children, href, className }: { children: ReactNode; href: string; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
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

function makeRelay(overrides: Partial<WorkspaceRelaySummary>): WorkspaceRelaySummary {
  const id = overrides.issue_id ?? "issue-1";
  return {
    id: `run-${id}`,
    issue_id: id,
    coder_agent_id: "agent-1",
    reviewer_agent_id: "agent-2",
    lead_agent_id: null,
    stage: "coding",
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
    updated_at: "2026-12-24T00:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    issue_identifier: `AGEN-${id}`,
    issue_title: `Relay ${id}`,
    issue_status: "in_progress",
    pending_b2_count: 0,
    pending_b2_decision: null,
    b1_decisions: [],
    blocked_by_issue_ids: [],
    ...overrides,
  };
}

function wrap(children: ReactNode) {
  return <NavigationProvider value={navigation}>{children}</NavigationProvider>;
}

describe("buildRelayPipelineLayout", () => {
  it("layers a diamond DAG by longest path and separates standalone relays", () => {
    const a = makeRelay({ issue_id: "a", issue_identifier: "AGEN-1", stage: "approved" });
    const b = makeRelay({ issue_id: "b", issue_identifier: "AGEN-2", blocked_by_issue_ids: ["a"] });
    const c = makeRelay({ issue_id: "c", issue_identifier: "AGEN-3", stage: "b2_blocked", pending_b2_count: 1, blocked_by_issue_ids: ["a"] });
    const d = makeRelay({ issue_id: "d", issue_identifier: "AGEN-4", stage: "queued_dependency", blocked_by_issue_ids: ["b", "c", "a"] });
    const solo = makeRelay({ issue_id: "solo", issue_identifier: "AGEN-9", blocked_by_issue_ids: ["external-missing"] });

    const layout = buildRelayPipelineLayout([d, solo, b, c, a]);

    expect(layout.columns.map((col) => col.map((r) => r.issue_id))).toEqual([
      ["a"],
      ["c", "b"], // B2-blocked sorts first within its stage column
      ["d"],
    ]);
    expect(layout.standalone.map((r) => r.issue_id)).toEqual(["solo"]);
    expect(layout.edges).toHaveLength(5);
    expect(layout.cyclicIssueIds.size).toBe(0);
  });

  it("defends against self-loops and duplicate blocker IDs", () => {
    const a = makeRelay({ issue_id: "a", issue_identifier: "AGEN-1", blocked_by_issue_ids: ["a", "a"] });
    const b = makeRelay({ issue_id: "b", issue_identifier: "AGEN-2", blocked_by_issue_ids: ["a", "a", "b"] });

    const layout = buildRelayPipelineLayout([a, b]);

    expect(layout.edges).toHaveLength(1);
    expect(layout.columns.map((col) => col.map((r) => r.issue_id))).toEqual([["a"], ["b"]]);
    expect(layout.cyclicIssueIds.size).toBe(0);
  });

  it("handles pure cycles and feeder+cycle graphs without dropping nodes", () => {
    const x = makeRelay({ issue_id: "x", issue_identifier: "AGEN-1", blocked_by_issue_ids: ["y"] });
    const y = makeRelay({ issue_id: "y", issue_identifier: "AGEN-2", blocked_by_issue_ids: ["x"] });
    const pureCycle = buildRelayPipelineLayout([x, y]);

    expect(pureCycle.columns.map((col) => col.map((r) => r.issue_id))).toEqual([["x", "y"]]);
    expect([...pureCycle.cyclicIssueIds].sort()).toEqual(["x", "y"]);

    const root = makeRelay({ issue_id: "r", issue_identifier: "AGEN-0" });
    const m = makeRelay({ issue_id: "m", issue_identifier: "AGEN-3", blocked_by_issue_ids: ["r", "n"] });
    const n = makeRelay({ issue_id: "n", issue_identifier: "AGEN-4", blocked_by_issue_ids: ["m"] });
    const mixed = buildRelayPipelineLayout([root, m, n]);

    expect(mixed.columns.map((col) => col.map((r) => r.issue_id))).toEqual([["r"], ["m", "n"]]);
    expect([...mixed.cyclicIssueIds].sort()).toEqual(["m", "n"]);
  });

  it("places all relays in standalone when there are no inter-relay dependencies", () => {
    const a = makeRelay({ issue_id: "a", issue_identifier: "AGEN-10" });
    const b = makeRelay({ issue_id: "b", issue_identifier: "AGEN-2" });

    const layout = buildRelayPipelineLayout([a, b]);

    expect(layout.columns).toEqual([]);
    expect(layout.standalone.map((r) => r.issue_id)).toEqual(["b", "a"]);
  });
});

describe("RelayPipelineGraph", () => {
  it("renders columns, links, round badges, active pulse, B2 highlight, and standalone section", () => {
    const a = makeRelay({
      issue_id: "a",
      issue_identifier: "AGEN-11",
      issue_title: "Bridge watch/rebind",
      stage: "approved",
      round: 3,
    });
    const b = makeRelay({
      issue_id: "b",
      issue_identifier: "AGEN-12",
      issue_title: "Pipeline DAG view",
      stage: "coding",
      round: 1,
      blocked_by_issue_ids: ["a"],
    });
    const c = makeRelay({
      issue_id: "c",
      issue_identifier: "AGEN-13",
      issue_title: "Contract decision",
      stage: "b2_blocked",
      round: 4,
      pending_b2_count: 1,
      blocked_by_issue_ids: ["b"],
    });
    const solo = makeRelay({
      issue_id: "solo",
      issue_identifier: "AGEN-99",
      issue_title: "Unrelated cleanup",
      stage: "paused",
      round: 2,
    });

    render(wrap(<RelayPipelineGraph relays={[a, b, c, solo]} />));

    expect(screen.getByTestId("relay-pipeline-column-0")).toContainElement(
      screen.getByTestId("relay-pipeline-node-a"),
    );
    expect(screen.getByTestId("relay-pipeline-column-1")).toContainElement(
      screen.getByTestId("relay-pipeline-node-b"),
    );
    expect(screen.getByTestId("relay-pipeline-column-2")).toContainElement(
      screen.getByTestId("relay-pipeline-node-c"),
    );

    const nodeB = screen.getByTestId("relay-pipeline-node-b");
    expect(within(nodeB).getByRole("link", { name: "AGEN-12" })).toHaveAttribute(
      "href",
      "/acme/issues/AGEN-12",
    );
    expect(within(nodeB).getByTestId("relay-pipeline-round")).toHaveTextContent("R1/10");
    expect(within(nodeB).getByTestId("issue-relay-badge")).toHaveAttribute("data-relay-stage", "coding");
    expect(within(nodeB).getByTestId("relay-pipeline-active-pulse")).toBeTruthy();
    expect(screen.getByTestId("relay-pipeline-upstream-b")).toHaveTextContent("AGEN-11");
    expect(screen.getByTestId("relay-pipeline-downstream-b")).toHaveTextContent("AGEN-13");

    const nodeA = screen.getByTestId("relay-pipeline-node-a");
    expect(within(nodeA).queryByTestId("relay-pipeline-active-pulse")).toBeNull();
    expect(within(nodeA).getByTestId("relay-pipeline-round")).toHaveTextContent("R3/10");

    const nodeC = screen.getByTestId("relay-pipeline-node-c");
    expect(nodeC).toHaveAttribute("data-b2-blocked", "true");
    expect(within(nodeC).getByTestId("relay-pipeline-b2-alert")).toBeTruthy();

    expect(screen.getByTestId("relay-pipeline-standalone-section")).toContainElement(
      screen.getByTestId("relay-pipeline-node-solo"),
    );
  });

  it("renders a cycle banner and node badge when dependencies cycle", () => {
    const x = makeRelay({ issue_id: "x", issue_identifier: "AGEN-1", blocked_by_issue_ids: ["y"] });
    const y = makeRelay({ issue_id: "y", issue_identifier: "AGEN-2", blocked_by_issue_ids: ["x"] });

    render(wrap(<RelayPipelineGraph relays={[x, y]} />));

    expect(screen.getByTestId("relay-pipeline-cycle-banner")).toBeTruthy();
    expect(within(screen.getByTestId("relay-pipeline-node-x")).getByTestId("relay-pipeline-cycle-warning")).toBeTruthy();
    expect(within(screen.getByTestId("relay-pipeline-node-y")).getByTestId("relay-pipeline-cycle-warning")).toBeTruthy();
  });

  it("renders the empty state when there are no relays", () => {
    render(wrap(<RelayPipelineGraph relays={[]} />));
    expect(screen.getByTestId("relay-pipeline-empty")).toBeTruthy();
  });

  it("defaults to All mode with accurate Active, Queued, and Done stage counts", () => {
    const done = makeRelay({
      issue_id: "done",
      issue_identifier: "AGEN-1",
      stage: "approved",
      delivery: {
        status: "delivered",
        commit_sha: "abc1234",
        branch: "main",
        diff_stat: "1 file changed",
        dirty_files: [],
        test_summary: "ok",
        note: null,
        delivered_by_user_id: "user-1",
        delivered_at: "2026-12-24T01:00:00Z",
      },
    });
    const pendingReview = makeRelay({
      issue_id: "pending-review",
      issue_identifier: "AGEN-2",
      stage: "approved",
      delivery: {
        status: "pending_review",
        commit_sha: "def5678",
        branch: "main",
        diff_stat: "1 file changed",
        dirty_files: [],
        test_summary: "ok",
        note: null,
        delivered_by_user_id: null,
        delivered_at: null,
      },
    });
    const coding = makeRelay({
      issue_id: "coding",
      issue_identifier: "AGEN-3",
      stage: "coding",
    });
    const b2 = makeRelay({
      issue_id: "b2",
      issue_identifier: "AGEN-4",
      stage: "b2_blocked",
      pending_b2_count: 1,
    });
    const queuedWithB2 = makeRelay({
      issue_id: "queued-b2",
      issue_identifier: "AGEN-5",
      stage: "queued_dependency",
      pending_b2_count: 1,
    });
    const queued = makeRelay({
      issue_id: "queued",
      issue_identifier: "AGEN-6",
      stage: "queued_dependency",
    });

    render(
      wrap(
        <RelayPipelineGraph
          relays={[done, pendingReview, coding, b2, queuedWithB2, queued]}
        />,
      ),
    );

    const toggle = screen.getByTestId("relay-pipeline-filter-toggle");
    expect(screen.getByRole("group", { name: "Filter pipeline nodes" })).toBe(toggle);
    expect(within(toggle).getByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(toggle).getByRole("button", { name: "Active Only" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByTestId("relay-pipeline-stage-counts")).toHaveTextContent(
      "Active 3 · Queued 1 · Done 1",
    );

    for (const id of ["done", "pending-review", "coding", "b2", "queued-b2", "queued"]) {
      expect(screen.getByTestId(`relay-pipeline-node-${id}`)).toBeTruthy();
    }
  });

  it("filters to incomplete relays while keeping direct completed prerequisites as context-only", () => {
    const ancestor = makeRelay({
      issue_id: "ancestor",
      issue_identifier: "AGEN-1",
      stage: "approved",
    });
    const directPrereq = makeRelay({
      issue_id: "direct-prereq",
      issue_identifier: "AGEN-2",
      stage: "approved",
      blocked_by_issue_ids: ["ancestor"],
    });
    const standaloneDone = makeRelay({
      issue_id: "solo-done",
      issue_identifier: "AGEN-3",
      stage: "approved",
      blocked_by_issue_ids: ["solo-done"],
    });
    const coding = makeRelay({
      issue_id: "coding",
      issue_identifier: "AGEN-4",
      stage: "coding",
      blocked_by_issue_ids: ["direct-prereq"],
    });
    const queued = makeRelay({
      issue_id: "queued",
      issue_identifier: "AGEN-5",
      stage: "queued_dependency",
      blocked_by_issue_ids: ["coding"],
    });
    const b2 = makeRelay({
      issue_id: "b2",
      issue_identifier: "AGEN-6",
      stage: "b2_blocked",
      pending_b2_count: 1,
    });
    const pendingReview = makeRelay({
      issue_id: "pending-review",
      issue_identifier: "AGEN-7",
      stage: "approved",
      delivery: {
        status: "pending_review",
        commit_sha: "abc9999",
        branch: "main",
        diff_stat: "2 files changed",
        dirty_files: [],
        test_summary: "ok",
        note: null,
        delivered_by_user_id: null,
        delivered_at: null,
      },
    });

    render(
      wrap(
        <RelayPipelineGraph
          relays={[
            ancestor,
            directPrereq,
            standaloneDone,
            coding,
            queued,
            b2,
            pendingReview,
          ]}
        />,
      ),
    );

    fireEvent.click(screen.getByTestId("relay-pipeline-filter-active"));

    expect(screen.getByTestId("relay-pipeline-filter-active")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Stage counts still reflect the full relay list.
    expect(screen.getByTestId("relay-pipeline-stage-counts")).toHaveTextContent(
      "Active 2 · Queued 1 · Done 3",
    );

    // Completed ancestor without direct incomplete downstream and standalone completed node are hidden.
    expect(screen.queryByTestId("relay-pipeline-node-ancestor")).toBeNull();
    expect(screen.queryByTestId("relay-pipeline-node-solo-done")).toBeNull();

    // Direct completed prerequisite stays visible as context-only.
    const prereqNode = screen.getByTestId("relay-pipeline-node-direct-prereq");
    expect(prereqNode).toHaveAttribute("data-context-only", "true");
    expect(prereqNode.className).toContain("border-dashed");
    expect(prereqNode.className).toContain("opacity-65");

    // All incomplete nodes remain visible and non-context.
    for (const id of ["coding", "queued", "b2", "pending-review"]) {
      expect(screen.getByTestId(`relay-pipeline-node-${id}`)).toHaveAttribute(
        "data-context-only",
        "false",
      );
    }

    // Filtered DAG layers directPrereq -> coding -> queued.
    expect(screen.getByTestId("relay-pipeline-column-0")).toContainElement(prereqNode);
    expect(screen.getByTestId("relay-pipeline-column-1")).toContainElement(
      screen.getByTestId("relay-pipeline-node-coding"),
    );
    expect(screen.getByTestId("relay-pipeline-column-2")).toContainElement(
      screen.getByTestId("relay-pipeline-node-queued"),
    );
  });

  it("shows an empty state when all relays are done in Active Only mode and restores them on Show all", () => {
    const a = makeRelay({ issue_id: "a", issue_identifier: "AGEN-1", stage: "approved" });
    const b = makeRelay({
      issue_id: "b",
      issue_identifier: "AGEN-2",
      stage: "approved",
      blocked_by_issue_ids: ["a"],
    });

    render(wrap(<RelayPipelineGraph relays={[a, b]} />));

    fireEvent.click(screen.getByTestId("relay-pipeline-filter-active"));

    expect(screen.getByTestId("relay-pipeline-stage-counts")).toHaveTextContent(
      "Active 0 · Queued 0 · Done 2",
    );
    expect(screen.getByTestId("relay-pipeline-filter-toggle")).toBeTruthy();
    expect(screen.getByTestId("relay-pipeline-active-empty")).toBeTruthy();
    expect(screen.queryByTestId("relay-pipeline-dag-section")).toBeNull();
    expect(screen.queryByTestId("relay-pipeline-standalone-section")).toBeNull();

    fireEvent.click(screen.getByTestId("relay-pipeline-show-all"));

    expect(screen.queryByTestId("relay-pipeline-active-empty")).toBeNull();
    expect(screen.getByTestId("relay-pipeline-filter-all")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("relay-pipeline-node-a")).toBeTruthy();
    expect(screen.getByTestId("relay-pipeline-node-b")).toBeTruthy();
  });

  it("renders Chinese labels when i18n language starts with zh", () => {
    mockLanguage = "zh-CN";
    const done = makeRelay({ issue_id: "done", issue_identifier: "AGEN-1", stage: "approved" });

    render(wrap(<RelayPipelineGraph relays={[done]} />));

    expect(screen.getByTestId("relay-pipeline-stage-counts")).toHaveTextContent(
      "活跃 0 · 排队 0 · 已完成 1",
    );
    expect(screen.getByRole("group", { name: "筛选流水线节点" })).toBe(
      screen.getByTestId("relay-pipeline-filter-toggle"),
    );
    expect(screen.getByRole("button", { name: "全部" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "仅看未完成" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("relay-pipeline-filter-active"));
    expect(screen.getByTestId("relay-pipeline-active-empty")).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看全部" })).toBeTruthy();
  });
});
