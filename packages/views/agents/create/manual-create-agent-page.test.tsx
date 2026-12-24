// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_AGENT_DRAFT, type AgentDraft } from "@multica/core/agents";
import { renderWithI18n } from "../../test/i18n";
import { ManualCreateAgentPage } from "./manual-create-agent-page";

const nav = vi.hoisted(() => ({
  pathname: "/acme/agents/new/manual",
  searchParams: new URLSearchParams(),
  push: vi.fn(),
  replace: vi.fn(),
}));
const formState = vi.hoisted(() => ({
  setDraft: vi.fn(),
}));
const seedState = vi.hoisted(() => ({
  onSeed: null as ((draft: AgentDraft, runtimeReset: boolean) => void) | null,
}));

vi.mock("@multica/core/api", () => ({ api: {} }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-test" }));
vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({
    newAgent: () => "/acme/agents/new",
    newAgentManual: () => "/acme/agents/new/manual",
  }),
}));
vi.mock("@multica/core/workspace/queries", () => ({
  agentListOptions: () => ({ queryKey: ["agents"], queryFn: () => [] }),
}));
vi.mock("../../navigation", () => ({
  useNavigation: () => nav,
  useBackOrReplace: () => vi.fn(),
}));
vi.mock("./use-create-agent-form", () => ({
  useCreateAgentForm: () => ({
    draft: { ...EMPTY_AGENT_DRAFT, runtimeId: "rt-1" },
    setDraft: formState.setDraft,
    runtimes: [],
    runtimesLoading: false,
    runtimesSettled: true,
    usableRuntimes: [],
    selectedRuntime: null,
    members: [],
    currentUserId: "user-1",
    draftReady: true,
  }),
}));
vi.mock("./use-create-agent-submit", () => ({
  useCreateAgentSubmit: () => ({
    creating: false,
    nameError: null,
    formError: null,
    clearNameError: vi.fn(),
    create: vi.fn(),
  }),
}));
vi.mock("./use-duplicate-draft-seed", () => ({
  useDuplicateDraftSeed: (options: {
    onSeed: (draft: AgentDraft, runtimeReset: boolean) => void;
  }) => {
    seedState.onSeed = options.onSeed;
  },
}));
vi.mock("./use-manual-draft-sync", () => ({
  useManualDraftSync: () => {},
  clearManualDraftForOwner: vi.fn(),
}));
vi.mock("./agent-configuration-panel", () => ({ AgentConfigurationPanel: () => null }));
vi.mock("./create-agent-footer", () => ({ CreateAgentFooter: () => null }));
vi.mock("./create-shell", () => ({
  AgentCreateShell: ({ children }: { children: ReactNode }) => <>{children}</>,
  AgentCreateChip: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => (
    <QueryClientProvider client={qc}>
      <ManualCreateAgentPage />
    </QueryClientProvider>
  );
  const view = renderWithI18n(page());
  return { refresh: () => view.rerender(page()) };
}

describe("ManualCreateAgentPage runtime guard", () => {
  beforeEach(() => {
    nav.pathname = "/acme/agents/new/manual";
    nav.searchParams = new URLSearchParams();
    nav.replace.mockClear();
  });
  afterEach(cleanup);

  it("sends a visit without a runtime back to step 1", () => {
    mount();
    expect(nav.replace).toHaveBeenCalledWith("/acme/agents/new");
  });

  it("stays put when a runtime is chosen", () => {
    nav.searchParams = new URLSearchParams("runtime=rt-1");
    mount();
    expect(nav.replace).not.toHaveBeenCalled();
  });

  // Desktop: creating replaces the tab URL with the done page while this
  // route is still rendered.
  it("does not redirect once the location has moved to the done page", () => {
    nav.searchParams = new URLSearchParams("runtime=rt-1");
    const view = mount();
    nav.pathname = "/acme/agents/new/done/agent-1";
    nav.searchParams = new URLSearchParams();
    view.refresh();
    expect(nav.replace).not.toHaveBeenCalled();
  });
});

describe("ManualCreateAgentPage duplicate name override", () => {
  const seededDraft: AgentDraft = {
    ...EMPTY_AGENT_DRAFT,
    name: "Coder (Copy)",
    runtimeId: "rt-1",
    model: "claude-sonnet-4",
    instructions: "Ship focused PRs",
  };

  beforeEach(() => {
    nav.pathname = "/acme/agents/new/manual";
    nav.searchParams = new URLSearchParams();
    nav.replace.mockClear();
    formState.setDraft.mockClear();
    seedState.onSeed = null;
  });
  afterEach(cleanup);

  it("overrides duplicated.name when ?name= is provided with ?duplicate=", () => {
    nav.searchParams = new URLSearchParams(
      `duplicate=agent-1&name=${encodeURIComponent("  开发工程师-3  ")}`,
    );
    mount();
    expect(seedState.onSeed).not.toBeNull();
    act(() => {
      seedState.onSeed!(seededDraft, false);
    });
    expect(formState.setDraft).toHaveBeenCalledWith({
      ...seededDraft,
      name: "开发工程师-3",
    });
  });

  it("falls back to duplicated.name when ?name= is blank", () => {
    nav.searchParams = new URLSearchParams("duplicate=agent-1&name=%20%20%20");
    mount();
    expect(seedState.onSeed).not.toBeNull();
    act(() => {
      seedState.onSeed!(seededDraft, false);
    });
    expect(formState.setDraft).toHaveBeenCalledWith(seededDraft);
  });

  it("keeps duplicated.name when ?name= is omitted", () => {
    nav.searchParams = new URLSearchParams("duplicate=agent-1");
    mount();
    expect(seedState.onSeed).not.toBeNull();
    act(() => {
      seedState.onSeed!(seededDraft, false);
    });
    expect(formState.setDraft).toHaveBeenCalledWith(seededDraft);
  });
});
