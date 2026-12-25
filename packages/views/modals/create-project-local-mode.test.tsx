// @vitest-environment jsdom

import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithI18n } from "../test/i18n";

// Runtime list drives the worktree version gate. Each test sets the reported
// CLI version before rendering.
let runtimeCliVersion = "9.9.9";
// What the fake runtime row says about worktree support. This — not the version
// string — is what the gate reads now (MUL-5707), and the three values are
// genuinely different states: "yes", "a daemon that cannot", and a row written
// by a server too old to record capabilities at all (#7113).
let runtimeWorktreeMetadata: "advertised" | "daemon_cannot" | "server_recorded_nothing" =
  "advertised";
// What the desktop validator reports for the picked folder.
let pickedIsGitRepo: boolean | undefined = true;
// Which shell the platform bridge impersonates, and what its local daemon
// reports. Web has no daemon; it binds a folder to a machine from the runtime
// list instead.
let desktopShell = true;
let daemonState = {
  daemonId: "daemon-1" as string | null,
  deviceName: "MacBook" as string | null,
  running: true,
};
// Runtime rows as the query returns them. Built lazily so a test that changes
// the advertised capability before rendering is reflected in the row the modal
// groups into machines.
let runtimeRowsOverride: unknown[] | null = null;

function runtimeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "rt-daemon-1",
    workspace_id: "workspace-1",
    daemon_id: "daemon-1",
    name: "Claude (MacBook)",
    custom_name: null,
    runtime_mode: "local",
    provider: "claude",
    launch_header: "",
    status: "online",
    device_info: "MacBook · claude 9.9.9",
    metadata: {
      cli_version: runtimeCliVersion,
      // A capability-aware server always writes the key — null when the
      // daemon sent no header — so its absence means the SERVER is old.
      ...(runtimeWorktreeMetadata === "advertised"
        ? { capabilities: ["local-worktree-v1"] }
        : runtimeWorktreeMetadata === "daemon_cannot"
          ? { capabilities: ["skill-bundles-v1"] }
          : {}),
    },
    owner_id: "user-1",
    visibility: "private",
    last_seen_at: new Date().toISOString(),
    created_at: "2026-05-17T11:00:00Z",
    updated_at: "2026-05-17T11:00:00Z",
    ...overrides,
  };
}

const createProjectMock = vi.fn().mockResolvedValue({ id: "p1", slug: "p1" });

vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector: (state: { user: { id: string } }) => unknown) =>
      selector({ user: { id: "user-1" } }),
    { getState: () => ({ user: { id: "user-1" } }) },
  ),
}));

// jsdom has no IntersectionObserver; the modal's scroll affordances construct
// one, and the resulting rejection aborts the submit handler mid-flight.
class NoopIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);

vi.mock("@tanstack/react-query", () => ({
  // Query-aware: the modal issues several. Only the runtime list matters here;
  // returning runtimes for all of them would feed them to the member/agent
  // pickers, which expect a different shape.
  useQuery: (options: { queryKey?: unknown[] }) => {
    const key = options?.queryKey?.[0];
    if (key === "members" || key === "agents") return { data: [] };
    return { data: runtimeRowsOverride ?? [runtimeRow()] };
  },
  // runtimeListOptions builds its descriptor with this; the mocked useQuery
  // reads queryKey off it, so an identity passthrough is enough.
  queryOptions: (options: unknown) => options,
}));

// The access picker needs the signed-in creator when deriving draft members.
vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) =>
    selector({ user: { id: "user-1" } }),
}));

vi.mock("@multica/core/projects/mutations", () => ({
  useCreateProject: () => ({ mutateAsync: createProjectMock }),
}));

vi.mock("@multica/core/projects", () => ({
  useProjectDraftStore: (selector: (state: unknown) => unknown) =>
    selector({
      draft: {
        title: "Game Client",
        description: "",
        status: "planned",
        priority: "none",
        icon: "📁",
        leadId: null,
        leadType: null,
        startDate: null,
        dueDate: null,
        repos: [],
      },
      setDraft: vi.fn(),
      clearDraft: vi.fn(),
      resetDraft: vi.fn(),
    }),
}));

