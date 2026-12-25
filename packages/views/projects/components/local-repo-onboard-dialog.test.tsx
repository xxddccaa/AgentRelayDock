import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import type { AgentRuntime, Project, ProjectResource } from "@multica/core/types";
import { projectKeys } from "@multica/core/projects/queries";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import {
  buildDockBridgeAskCommand,
  buildSixSectionBriefTemplate,
  LocalRepoOnboardDialog,
  STACK_PRESETS,
} from "./local-repo-onboard-dialog";
import { ProjectsPage } from "./projects-page";

const mocks = vi.hoisted(() => ({
  copyText: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@multica/ui/lib/clipboard", () => ({
  copyText: mocks.copyText,
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "workspace-1",
}));

vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({
    projectDetail: (id: string) => `/test-ws/projects/${id}`,
    memberDetail: (id: string) => `/test-ws/members/${id}`,
    agentDetail: (id: string) => `/test-ws/agents/${id}`,
  }),
}));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: unknown) => unknown) =>
    selector({ user: { id: "user-1" } }),
}));

vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getActorName: () => "Test User",
    getActorInitials: () => "TU",
    getActorAvatarUrl: () => null,
  }),
}));

vi.mock("@multica/core/workspace/queries", () => ({
  memberListOptions: () => ({ queryKey: ["members"], queryFn: async () => [] }),
  agentListOptions: () => ({ queryKey: ["agents"], queryFn: async () => [] }),
}));

vi.mock("@multica/core/pins", () => ({
  pinListOptions: () => ({ queryKey: ["pins"], queryFn: async () => [] }),
  useCreatePin: () => ({ mutate: vi.fn() }),
  useDeletePin: () => ({ mutate: vi.fn() }),
}));

vi.mock("../../common/actor-avatar", () => ({
  ActorAvatar: () => null,
}));

function makeRuntime(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  const now = new Date().toISOString();
  return {
    id: "rt-1",
    workspace_id: "workspace-1",
    daemon_id: "daemon-online-1",
    name: "Claude (MacBook-Pro)",
    runtime_mode: "local",
    provider: "claude",
    launch_header: "claude",
    status: "online",
    device_info: "darwin/arm64",
    metadata: {},
    owner_id: "user-1",
    visibility: "public",
    last_seen_at: now,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-1",
    workspace_id: "workspace-1",
    title: "my-repo",
    description: null,
    icon: null,
    status: "planned",
    priority: "none",
    lead_type: null,
    lead_id: null,
    start_date: null,
    due_date: null,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    issue_count: 0,
    done_count: 0,
    resource_count: 0,
    ...overrides,
  };
}

function makeResource(overrides: Partial<ProjectResource> = {}): ProjectResource {
  return {
    id: "res-1",
    project_id: "proj-1",
    workspace_id: "workspace-1",
    resource_type: "local_directory",
    resource_ref: {
      local_path: "/Users/dev/code/my-repo",
      daemon_id: "daemon-online-1",
      execution_mode: "in_place",
      label: "my-repo",
    },
    label: "my-repo",
    position: 0,
    created_at: "2026-12-25T00:00:00Z",
    created_by: "user-1",
    ...overrides,
  };
}

function createNavAdapter(): NavigationAdapter {
  return {
    pathname: "/test-ws/projects",
    searchParams: new URLSearchParams(),
    hash: "",
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    getShareableUrl: (path: string) => `https://example.test${path}`,
  };
}

