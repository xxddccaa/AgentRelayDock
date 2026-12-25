import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { WorkspaceRelayHealth } from "@multica/core/types";
import { MIN_QUICK_CREATE_CLI_VERSION } from "@multica/core/runtimes";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { RelayHealthPanel } from "./relay-health-panel";

const i18nState = vi.hoisted(() => ({
  language: "en",
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({ issueDetail: (id: string) => `/acme/issues/${id}` }),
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
    useTimeAgo: () => () => "just now",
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

function wrap(children: ReactNode) {
  return <NavigationProvider value={navigation}>{children}</NavigationProvider>;
}

function makeHealth(overrides: Partial<WorkspaceRelayHealth> = {}): WorkspaceRelayHealth {
  return {
    runtimes: [
      {
        id: "rt-ok",
        name: "Mac Studio",
        provider: "claude",
        status: "online",
        cli_version: "0.4.12",
        last_seen_at: "2026-12-25T01:00:00Z",
        active_task_count: 2,
      },
      {
        id: "rt-old",
        name: "Legacy Node",
        provider: "codex",
        status: "online",
        cli_version: "0.2.10",
        last_seen_at: "2026-12-25T01:00:00Z",
        active_task_count: 1,
      },
      {
        id: "rt-missing",
        name: "No Version Node",
        provider: "xdcode",
        status: "online",
        cli_version: "",
        last_seen_at: "2026-12-25T01:00:00Z",
        active_task_count: 0,
      },
      {
        id: "rt-offline",
        name: "Sleepy Laptop",
        provider: "claude",
        status: "offline",
        cli_version: "0.1.0",
        last_seen_at: null,
        active_task_count: 0,
      },
    ],
    directory_locks: [
      {
        lock_key: "lock-public",
        label: "repo/frontend",
        project_name: "Frontend",
        runtime_id: "rt-ok",
        runtime_name: "Mac Studio",
        execution_mode: "worktree",
        restricted: false,
        holder_issue_id: "issue-1",
        holder_issue_identifier: "AGEN-10",
        holder_task_status: "running",
        waiting_issue_ids: ["issue-2", "issue-3"],
        waiting_issue_identifiers: ["AGEN-11", "AGEN-12"],
      },
      {
        lock_key: "lock-private",
        label: "/Users/dev/private-repo",
        project_name: null,
        runtime_id: "rt-old",
        runtime_name: "Legacy Node",
        execution_mode: "in_place",
        restricted: true,
        holder_issue_id: "issue-secret",
        holder_issue_identifier: "SECRET-99",
        holder_task_status: "running",
        waiting_issue_ids: [],
        waiting_issue_identifiers: [],
      },
      {
        lock_key: "lock-idle",
        label: "repo/backend",
        project_name: "Backend",
        runtime_id: "rt-ok",
        runtime_name: "Mac Studio",
        execution_mode: "worktree",
        restricted: false,
        holder_issue_id: null,
        holder_issue_identifier: null,
        holder_task_status: null,
        waiting_issue_ids: [],
        waiting_issue_identifiers: [],
      },
    ],
    summary: {
      online_runtimes: 3,
      total_runtimes: 4,
      active_tasks: 3,
      waiting_directory_tasks: 2,
      orphaned_relays: 1,
      pending_b2_decisions: 1,
    },
    ...overrides,
  };
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

function setClipboard(value: { writeText: (text: string) => Promise<void> } | undefined) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value,
  });
}

describe("RelayHealthPanel", () => {
  beforeEach(() => {
    i18nState.language = "en";
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("renders CLI version compatibility badges for online runtimes and skips offline ones", () => {
    render(wrap(<RelayHealthPanel health={makeHealth()} defaultExpanded />));

    const okBadge = screen.getByTestId("relay-health-cli-badge-rt-ok");
    expect(okBadge).toHaveAttribute("data-cli-state", "ok");
    expect(okBadge.className).toContain("bg-success/15");
    expect(okBadge.className).toContain("text-success");
    expect(okBadge).toHaveTextContent("✓");
    expect(okBadge.getAttribute("title")).toContain(`v${MIN_QUICK_CREATE_CLI_VERSION}`);

    const oldBadge = screen.getByTestId("relay-health-cli-badge-rt-old");
    expect(oldBadge).toHaveAttribute("data-cli-state", "too_old");
    expect(oldBadge.className).toContain("bg-warning/15");
    expect(oldBadge.className).toContain("text-warning");
    expect(oldBadge).toHaveTextContent("Upgrade daemon");
    expect(oldBadge.getAttribute("title")).toContain(`v${MIN_QUICK_CREATE_CLI_VERSION}`);

    const missingBadge = screen.getByTestId("relay-health-cli-badge-rt-missing");
    expect(missingBadge).toHaveAttribute("data-cli-state", "missing");
    expect(missingBadge.className).toContain("bg-warning/15");
    expect(missingBadge.className).toContain("text-warning");
    expect(missingBadge).toHaveTextContent("Missing · upgrade");
    expect(missingBadge.getAttribute("title")).toContain(`v${MIN_QUICK_CREATE_CLI_VERSION}`);

    expect(
      screen.queryByTestId("relay-health-cli-badge-rt-offline"),
    ).not.toBeInTheDocument();
  });

  it("renders Chinese CLI upgrade warnings and diagnostics copy label", () => {
    i18nState.language = "zh-Hans";
    render(wrap(<RelayHealthPanel health={makeHealth()} defaultExpanded />));

    expect(screen.getByTestId("relay-health-cli-badge-rt-old")).toHaveTextContent(
      "需升级守护进程",
    );
    expect(screen.getByTestId("relay-health-cli-badge-rt-missing")).toHaveTextContent(
      "缺少版本·需升级",
    );
    expect(screen.getByTestId("relay-health-copy-diag")).toHaveTextContent(
      "复制健康诊断",
    );
  });

  it("toggles details and keeps copy button as a sibling outside toggle button", () => {
    render(wrap(<RelayHealthPanel health={makeHealth()} />));

    const toggle = screen.getByTestId("relay-health-toggle");
    const copyBtn = screen.getByTestId("relay-health-copy-diag");
    expect(toggle.contains(copyBtn)).toBe(false);
    expect(screen.queryByTestId("relay-health-details")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.getByTestId("relay-health-details")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(toggle);
    expect(screen.queryByTestId("relay-health-details")).not.toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("copies a redacted diagnostics snapshot while collapsed without toggling details", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    render(wrap(<RelayHealthPanel health={makeHealth()} />));

    expect(screen.queryByTestId("relay-health-details")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("relay-health-copy-diag"));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("relay-health-details")).not.toBeInTheDocument();

    const snapshot = writeText.mock.calls[0]?.[0] as string;
    expect(snapshot).toContain("runtimes=3/4 online");
    expect(snapshot).toContain("active_tasks=3");
    expect(snapshot).toContain("waiting_directory_tasks=2");
    expect(snapshot).toContain("orphaned_relays=1");
    expect(snapshot).toContain("pending_b2_decisions=1");

    expect(snapshot).toContain(
      "Mac Studio | provider=claude | status=online | cli_version=v0.4.12 | compat=ok | active_tasks=2",
    );
    expect(snapshot).toContain(
      "Legacy Node | provider=codex | status=online | cli_version=v0.2.10 | compat=too_old | active_tasks=1",
    );
    expect(snapshot).toContain(
      "No Version Node | provider=xdcode | status=online | cli_version=missing | compat=missing | active_tasks=0",
    );

    expect(snapshot).toContain(
      "repo/frontend | mode=worktree | restricted=false | holder=AGEN-10 | holder_status=running | waiting=2 [AGEN-11, AGEN-12]",
    );
    expect(snapshot).toContain(
      "[redacted-path] | mode=in_place | restricted=true | holder=restricted | holder_status=restricted | waiting=0 [none]",
    );
    expect(snapshot).toContain(
      "repo/backend | mode=worktree | restricted=false | holder=none | holder_status=none | waiting=0 [none]",
    );

    expect(snapshot).not.toContain("/Users/dev");
    expect(snapshot).not.toContain("SECRET-99");
    expect(snapshot).not.toMatch(/token|secret|cookie/i);

    expect(toast.success).toHaveBeenCalledWith("Health diagnostics copied");
    expect(screen.getByTestId("relay-health-copy-diag")).toHaveTextContent("Copied");
  });

  it("reports toast error when clipboard write rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("permission denied"));
    setClipboard({ writeText });

    render(wrap(<RelayHealthPanel health={makeHealth()} />));
    fireEvent.click(screen.getByTestId("relay-health-copy-diag"));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to copy health diagnostics: permission denied",
      );
    });
  });

  it("reports toast error when clipboard API is unavailable", async () => {
    setClipboard(undefined);

    render(wrap(<RelayHealthPanel health={makeHealth()} />));
    fireEvent.click(screen.getByTestId("relay-health-copy-diag"));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Clipboard is unavailable in this environment",
      );
    });
  });
});