// Whether the connected server validates execution_mode at all. Absent on every
// release before the worktree save gate.
let serverValidatesWorktree = true;
vi.mock("@multica/core/config", () => ({
  useConfigStore: (selector: (state: { localWorktreeSupported: boolean; featureFlags: Record<string, boolean> }) => unknown) =>
    selector({ localWorktreeSupported: serverValidatesWorktree, featureFlags: {} }),
}));

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));
vi.mock("@multica/core/auth", () => {
  const state = { user: { id: "user-1" } };
  return {
    useAuthStore: Object.assign(
      (selector: (s: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
  };
});
vi.mock("../workflows/workflow-pill", () => ({ WorkflowPill: () => null }));
vi.mock("@multica/core/paths", () => ({
  useCurrentWorkspace: () => ({ id: "workspace-1", slug: "ws", repos: [] }),
  useWorkspacePaths: () => ({ projectDetail: (id: string) => `/ws/projects/${id}` }),
}));
vi.mock("@multica/core/workspace/queries", () => ({
  memberListOptions: () => ({ queryKey: ["members"], queryFn: vi.fn() }),
  agentListOptions: () => ({ queryKey: ["agents"], queryFn: vi.fn() }),
}));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({ getActorName: vi.fn() }),
}));
vi.mock("../navigation", () => ({ useNavigation: () => ({ push: vi.fn() }) }));
vi.mock("../editor", () => {
  const ContentEditor = React.forwardRef<{ getMarkdown: () => string }, { placeholder?: string }>(
    ({ placeholder }, ref) => {
      React.useImperativeHandle(ref, () => ({ getMarkdown: () => "" }));
      return <textarea placeholder={placeholder} />;
    },
  );
  ContentEditor.displayName = "ContentEditor";
  return {
    ContentEditor,
    TitleEditor: ({
      placeholder,
      onChange,
      onSubmit,
    }: {
      placeholder?: string;
      onChange?: (value: string) => void;
      onSubmit?: () => void;
    }) => (
      <input
        placeholder={placeholder}
        onChange={(e) => onChange?.(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onSubmit?.();
          }
        }}
      />
    ),
  };
});
vi.mock("../issues/components/priority-icon", () => ({ PriorityIcon: () => <span /> }));
vi.mock("../common/actor-avatar", () => ({ ActorAvatar: () => <span /> }));
vi.mock("../projects/components/project-start-date-picker", () => ({
  ProjectStartDatePicker: () => <button type="button">Start date</button>,
}));
vi.mock("../projects/components/project-due-date-picker", () => ({
  ProjectDueDatePicker: () => <button type="button">Due date</button>,
}));

// Desktop-only surface: without these the Local folder tab never renders.
vi.mock("../platform/local-directory", () => ({
  isDesktopShell: () => desktopShell,
  pickDirectory: () =>
    Promise.resolve({ ok: true, path: "/Users/dev/work/game-client", basename: "game-client" }),
  validateLocalDirectory: () => Promise.resolve({ ok: true, is_git_repo: pickedIsGitRepo }),
}));
vi.mock("../platform/use-local-daemon-status", () => ({
  useLocalDaemonStatus: () => daemonState,
}));

// Render overlays inline so their contents are assertable.
vi.mock("@multica/ui/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@multica/ui/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@multica/ui/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CreateProjectModal, buildLocalDirectoryResourceRef } from "./create-project";

async function pickLocalDirectory(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /Local folder/i }));
  await user.click(screen.getByRole("button", { name: /Choose folder/i }));
  await waitFor(() => expect(screen.getByText("/Users/dev/work/game-client")).toBeInTheDocument());
}

