import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelayDelivery, RelayRun } from "@multica/core/types";
import { IssueRelayDetails } from "./issue-relay-details";
import { IssueRelayPanel } from "./issue-relay-panel";

const { toastMock, i18nState } = vi.hoisted(() => ({
  toastMock: { success: vi.fn(), error: vi.fn() },
  i18nState: { language: "en" },
}));

vi.mock("sonner", () => ({ toast: toastMock }));

vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => <span /> }));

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
  usePauseIssueRelay: () => ({
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue(undefined),
  }),
  useResumeIssueRelay: () => ({
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue(undefined),
  }),
  useResolveIssueRelayDecision: () => ({
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue(undefined),
  }),
  useUpdateIssueRelayDelivery: () => ({
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue(undefined),
  }),
  useDispatchIssueRelayDualReview: () => ({
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue(undefined),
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
    useLocale: () => i18nState.language,
    useT: () => ({
      i18n: { language: i18nState.language },
      t: (selector: (r: unknown) => string, params?: Record<string, string | number>) => {
        const root = i18nState.language.toLowerCase().startsWith("zh") ? zhRoot : enRoot;
        const template = selector(root);
        if (typeof template !== "string") return "Translated";
        if (!params) return template;
        return template.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params[key] ?? ""));
      },
    }),
  };
});

function makeDelivery(overrides: Partial<RelayDelivery> = {}): RelayDelivery {
  return {
    status: "pending_review",
    commit_sha: "abc123def4567890",
    branch: "selfdev/r2-analytics-and-workbench",
    diff_stat: "/Users/alice/repo/packages/views/a.tsx | 4 ++--\n1 file changed, 2 insertions(+), 2 deletions(-)",
    dirty_files: ["M /Users/alice/repo/notes.md", "?? /home/bob/scratch.txt"],
    test_summary: "Focused tests passed in /Users/alice/repo",
    note: null,
    delivered_by_user_id: null,
    delivered_at: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "coder-1",
    reviewer_agent_id: "reviewer-1",
    lead_agent_id: null,
    stage: "approved",
    round: 2,
    max_context_rounds: 8,
    max_total_rounds: 10,
    focused_test_cmd: "pnpm vitest run focused",
    full_test_cmd: "pnpm vitest run full",
    active_task_id: null,
    pending_handoff_note: null,
    last_summary: "Approved after fixing /Users/alice/repo/edge.ts",
    blocked_reason: null,
    paused_from_stage: null,
    revision: 3,
    created_by_user_id: "user-1",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T01:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: makeDelivery(),
    ...overrides,
  };
}

const MULTI_FILE_DIFF = [
  "diff --git a//Users/alice/repo/src/alpha.ts b//Users/alice/repo/src/alpha.ts",
  "--- a//Users/alice/repo/src/alpha.ts",
  "+++ b//Users/alice/repo/src/alpha.ts",
  "@@ -1,2 +1,3 @@",
  " const base = 1;",
  "+const url = \"/api/v1/relays\";",
  "-const old = 0;",
  "diff --git a/src/nested/beta.tsx b/src/nested/beta.tsx",
  "--- a/src/nested/beta.tsx",
  "+++ b/src/nested/beta.tsx",
  "@@ -10,1 +10,2 @@",
  " export function Beta() {",
  "+  return null;",
].join("\n");

const SINGLE_FILE_DIFF = [
  "diff --git a/src/only.ts b/src/only.ts",
  "--- a/src/only.ts",
  "+++ b/src/only.ts",
  "@@ -1,1 +1,1 @@",
  "-export const v = 1;",
  "+export const v = 2;",
].join("\n");