describe("LocalRepoOnboardDialog helpers", () => {
  it("defines all 5 expected stack presets", () => {
    expect(STACK_PRESETS.map((p) => p.id)).toEqual([
      "go",
      "node_pnpm",
      "python_pytest",
      "rust_cargo",
      "full_stack",
    ]);
  });

  it("builds a 6-section brief containing preset commands and repo metadata", () => {
    const brief = buildSixSectionBriefTemplate({
      repoPath: "/Users/dev/code/demo",
      projectTitle: "demo",
      presetId: "rust_cargo",
      isZh: false,
    });
    expect(brief).toContain("## 1.");
    expect(brief).toContain("## 2.");
    expect(brief).toContain("## 3.");
    expect(brief).toContain("## 4.");
    expect(brief).toContain("## 5.");
    expect(brief).toContain("## 6.");
    expect(brief).toContain("/Users/dev/code/demo");
    expect(brief).toContain("cargo test --lib");
    expect(brief).toContain("cargo test && cargo clippy --all-targets");
  });

  it("builds a dock-bridge ask command with escaped project title", () => {
    expect(buildDockBridgeAskCommand('my "repo"')).toBe(
      'node scripts/dock-bridge.mjs ask --to "管理 AI" --project "my \\"repo\\"" --body-file /tmp/brief.md --wait --timeout 600 --json',
    );
  });
});