describe("CreateProjectModal — local directory execution mode", () => {
  beforeEach(() => {
    createProjectMock.mockClear();
    runtimeCliVersion = "9.9.9";
    runtimeWorktreeMetadata = "advertised";
    serverValidatesWorktree = true;
    pickedIsGitRepo = true;
    desktopShell = true;
    daemonState = { daemonId: "daemon-1", deviceName: "MacBook", running: true };
    runtimeRowsOverride = null;
  });

  // Preselection, not a silent default change: a git repo the runtime can
  // actually run worktree mode on starts on parallel, because that is the mode
  // that fits — and the user sees it selected in a control they can flip before
  // creating anything.
  it("preselects parallel for a git repository", async () => {
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);

    expect(screen.getByRole("button", { name: /^Parallel$/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Run in parallel/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("preselects direct for a plain folder", async () => {
    pickedIsGitRepo = false;
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);

    expect(screen.getByRole("button", { name: /^Direct$/i })).toBeInTheDocument();
  });

  // A machine that has not advertised the capability must not be preselected
  // into parallel: the server gates this create, and a rejection would fail the
  // whole project creation over a mode the user never chose. It stays
  // SELECTABLE — an un-advertised machine may still be able to run it, and only
  // the server can say (#7113).
  it("preselects direct when the machine has not advertised the capability", async () => {
    runtimeWorktreeMetadata = "daemon_cannot";
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);

    expect(screen.getByRole("button", { name: /^Direct$/i })).toBeInTheDocument();
  });

  // Older desktop builds do not report is_git_repo. The option stays available
  // (the daemon has the final say), but we do not guess parallel on the user's
  // behalf without evidence.
  it("preselects direct when the desktop build cannot report git-ness", async () => {
    pickedIsGitRepo = undefined;
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);

    expect(screen.getByRole("button", { name: /^Direct$/i })).toBeInTheDocument();
    // Still selectable — unknown is permissive about what the user MAY choose.
    expect(screen.getByRole("radio", { name: /Run in parallel/i })).not.toBeDisabled();
  });

  // The preselection is a starting point, not a correction: once the user says
  // what they want, a later folder change must not silently undo it.
  it("keeps an explicit choice when the folder changes to another git repository", async () => {
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);
    await user.click(screen.getByRole("radio", { name: /Edit directly/i }));
    expect(screen.getByRole("button", { name: /^Direct$/i })).toBeInTheDocument();

    // Re-pick (the mocked picker returns the same git repo).
    await user.click(screen.getByRole("button", { name: /Change folder/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Direct$/i })).toBeInTheDocument(),
    );
  });

  // The whole point of this entry point: the mode is part of setting the
  // folder up, not something to go and change afterwards.
  it("offers the mode next to the change-directory action once a folder is picked", async () => {
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);

    // The compact button uses the short label; the picker carries the full
    // title. A git repo preselects parallel, so that is the label here.
    expect(screen.getByRole("button", { name: /^Parallel$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change folder/i })).toBeInTheDocument();
  });

  it("still offers parallel mode when the machine has not advertised", async () => {
    runtimeWorktreeMetadata = "server_recorded_nothing";
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);

    expect(screen.getByRole("radio", { name: /Run in parallel/i })).not.toBeDisabled();
  });

  // The version skew this whole issue is about: newest Desktop, newest daemon,
  // a self-hosted backend from before v0.4.25. That server accepts the save and
  // silently strips execution_mode, so trusting it to reject would hand the
  // agent the user's working copy while promising isolation.
  it("blocks parallel mode against a server that cannot honour it", async () => {
    serverValidatesWorktree = false;
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);

    expect(screen.getByRole("radio", { name: /Run in parallel/i })).toBeDisabled();
    expect(screen.getByText(/AgentRelayDock server is too old/i)).toBeInTheDocument();
    // And it must not have been preselected either — that would submit a mode
    // the server would silently downgrade.
    expect(screen.getByRole("button", { name: /^Direct$/i })).toBeInTheDocument();
  });

  it("blocks parallel mode for a folder that is not a git repository", async () => {
    pickedIsGitRepo = false;
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await pickLocalDirectory(user);

    expect(screen.getByRole("radio", { name: /Run in parallel/i })).toBeDisabled();
    expect(screen.getByText(/not a git repository/i)).toBeInTheDocument();
  });
});