beforeEach(() => {
  i18nState.language = "en";
  toastMock.success.mockClear();
  toastMock.error.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("IssueRelayDetails delivery summary & diff jump", () => {
  it("does not render delivery summary when run.delivery is null", () => {
    render(<IssueRelayDetails run={makeRun({ delivery: null })} agents={[]} runtimes={[]} tasks={[]} />);
    expect(screen.queryByTestId("relay-details-delivery")).not.toBeInTheDocument();
  });

  it("copies a sanitized markdown delivery summary and shows success toast", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(<IssueRelayDetails run={makeRun()} agents={[]} runtimes={[]} tasks={[]} />);

    expect(screen.getByTestId("relay-details-delivery")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("relay-delivery-copy-summary"));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).toContain("selfdev/r2-analytics-and-workbench");
    expect(copied).toContain("abc123def4567890");
    expect(copied).toContain("pending_review");
    expect(copied).toContain("approved");
    expect(copied).toContain("repo/packages/views/a.tsx | 4 ++--");
    expect(copied).toContain("pnpm vitest run focused");
    expect(copied).toContain("pnpm vitest run full");
    expect(copied).toContain("Focused tests passed in repo");
    expect(copied).toContain("Approved after fixing repo/edge.ts");
    expect(copied).toContain("M repo/notes.md");
    expect(copied).toContain("?? scratch.txt");
    expect(copied).not.toContain("/Users/alice/");
    expect(copied).not.toContain("/home/bob/");
    expect(toastMock.success).toHaveBeenCalledWith("Delivery summary copied");
  });

  it("logs and shows an error toast when copying delivery summary fails", async () => {
    const err = new Error("clipboard denied");
    const writeText = vi.fn().mockRejectedValue(err);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(<IssueRelayDetails run={makeRun()} agents={[]} runtimes={[]} tasks={[]} />);
    fireEvent.click(screen.getByTestId("relay-delivery-copy-summary"));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith("Could not copy the delivery summary"));
    expect(consoleSpy).toHaveBeenCalledWith("copy delivery summary failed", err);
  });

  it("hides the diff file-jump bar for a single-file diff", () => {
    render(
      <IssueRelayDetails
        run={makeRun({ delivery: makeDelivery({ diff_preview: SINGLE_FILE_DIFF }) })}
        agents={[]}
        runtimes={[]}
        tasks={[]}
      />,
    );

    const toggle = screen.getByTestId("relay-delivery-diff-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("relay-diff-file-jump")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelectorAll("[data-diff-file-section]")).toHaveLength(1);
  });

  it("renders a fallback single section without jump bar when diff has no git headers", () => {
    const fallbackDiff = "@@ -1,1 +1,1 @@\n-old\n+new";
    render(
      <IssueRelayDetails
        run={makeRun({ delivery: makeDelivery({ diff_preview: fallbackDiff }) })}
        agents={[]}
        runtimes={[]}
        tasks={[]}
      />,
    );

    expect(screen.queryByTestId("relay-diff-file-jump")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("relay-delivery-diff-toggle"));
    const sections = document.querySelectorAll("[data-diff-file-section]");
    expect(sections).toHaveLength(1);
    expect(sections[0]).toHaveTextContent("+new");
    expect(sections[0]).toHaveTextContent("-old");
  });

  it("auto-expands, highlights, and scrolls to the selected file when jumping from collapsed state", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      value: scrollIntoView,
      configurable: true,
    });

    render(
      <IssueRelayDetails
        run={makeRun({ delivery: makeDelivery({ diff_preview: MULTI_FILE_DIFF }) })}
        agents={[]}
        runtimes={[]}
        tasks={[]}
      />,
    );

    const toggle = screen.getByTestId("relay-delivery-diff-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    const jumpBar = screen.getByTestId("relay-diff-file-jump");
    const buttons = within(jumpBar).getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveTextContent("alpha.ts");
    expect(buttons[0]).toHaveAttribute("title", "repo/src/alpha.ts");
    expect(buttons[1]).toHaveTextContent("beta.tsx");
    expect(buttons[1]).toHaveAttribute("title", "src/nested/beta.tsx");

    fireEvent.click(buttons[1]!);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(buttons[1]).toHaveAttribute("aria-pressed", "true");
    expect(buttons[0]).toHaveAttribute("aria-pressed", "false");

    const sections = document.querySelectorAll("[data-diff-file-section]");
    expect(sections).toHaveLength(2);
    expect(sections[0]).not.toHaveAttribute("data-active");
    expect(sections[1]).toHaveAttribute("data-active", "true");
    // Code body retains API path literals while header lines are sanitized.
    expect(sections[0]).toHaveTextContent('/api/v1/relays');
    expect(sections[0]).not.toHaveTextContent("/Users/alice/");

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" }));
  });

  it("renders Chinese copy when i18n language is zh", () => {
    i18nState.language = "zh-Hans";
    render(
      <IssueRelayDetails
        run={makeRun({ delivery: makeDelivery({ diff_preview: SINGLE_FILE_DIFF }) })}
        agents={[]}
        runtimes={[]}
        tasks={[]}
      />,
    );

    expect(screen.getByTestId("relay-delivery-copy-summary")).toHaveTextContent("复制交付摘要");
    expect(screen.getByTestId("relay-delivery-diff-toggle")).toHaveTextContent("展开 Unified Diff");
  });
});