describe("LocalRepoOnboardDialog", () => {
  let qc: QueryClient;
  let nav: NavigationAdapter;
  const listRuntimes = vi.fn();
  const createProject = vi.fn();
  const createProjectResource = vi.fn();
  const listProjects = vi.fn();

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    nav = createNavAdapter();
    mocks.copyText.mockReset().mockResolvedValue(true);
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();

    listRuntimes.mockReset().mockResolvedValue([
      makeRuntime({
        id: "rt-cloud",
        daemon_id: null,
        runtime_mode: "cloud",
        name: "Cloud Runner",
        status: "online",
      }),
      makeRuntime({
        id: "rt-offline",
        daemon_id: "daemon-offline-1",
        name: "Claude (Old-Mini)",
        status: "offline",
        last_seen_at: "2020-01-01T00:00:00Z",
      }),
      makeRuntime({
        id: "rt-online",
        daemon_id: "daemon-online-1",
        name: "Claude (Studio-Mac)",
        status: "online",
      }),
    ]);
    createProject.mockReset().mockResolvedValue(makeProject());
    createProjectResource.mockReset().mockResolvedValue(makeResource());
    listProjects.mockReset().mockResolvedValue({ projects: [], total: 0 });

    setApiInstance({
      listRuntimes,
      createProject,
      createProjectResource,
      listProjects,
    } as unknown as ApiClient);
  });

  afterEach(() => {
    cleanup();
    qc.clear();
  });

  function renderDialog(
    props: Partial<ComponentProps<typeof LocalRepoOnboardDialog>> = {},
    locale: "en" | "zh-Hans" = "en",
  ) {
    const onOpenChange = props.onOpenChange ?? vi.fn();
    const result = renderWithI18n(
      <QueryClientProvider client={qc}>
        <NavigationProvider value={nav}>
          <LocalRepoOnboardDialog
            open={props.open ?? true}
            onOpenChange={onOpenChange}
          />
        </NavigationProvider>
      </QueryClientProvider>,
      { locale },
    );
    return { ...result, onOpenChange };
  }

  it("auto-derives project name from path including trailing slashes and respects manual edits", async () => {
    renderDialog();
    const pathInput = screen.getByTestId("onboard-repo-path-input");
    const nameInput = screen.getByTestId("onboard-project-name-input");

    fireEvent.change(pathInput, { target: { value: "/Users/dev/code/alpha-app/" } });
    expect(nameInput).toHaveValue("alpha-app");

    fireEvent.change(pathInput, { target: { value: "/Users/dev/code/beta-app///" } });
    expect(nameInput).toHaveValue("beta-app");

    fireEvent.change(nameInput, { target: { value: "Custom Name" } });
    fireEvent.change(pathInput, { target: { value: "/Users/dev/code/gamma-app" } });
    expect(nameInput).toHaveValue("Custom Name");
  });

  it("shows validation alert for relative paths and keeps submit disabled", async () => {
    renderDialog();
    const pathInput = screen.getByTestId("onboard-repo-path-input");
    fireEvent.change(pathInput, { target: { value: "relative/path" } });

    expect(pathInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("onboard-submit-btn")).toBeDisabled();
  });

  it("auto-selects the first online daemon and ignores cloud runtimes without daemon_id", async () => {
    renderDialog();
    const select = await screen.findByTestId("onboard-daemon-select");

    await waitFor(() => {
      expect(select).toHaveValue("daemon-online-1");
    });

    const optionValues = Array.from((select as HTMLSelectElement).options).map(
      (opt) => opt.value,
    );
    expect(optionValues).toEqual(["daemon-online-1", "daemon-offline-1"]);
  });

  it("blocks submission and shows warning when no online daemon exists", async () => {
    listRuntimes.mockResolvedValue([
      makeRuntime({
        id: "rt-offline",
        daemon_id: "daemon-offline-1",
        status: "offline",
        last_seen_at: "2020-01-01T00:00:00Z",
      }),
    ]);

    renderDialog();
    fireEvent.change(screen.getByTestId("onboard-repo-path-input"), {
      target: { value: "/Users/dev/code/my-repo" },
    });

    expect(await screen.findByTestId("onboard-no-online-daemon")).toBeInTheDocument();
    expect(screen.getByTestId("onboard-submit-btn")).toBeDisabled();
  });

  it("updates focused/full commands and 6-section brief preview for all 5 stack presets", async () => {
    const user = userEvent.setup();
    renderDialog();

    for (const preset of STACK_PRESETS) {
      await user.click(screen.getByTestId(`onboard-preset-${preset.id}`));
      expect(screen.getByTestId("onboard-focused-cmd")).toHaveTextContent(
        preset.focusedTestCmd,
      );
      expect(screen.getByTestId("onboard-full-cmd")).toHaveTextContent(
        preset.fullTestCmd,
      );
      expect(screen.getByTestId("onboard-brief-preview")).toHaveTextContent(
        preset.focusedTestCmd,
      );
      expect(screen.getByTestId("onboard-brief-preview")).toHaveTextContent(
        preset.fullTestCmd,
      );
    }
  });

  it("creates project, binds local_directory in_place, supports copy actions, and navigates to project", async () => {
    const user = userEvent.setup();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const { onOpenChange } = renderDialog();

    const daemonSelect = await screen.findByTestId("onboard-daemon-select");
    await waitFor(() => expect(daemonSelect).toHaveValue("daemon-online-1"));

    fireEvent.change(screen.getByTestId("onboard-repo-path-input"), {
      target: { value: "/Users/dev/code/my-repo/" },
    });
    await user.click(screen.getByTestId("onboard-preset-node_pnpm"));
    await user.click(screen.getByTestId("onboard-submit-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("onboard-step-complete")).toBeInTheDocument();
    });

    expect(createProject).toHaveBeenCalledTimes(1);
    expect(createProject).toHaveBeenCalledWith({ title: "my-repo" });
    expect(createProjectResource).toHaveBeenCalledTimes(1);
    expect(createProjectResource).toHaveBeenCalledWith("proj-1", {
      resource_type: "local_directory",
      label: "my-repo",
      resource_ref: {
        local_path: "/Users/dev/code/my-repo/",
        daemon_id: "daemon-online-1",
        execution_mode: "in_place",
        label: "my-repo",
      },
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: projectKeys.list("workspace-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: [...projectKeys.detail("workspace-1", "proj-1"), "resources"],
    });

    const briefEl = screen.getByTestId("onboard-complete-brief");
    const cmdEl = screen.getByTestId("onboard-complete-command");
    expect(briefEl).toHaveTextContent("pnpm typecheck && pnpm lint && pnpm test");
    expect(cmdEl).toHaveTextContent('node scripts/dock-bridge.mjs ask --to "管理 AI" --project "my-repo"');

    await user.click(screen.getByTestId("onboard-copy-brief-btn"));
    expect(mocks.copyText).toHaveBeenCalledWith(expect.stringContaining("pnpm typecheck"));
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Copied 6-section brief template");
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(2);

    mocks.copyText.mockResolvedValueOnce(false);
    await user.click(screen.getByTestId("onboard-copy-command-btn"));
    expect(mocks.toastError).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("onboard-open-project-btn"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(nav.push).toHaveBeenCalledWith("/test-ws/projects/proj-1");
  });

  it("retries resource binding without creating a duplicate project after partial failure", async () => {
    const user = userEvent.setup();
    createProjectResource
      .mockRejectedValueOnce(new Error("daemon unreachable"))
      .mockResolvedValueOnce(makeResource());

    renderDialog();
    const daemonSelect = await screen.findByTestId("onboard-daemon-select");
    await waitFor(() => expect(daemonSelect).toHaveValue("daemon-online-1"));

    fireEvent.change(screen.getByTestId("onboard-repo-path-input"), {
      target: { value: "/Users/dev/code/my-repo" },
    });
    await user.click(screen.getByTestId("onboard-submit-btn"));

    const errorBox = await screen.findByTestId("onboard-submit-error");
    expect(errorBox).toHaveTextContent("daemon unreachable");
    expect(createProject).toHaveBeenCalledTimes(1);
    expect(createProjectResource).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("onboard-project-name-input")).toBeDisabled();
    expect(screen.getByTestId("onboard-submit-btn")).toHaveTextContent("Retry Binding");

    await user.click(screen.getByTestId("onboard-submit-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("onboard-step-complete")).toBeInTheDocument();
    });

    expect(createProject).toHaveBeenCalledTimes(1);
    expect(createProjectResource).toHaveBeenCalledTimes(2);
  });

  it("applies anti-overflow classes and supports Chinese locale copy", async () => {
    renderDialog({}, "zh-Hans");
    const dialog = screen.getByTestId("local-repo-onboard-dialog");
    expect(dialog.className).toContain("overflow-x-hidden");
    expect(dialog.className).toContain("min-w-0");
    expect(screen.getByText("30 秒接入本地仓库")).toBeInTheDocument();
    expect(screen.getByTestId("onboard-submit-btn")).toHaveTextContent("创建并绑定仓库");
  });
});