// Web has no local daemon, so the folder is bound to a machine from the
// workspace's runtime list and the path is typed rather than picked.
describe("CreateProjectModal — web local source", () => {
  beforeEach(() => {
    createProjectMock.mockClear();
    runtimeCliVersion = "9.9.9";
    runtimeWorktreeMetadata = "advertised";
    serverValidatesWorktree = true;
    desktopShell = false;
    daemonState = { daemonId: null, deviceName: null, running: false };
    runtimeRowsOverride = null;
  });

  it("creates a local resource from a typed absolute path", async () => {
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: /^Local folder$/ }));
    await user.type(screen.getByLabelText("Folder path"), "/srv/game-client");
    await user.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(createProjectMock).toHaveBeenCalledTimes(1));
    expect(createProjectMock.mock.calls[0]![0]).toMatchObject({
      resources: [
        {
          resource_type: "local_directory",
          resource_ref: {
            local_path: "/srv/game-client",
            daemon_id: "daemon-1",
            label: "game-client",
            execution_mode: "in_place",
          },
        },
      ],
    });
  });

  it("does not create a project from a relative path", async () => {
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: /^Local folder$/ }));
    await user.type(screen.getByLabelText("Folder path"), "relative/path");

    expect(screen.getByText("Choose an absolute path.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create project" })).toBeDisabled();
    expect(createProjectMock).not.toHaveBeenCalled();
  });

  // Enter in the title submits without the button's disabled state. When the
  // web local source is incomplete, the error must be visible — which means
  // also opening the source panel the user cannot otherwise see.
  it("opens the source panel when Enter submits an incomplete web local source", async () => {
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: /^Local folder$/ }));
    // The tab and the overflow item both read "Local folder"; the pill is absent.
    expect(screen.getAllByRole("button", { name: /^Local folder$/ })).toHaveLength(2);

    await user.click(screen.getByPlaceholderText("Project title"));
    await user.keyboard("{Enter}");

    expect(screen.getByText("Choose an absolute path.")).toBeInTheDocument();
    // The source pill only renders once the popover is open.
    expect(screen.getAllByRole("button", { name: /^Local folder$/ })).toHaveLength(3);
    expect(createProjectMock).not.toHaveBeenCalled();
  });

  it("hides the local source when no runtime is connected", async () => {
    runtimeRowsOverride = [];
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    expect(screen.queryByRole("button", { name: /^Local folder$/ })).not.toBeInTheDocument();
  });

  // A cloud-only workspace has runtimes, but none can own a path. Offering the
  // tab would leave Create permanently disabled with no way forward.
  it("hides the local source when every runtime is cloud-only", async () => {
    runtimeRowsOverride = [
      runtimeRow({
        id: "rt-cloud-1",
        daemon_id: null,
        name: "Qoder cloud",
        runtime_mode: "cloud",
        provider: "qoder",
        device_info: null,
      }),
    ];
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    expect(screen.queryByRole("button", { name: /^Local folder$/ })).not.toBeInTheDocument();
  });

  it("submits the daemon of the machine selected in web", async () => {
    runtimeRowsOverride = [
      runtimeRow(),
      runtimeRow({
        id: "rt-daemon-2",
        daemon_id: "daemon-2",
        name: "Claude (Studio)",
        device_info: "Studio · claude 9.9.9",
      }),
    ];
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: /^Local folder$/ }));
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: /^Studio/ }));
    await user.type(screen.getByLabelText("Folder path"), "/srv/studio");

    await user.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(createProjectMock).toHaveBeenCalledTimes(1));
    expect(createProjectMock.mock.calls[0]![0]).toMatchObject({
      resources: [
        {
          resource_type: "local_directory",
          resource_ref: {
            local_path: "/srv/studio",
            daemon_id: "daemon-2",
            label: "studio",
            execution_mode: "in_place",
          },
        },
      ],
    });
  });
});

describe("buildLocalDirectoryResourceRef", () => {
  it("carries the chosen mode", () => {
    expect(
      buildLocalDirectoryResourceRef({
        localPath: "/Users/dev/work/game-client",
        daemonId: "daemon-1",
        label: "game-client",
        mode: "worktree",
      }),
    ).toEqual({
      local_path: "/Users/dev/work/game-client",
      daemon_id: "daemon-1",
      label: "game-client",
      execution_mode: "worktree",
    });
  });

  it("defaults are explicit: in_place is sent, not omitted", () => {
    // The server treats an absent field as in_place, but sending it keeps the
    // stored ref self-describing for anyone reading it later.
    expect(
      buildLocalDirectoryResourceRef({
        localPath: "/tmp/x",
        daemonId: "d",
        label: null,
        mode: "in_place",
      }),
    ).toEqual({ local_path: "/tmp/x", daemon_id: "d", execution_mode: "in_place" });
  });
});
