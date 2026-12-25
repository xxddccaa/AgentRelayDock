import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import type { Agent, Issue, Project } from "@multica/core/types";
import {
  buildUpstreamPortBrief,
  isSafeExternalUrl,
  parseUpstreamAuditReport,
  RelayUpstreamAuditDialog,
  SAMPLE_UPSTREAM_AUDIT_REPORT,
  UPSTREAM_AUDIT_CLI_COMMAND,
} from "./relay-upstream-audit-dialog";

const mockLocale = vi.hoisted(() => ({ current: "en" }));
const copyTextMock = vi.hoisted(() => vi.fn(async () => true));
const apiMocks = vi.hoisted(() => ({
  createIssue: vi.fn(),
}));

vi.mock("@multica/ui/lib/clipboard", () => ({
  copyText: copyTextMock,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock("../../i18n", () => ({
  useLocale: () => mockLocale.current,
  useT: () => ({
    i18n: { language: mockLocale.current },
    t: () => "Translated",
  }),
}));

function makeManager(overrides: Partial<Agent> = {}): Agent {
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
    title: "AgentRelayDock-SelfDev-UI",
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
    id: "issue-port-1",
    identifier: "AGEN-301",
    title: "[Upstream Port a1b2c3d] fix(security): redact tokens",
    description: "",
    status: "todo",
    priority: "none",
    assignee_type: "agent",
    assignee_id: "agent-mgr-1",
    labels: [],
    properties: {},
    created_at: "2026-12-25T11:00:00Z",
    updated_at: "2026-12-25T11:00:00Z",
    ...overrides,
  } as unknown as Issue;
}

beforeEach(() => {
  mockLocale.current = "en";
  copyTextMock.mockReset().mockResolvedValue(true);
  apiMocks.createIssue.mockReset().mockResolvedValue(makeIssue());
  setApiInstance(apiMocks as unknown as ApiClient);
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("parseUpstreamAuditReport", () => {
  it("rejects empty text, invalid JSON, and objects missing candidates array", () => {
    expect(parseUpstreamAuditReport("   ")).toEqual({
      ok: false,
      error: "empty",
    });
    expect(parseUpstreamAuditReport("{not json")).toEqual({
      ok: false,
      error: "invalid_json",
    });
    expect(parseUpstreamAuditReport("[]")).toEqual({
      ok: false,
      error: "invalid_schema",
    });
    expect(parseUpstreamAuditReport(JSON.stringify({ repo: "a/b" }))).toEqual({
      ok: false,
      error: "invalid_schema",
    });
  });

  it("tolerates missing optional fields and computes safe summary defaults", () => {
    const result = parseUpstreamAuditReport(
      JSON.stringify({
        candidates: [
          {
            sha: "1234567890abcdef",
            subject: "fix(daemon): handle EOF cleanly",
            categories: ["daemon"],
            score: 50,
            reasons: ["matched:daemon"],
          },
        ],
        filtered: [
          {
            sha: "abcdef1234567890",
            subject: "feat(billing): stripe webhook",
            status: "excluded",
            reason: "excluded:billing",
          },
        ],
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.report.repo).toBe("multica-ai/multica");
    expect(result.report.source).toBe("pasted-json");
    expect(result.report.generated_at).toBeUndefined();
    expect(result.report.total_inspected).toBe(2);
    expect(result.report.summary).toEqual({
      candidates: 1,
      already_ported: 0,
      excluded: 1,
      skipped: 0,
      by_category: {
        security: 0,
        bugfix: 0,
        daemon: 1,
        perf: 0,
      },
    });
    expect(result.report.candidates[0]).toMatchObject({
      short_sha: "1234567",
      author: "",
      files: [],
      status: "candidate",
      category: "daemon",
      priority: "P1",
      url: "",
    });
  });

  it("keeps SAMPLE_UPSTREAM_AUDIT_REPORT valid across all categories and priorities", () => {
    const result = parseUpstreamAuditReport(
      JSON.stringify(SAMPLE_UPSTREAM_AUDIT_REPORT),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const categories = new Set(
      result.report.candidates.flatMap((item) => item.categories),
    );
    const priorities = new Set(
      result.report.candidates.map((item) => item.priority),
    );
    expect(categories).toEqual(new Set(["security", "bugfix", "daemon", "perf"]));
    expect(priorities).toEqual(new Set(["P0", "P1", "P2"]));
  });
});

describe("buildUpstreamPortBrief & isSafeExternalUrl", () => {
  it("allows only http and https external URLs", () => {
    expect(isSafeExternalUrl("https://github.com/multica-ai/multica/commit/abc")).toBe(
      true,
    );
    expect(isSafeExternalUrl("http://example.com/commit/abc")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("data:text/html,hi")).toBe(false);
    expect(isSafeExternalUrl("")).toBe(false);
  });

  it("builds a standard 6-section port brief with redlines and commit metadata", () => {
    const candidate = SAMPLE_UPSTREAM_AUDIT_REPORT.candidates[0];
    if (!candidate) throw new Error("Expected sample candidate");

    const brief = buildUpstreamPortBrief(candidate, "multica-ai/multica");

    expect(brief).toContain("## 1. 工作区与红线");
    expect(brief).toContain("## 2. File Map");
    expect(brief).toContain("## 3. 改动需求");
    expect(brief).toContain("## 4. 明确不做（Non-Goals）");
    expect(brief).toContain("## 5. 环境与执行约束");
    expect(brief).toContain("## 6. 测试与验收契约");
    expect(brief).toContain(candidate.sha);
    expect(brief).toContain(candidate.short_sha);
    expect(brief).toContain(candidate.url);
    expect(brief).toContain("security, bugfix");
    expect(brief).toContain("P0");
    expect(brief).toContain("115");
    expect(brief).toContain("matched:security");
    expect(brief).toContain("不抄袭商业化/云端逻辑");
    expect(brief).toContain("保持 AgentRelayDock 独立架构");
    expect(brief).toContain("补齐单测");
    expect(brief).toContain("server/pkg/agent/redact.go");

    const unsafeBrief = buildUpstreamPortBrief(
      { ...candidate, url: "javascript:alert(1)", files: [] },
      "multica-ai/multica",
    );
    expect(unsafeBrief).not.toContain("javascript:alert(1)");
  });
});

describe("RelayUpstreamAuditDialog", () => {
  it("shows overflow guards, validates invalid JSON, and parses valid pasted JSON", () => {
    render(
      <RelayUpstreamAuditDialog
        open
        onOpenChange={vi.fn()}
        wsId="ws-1"
        managerAgent={makeManager()}
        activeProjects={[makeProject()]}
      />,
    );

    const dialog = screen.getByTestId("relay-upstream-audit-dialog");
    expect(dialog.className).toContain("overflow-x-hidden");
    expect(dialog.className).toContain("min-w-0");

    fireEvent.change(screen.getByTestId("upstream-audit-json-input"), {
      target: { value: "{bad json" },
    });
    fireEvent.click(screen.getByTestId("upstream-audit-parse-btn"));
    expect(screen.getByTestId("upstream-audit-error")).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.getByTestId("upstream-audit-error")).toHaveTextContent(
      "Invalid JSON",
    );

    const payload = {
      repo: "multica-ai/multica",
      source: "file:fixture.json",
      total_inspected: 1,
      summary: {
        candidates: 1,
        already_ported: 0,
        excluded: 0,
        skipped: 0,
        by_category: { security: 0, bugfix: 1, daemon: 0, perf: 0 },
      },
      candidates: [
        {
          sha: "99887766554433221100",
          short_sha: "9988776",
          subject: "fix(core): prevent unsafe url link",
          date: "2026-12-24T00:00:00Z",
          url: "javascript:alert(1)",
          categories: ["bugfix"],
          priority: "P1",
          score: 60,
          reasons: ["matched:bugfix"],
        },
      ],
      filtered: [],
    };
    fireEvent.change(screen.getByTestId("upstream-audit-json-input"), {
      target: { value: JSON.stringify(payload) },
    });
    fireEvent.click(screen.getByTestId("upstream-audit-parse-btn"));

    expect(screen.queryByTestId("upstream-audit-error")).toBeNull();
    expect(screen.getByTestId("upstream-audit-card-9988776")).toBeInTheDocument();
    // Unsafe URLs must render as plain text, not an anchor tag.
    expect(screen.queryByTestId("upstream-audit-link-9988776")).toBeNull();
    expect(screen.getByTestId("upstream-audit-sha-9988776")).toHaveTextContent(
      "9988776",
    );
  });

  it("copies CLI command and reports clipboard result via toast", async () => {
    render(
      <RelayUpstreamAuditDialog
        open
        onOpenChange={vi.fn()}
        wsId="ws-1"
        managerAgent={makeManager()}
        activeProjects={[]}
      />,
    );

    fireEvent.click(screen.getByTestId("upstream-audit-copy-cli"));
    await waitFor(() => {
      expect(copyTextMock).toHaveBeenCalledWith(UPSTREAM_AUDIT_CLI_COMMAND);
      expect(toast.success).toHaveBeenCalledWith("Copied CLI command");
    });

    copyTextMock.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByTestId("upstream-audit-copy-cli"));
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to copy command. Please copy it manually.",
      );
    });
  });

  it("supports uploading a .json report file", async () => {
    render(
      <RelayUpstreamAuditDialog
        open
        onOpenChange={vi.fn()}
        wsId="ws-1"
        managerAgent={makeManager()}
        activeProjects={[]}
      />,
    );

    const file = new File(
      [JSON.stringify(SAMPLE_UPSTREAM_AUDIT_REPORT)],
      "upstream-audit.json",
      { type: "application/json" },
    );
    fireEvent.change(screen.getByTestId("upstream-audit-file-input"), {
      target: { files: [file] },
    });

    await waitFor(() => {
      expect(screen.getByTestId("upstream-audit-summary")).toBeInTheDocument();
    });
    expect(screen.getByTestId("upstream-audit-card-a1b2c3d")).toBeInTheDocument();
  });

  it("loads sample report and filters by category, priority, and keyword", () => {
    render(
      <RelayUpstreamAuditDialog
        open
        onOpenChange={vi.fn()}
        wsId="ws-1"
        managerAgent={makeManager()}
        activeProjects={[]}
      />,
    );

    fireEvent.click(screen.getByTestId("upstream-audit-load-sample"));
    expect(screen.getByTestId("upstream-audit-summary")).toHaveTextContent("12");
    expect(screen.getByTestId("upstream-audit-card-a1b2c3d")).toBeInTheDocument();
    expect(screen.getByTestId("upstream-audit-card-2c3b4a5")).toBeInTheDocument();
    expect(screen.getByTestId("upstream-audit-link-a1b2c3d")).toHaveAttribute(
      "href",
      SAMPLE_UPSTREAM_AUDIT_REPORT.candidates[0]?.url,
    );

    // Filter by category: security
    fireEvent.click(screen.getByTestId("upstream-audit-cat-security"));
    expect(screen.getByTestId("upstream-audit-card-a1b2c3d")).toBeInTheDocument();
    expect(screen.queryByTestId("upstream-audit-card-9f8e7d6")).toBeNull();
    expect(screen.queryByTestId("upstream-audit-card-2c3b4a5")).toBeNull();

    // Combine incompatible priority -> empty filtered state with reset button
    fireEvent.click(screen.getByTestId("upstream-audit-priority-P2"));
    expect(screen.getByTestId("upstream-audit-no-matches")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("upstream-audit-reset-filters"));
    expect(screen.getByTestId("upstream-audit-card-2c3b4a5")).toBeInTheDocument();

    // Filter by priority: P1
    fireEvent.click(screen.getByTestId("upstream-audit-priority-P1"));
    expect(screen.getByTestId("upstream-audit-card-9f8e7d6")).toBeInTheDocument();
    expect(screen.getByTestId("upstream-audit-card-4d5e6f7")).toBeInTheDocument();
    expect(screen.queryByTestId("upstream-audit-card-a1b2c3d")).toBeNull();

    // Narrow with search keyword matching short_sha
    fireEvent.change(screen.getByTestId("upstream-audit-search"), {
      target: { value: "4D5E6F7" },
    });
    expect(screen.getByTestId("upstream-audit-card-4d5e6f7")).toBeInTheDocument();
    expect(screen.queryByTestId("upstream-audit-card-9f8e7d6")).toBeNull();
  });

  it("dispatches a port brief to Manager AI with optional project, marks dispatched, and supports retry on failure", async () => {
    const user = userEvent.setup();
    const onDispatched = vi.fn();

    render(
      <RelayUpstreamAuditDialog
        open
        onOpenChange={vi.fn()}
        wsId="ws-1"
        managerAgent={makeManager()}
        activeProjects={[makeProject({ id: "proj-ui", title: "UI Sandbox" })]}
        onDispatched={onDispatched}
      />,
    );

    fireEvent.click(screen.getByTestId("upstream-audit-load-sample"));

    await user.click(screen.getByTestId("upstream-audit-project-select"));
    const option = await screen.findByRole("option", { name: "UI Sandbox" });
    await user.click(option);

    // First attempt fails -> error toast and button stays retryable.
    apiMocks.createIssue.mockRejectedValueOnce(new Error("boom"));
    const dispatchBtn = screen.getByTestId("upstream-audit-dispatch-a1b2c3d");
    fireEvent.click(dispatchBtn);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to dispatch port for a1b2c3d. Please try again.",
      );
    });
    expect(dispatchBtn).not.toBeDisabled();
    expect(onDispatched).not.toHaveBeenCalled();

    // Retry succeeds -> marked dispatched and disabled, callback + success toast fired.
    const created = makeIssue({ identifier: "AGEN-405" });
    apiMocks.createIssue.mockResolvedValueOnce(created);
    fireEvent.click(dispatchBtn);

    await waitFor(() => {
      expect(apiMocks.createIssue).toHaveBeenLastCalledWith({
        title:
          "[Upstream Port a1b2c3d] fix(security): redact bearer tokens from daemon stderr diagnostics",
        description: buildUpstreamPortBrief(
          SAMPLE_UPSTREAM_AUDIT_REPORT.candidates[0]!,
          SAMPLE_UPSTREAM_AUDIT_REPORT.repo,
        ),
        assignee_type: "agent",
        assignee_id: "agent-mgr-1",
        project_id: "proj-ui",
      });
      expect(dispatchBtn).toBeDisabled();
      expect(dispatchBtn).toHaveTextContent("Dispatched");
      expect(onDispatched).toHaveBeenCalledWith(
        created,
        SAMPLE_UPSTREAM_AUDIT_REPORT.candidates[0],
      );
      expect(toast.success).toHaveBeenCalledWith(
        "Dispatched port for a1b2c3d: AGEN-405",
      );
    });
  });

  it("disables dispatch buttons and shows warning when no active manager exists", () => {
    mockLocale.current = "zh-Hans";
    render(
      <RelayUpstreamAuditDialog
        open
        onOpenChange={vi.fn()}
        wsId="ws-1"
        managerAgent={null}
        activeProjects={[]}
      />,
    );

    expect(screen.getByTestId("upstream-audit-no-manager")).toHaveTextContent(
      "未配置活跃管理 AI",
    );
    fireEvent.click(screen.getByTestId("upstream-audit-load-sample"));
    expect(screen.getByTestId("upstream-audit-dispatch-a1b2c3d")).toBeDisabled();
    expect(screen.getByTestId("upstream-audit-dispatch-a1b2c3d")).toHaveTextContent(
      "派给管理 AI 移植",
    );
  });
});