describe("ProjectsPage onboard trigger visibility", () => {
  let qc: QueryClient;
  let nav: NavigationAdapter;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: {
        queries: { staleTime: Infinity, retry: false },
        mutations: { retry: false },
      },
    });
    nav = createNavAdapter();
    setApiInstance({
      listProjects: vi.fn().mockResolvedValue({ projects: [], total: 0 }),
      listRuntimes: vi.fn().mockResolvedValue([makeRuntime()]),
    } as unknown as ApiClient);
    qc.setQueryData(projectKeys.list("workspace-1"), { projects: [], total: 0 });
    qc.setQueryData(["agents"], []);
    qc.setQueryData(["pins"], []);
  });

  afterEach(() => {
    cleanup();
    qc.clear();
  });

  function renderPageWithRole(
    role: "owner" | "admin" | "member" | "guest",
    locale: "en" | "zh-Hans" = "en",
  ) {
    qc.setQueryData(["members"], [{ user_id: "user-1", name: "Test User", role }]);
    return renderWithI18n(
      <QueryClientProvider client={qc}>
        <NavigationProvider value={nav}>
          <ProjectsPage />
        </NavigationProvider>
      </QueryClientProvider>,
      { locale },
    );
  }

  it("hides the onboard trigger button for guest members", () => {
    renderPageWithRole("guest");
    expect(screen.queryByTestId("projects-onboard-local-btn")).not.toBeInTheDocument();
  });

  it.each(["member", "admin", "owner"] as const)(
    "shows the onboard trigger button for %s and opens the wizard",
    async (role) => {
      const user = userEvent.setup();
      renderPageWithRole(role, role === "member" ? "zh-Hans" : "en");
      const btn = screen.getByTestId("projects-onboard-local-btn");
      expect(btn).toBeInTheDocument();
      if (role === "member") {
        expect(btn).toHaveTextContent("接入本地仓库");
      } else {
        expect(btn).toHaveTextContent("Onboard Repo");
      }
      await user.click(btn);
      expect(await screen.findByTestId("local-repo-onboard-dialog")).toBeInTheDocument();
    },
  );
});
