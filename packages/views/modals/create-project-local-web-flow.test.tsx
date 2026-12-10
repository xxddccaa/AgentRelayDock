// @vitest-environment jsdom

import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithI18n } from "../test/i18n";

// Popover and dropdown are deliberately NOT mocked here. The point of this
// suite is the real trigger flow: an empty project exposes the source panel
// only through the overflow menu, and the earlier suites' always-open mocks
// cannot see whether that path exists.
const createProjectMock = vi.fn().mockResolvedValue({ id: "p1", slug: "p1" });

class NoopIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);

vi.mock("@multica/core/auth", () => {
  const state = { user: { id: "user-1" } };
  return {
    useAuthStore: Object.assign(
      (selector: (s: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
  };
});

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey?: unknown[] }) => {
    const key = options?.queryKey?.[0];
    if (key === "members" || key === "agents") return { data: [] };
    return {
      data: [
        {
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
          metadata: { capabilities: ["local-worktree-v1"] },
          owner_id: "user-1",
          visibility: "private",
          last_seen_at: new Date().toISOString(),
          created_at: "2026-05-17T11:00:00Z",
          updated_at: "2026-05-17T11:00:00Z",
        },
      ],
    };
  },
  queryOptions: (options: unknown) => options,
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

vi.mock("@multica/core/config", () => ({
  useConfigStore: (selector: (state: { localWorktreeSupported: boolean; featureFlags: Record<string, boolean> }) => unknown) =>
    selector({ localWorktreeSupported: true, featureFlags: {} }),
}));

vi.mock("@multica/core/runtimes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/runtimes")>()),
  runtimeListOptions: () => ({ queryKey: ["runtimes"], queryFn: vi.fn() }),
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));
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
vi.mock("../workflows/workflow-pill", () => ({ WorkflowPill: () => null }));
vi.mock("../issues/components/priority-icon", () => ({ PriorityIcon: () => <span /> }));
vi.mock("../common/actor-avatar", () => ({ ActorAvatar: () => <span /> }));
vi.mock("../projects/components/project-start-date-picker", () => ({
  ProjectStartDatePicker: () => <button type="button">Start date</button>,
}));
vi.mock("../projects/components/project-due-date-picker", () => ({
  ProjectDueDatePicker: () => <button type="button">Due date</button>,
}));
vi.mock("@multica/ui/components/common/emoji-picker", () => ({ EmojiPicker: () => null }));
vi.mock("@multica/ui/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("../platform/local-directory", () => ({
  isDesktopShell: () => false,
  pickDirectory: vi.fn(),
  validateLocalDirectory: vi.fn(),
}));
vi.mock("../platform/use-local-daemon-status", () => ({
  useLocalDaemonStatus: () => ({ daemonId: null, deviceName: null, running: false }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CreateProjectModal } from "./create-project";

describe("CreateProjectModal — web source flow", () => {
  beforeEach(() => {
    createProjectMock.mockClear();
  });

  it("opens the source panel from the overflow menu and adds a typed folder", async () => {
    const user = userEvent.setup();
    renderWithI18n(<CreateProjectModal onClose={vi.fn()} />);

    // No source yet: the panel is reachable only through the overflow menu.
    expect(screen.queryByRole("button", { name: /^Local folder$/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Repos" }));

    // The source panel is now open on the real trigger.
    await user.click(await screen.findByRole("button", { name: /^Local folder$/ }));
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
});