describe("IssueRelayPanel delivered summary expand & quick copy", () => {
  it("expands DeliverySummary and diff jump bar from a collapsed delivered run while keeping badge and note visible", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const run = makeRun({
      stage: "approved",
      delivery: makeDelivery({
        status: "delivered",
        delivered_by_user_id: "user-1",
        delivered_at: "2026-12-25T02:00:00Z",
        note: "Shipped cleanly",
        diff_preview: MULTI_FILE_DIFF,
      }),
    });

    render(
      <IssueRelayPanel
        issueId="issue-1"
        run={run}
        decisions={[]}
        agents={[]}
        runtimes={[]}
      />,
    );

    const card = screen.getByTestId("relay-delivery-card");
    expect(document.querySelector("[data-relay-details]")).toBeNull();
    expect(within(card).getByText("Delivered")).toBeInTheDocument();
    expect(within(card).getByTestId("relay-delivery-note")).toHaveTextContent("Shipped cleanly");

    const expandBtn = within(card).getByTestId("relay-delivered-expand");
    expect(expandBtn).toBeInTheDocument();
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    expect(expandBtn).toHaveTextContent("View Delivery & Diff");
    expect(screen.queryByTestId("relay-delivery-copy-summary")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-diff-file-jump")).not.toBeInTheDocument();

    // Quick copy from the compact header bar works even before expanding.
    fireEvent.click(within(card).getByTestId("relay-delivered-copy-summary"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const headerCopied = writeText.mock.calls[0]![0] as string;
    expect(headerCopied).toContain("selfdev/r2-analytics-and-workbench");
    expect(headerCopied).toContain("abc123def4567890");
    expect(headerCopied).not.toContain("/Users/alice/");
    expect(headerCopied).not.toContain("/home/bob/");
    expect(toastMock.success).toHaveBeenCalledWith("Delivery summary copied");

    // Expand full DeliverySummary directly from the delivered card.
    fireEvent.click(expandBtn);
    expect(expandBtn).toHaveAttribute("aria-expanded", "true");
    expect(expandBtn).toHaveTextContent("Hide Delivery & Diff");
    expect(within(card).getByText("Delivered")).toBeInTheDocument();
    expect(within(card).getByTestId("relay-delivery-note")).toHaveTextContent("Shipped cleanly");
    expect(screen.getAllByTestId("relay-delivery-copy-summary")).toHaveLength(1);
    expect(screen.getByTestId("relay-diff-file-jump")).toBeInTheDocument();
    expect(screen.getByTestId("relay-delivery-diff-toggle")).toBeInTheDocument();

    // Expanded DeliverySummary copy button also copies sanitized markdown.
    fireEvent.click(screen.getByTestId("relay-delivery-copy-summary"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText.mock.calls[1]![0]).toBe(headerCopied);
  });

  it("renders Chinese copy for delivered expand and quick-copy controls", () => {
    i18nState.language = "zh-Hans";
    const run = makeRun({
      stage: "approved",
      delivery: makeDelivery({
        status: "delivered",
        delivered_by_user_id: "user-1",
        delivered_at: "2026-12-25T02:00:00Z",
        diff_preview: MULTI_FILE_DIFF,
      }),
    });

    render(
      <IssueRelayPanel
        issueId="issue-1"
        run={run}
        decisions={[]}
        agents={[]}
        runtimes={[]}
      />,
    );

    const expandBtn = screen.getByTestId("relay-delivered-expand");
    expect(expandBtn).toHaveTextContent("展开交付与 Diff");
    expect(screen.getByTestId("relay-delivered-copy-summary")).toHaveTextContent("复制交付摘要");
    fireEvent.click(expandBtn);
    expect(expandBtn).toHaveTextContent("收起交付与 Diff");
  });
});
