// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  Agent,
  AgentRuntime,
  ApplyRelayTeamTierResponse,
  RuntimeModelsResult,
} from "@multica/core/types";
import { runtimeModelsKeys } from "@multica/core/runtimes";
import type { SupportedLocale } from "@multica/core/i18n";
import { renderWithI18n } from "../../test/i18n";
import {
  RelayTeamTierCard,
  type RelayTeamTierCardProps,
} from "./relay-team-tier-card";

const { applyRelayTeamTierMock, toastSuccessMock, toastErrorMock } = vi.hoisted(
  () => ({
    applyRelayTeamTierMock: vi.fn(),
    toastSuccessMock: vi.fn(),
    toastErrorMock: vi.fn(),
  }),
);

vi.mock("@multica/core/api", () => ({
  api: {
    applyRelayTeamTier: applyRelayTeamTierMock,
    initiateListModels: vi.fn(),
    getListModelsResult: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: toastSuccessMock,
    error: toastErrorMock,
  },
}));

function makeRuntime(
  id: string,
  name: string,
  provider: string,
  status: "online" | "offline" = "online",
): AgentRuntime {
  return {
    id,
    workspace_id: "ws-1",
    daemon_id: null,
    name,
    runtime_mode: "local",
    provider,
    launch_header: "",
    status,
    device_info: "",
    metadata: {},
    owner_id: "user-1",
    visibility: "public",
    last_seen_at: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  };
}

function makeRelayAgent(
  id: string,
  systemKey: string,
  name: string,
  runtimeId: string,
  model: string,
  maxConcurrent = 1,
): Agent {
  return {
    id,
    workspace_id: "ws-1",
    runtime_id: runtimeId,
    name,
    description: "",
    instructions: "",
    system_key: systemKey,
    avatar_url: null,
    runtime_mode: "local",
    runtime_config: {},
    custom_args: [],
    visibility: "private",
    permission_mode: "private",
    invocation_targets: [],
    status: "idle",
    max_concurrent_tasks: maxConcurrent,
    model,
    owner_id: "user-1",
    skills: [],
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    archived_at: null,
    archived_by: null,
  };
}

const runtimeA = makeRuntime("rt-a", "Runtime Alpha", "claude");
const runtimeB = makeRuntime("rt-b", "Runtime Beta", "codex");
const runtimeOffline = makeRuntime("rt-off", "Offline Box", "claude", "offline");

const modelsA: RuntimeModelsResult = {
  supported: true,
  models: [
    { id: "alpha-pro", label: "Alpha Pro" },
    { id: "alpha-mid", label: "Alpha Mid" },
    { id: "alpha-lite", label: "Alpha Lite" },
  ],
};

const modelsB: RuntimeModelsResult = {
  supported: true,
  models: [
    { id: "beta-pro", label: "Beta Pro" },
    { id: "beta-lite", label: "Beta Lite" },
  ],
};

const relayAgents: Agent[] = [
  makeRelayAgent("ag-mgr", "relay_manager", "Manager", "rt-a", "alpha-mid", 1),
  makeRelayAgent("ag-lead", "relay_lead", "Lead", "rt-a", "alpha-mid", 1),
  makeRelayAgent("ag-coder", "relay_coder", "Coder", "rt-a", "alpha-mid", 1),
  makeRelayAgent("ag-rev", "relay_reviewer", "Reviewer", "rt-a", "alpha-mid", 1),
];

function createSeededQueryClient() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  qc.setQueryData(runtimeModelsKeys.forRuntime("rt-a"), modelsA);
  qc.setQueryData(runtimeModelsKeys.forRuntime("rt-b"), modelsB);
  return qc;
}

function renderCard(
  overrides: Partial<RelayTeamTierCardProps> = {},
  locale: SupportedLocale = "en",
) {
  const queryClient = createSeededQueryClient();
  const props: RelayTeamTierCardProps = {
    agents: relayAgents,
    runtimes: [runtimeA, runtimeB, runtimeOffline],
    canManage: true,
    wsId: "ws-1",
    ...overrides,
  };
  const view = renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RelayTeamTierCard {...props} />
    </QueryClientProvider>,
    { locale },
  );
  return { ...view, queryClient };
}

describe("RelayTeamTierCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("applies flagship preset with cross-runtime reviewer pairing and submits atomically", async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    const mockResponse: ApplyRelayTeamTierResponse = {
      tier_name: "flagship",
      updated_agents: relayAgents,
      agents: relayAgents,
    };
    applyRelayTeamTierMock.mockResolvedValue(mockResponse);

    renderCard({ onApplied });

    await user.click(screen.getByRole("button", { name: /Flagship/i }));
    await user.click(screen.getByRole("button", { name: "Apply tier" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Runtime Beta/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Beta Pro/)).toBeInTheDocument();

    await user.click(
      within(dialog).getByRole("button", { name: "Confirm switch" }),
    );

    await waitFor(() => {
      expect(applyRelayTeamTierMock).toHaveBeenCalledWith({
        tier_name: "flagship",
        roles: {
          manager: {
            runtime_id: "rt-a",
            model: "alpha-pro",
            max_concurrent_tasks: 1,
          },
          lead: {
            runtime_id: "rt-a",
            model: "alpha-pro",
            max_concurrent_tasks: 1,
          },
          coder: {
            runtime_id: "rt-a",
            model: "alpha-pro",
            max_concurrent_tasks: 2,
          },
          reviewer: {
            runtime_id: "rt-b",
            model: "beta-pro",
            max_concurrent_tasks: 1,
          },
        },
      });
    });
    expect(onApplied).toHaveBeenCalledWith(mockResponse);
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);
  });

  it("prefills economy preset with lightest discovered model and concurrency 1", async () => {
    const user = userEvent.setup();
    applyRelayTeamTierMock.mockResolvedValue({
      tier_name: "economy",
      updated_agents: relayAgents,
      agents: relayAgents,
    });

    renderCard();

    await user.click(screen.getByRole("button", { name: /Economy/i }));
    await user.click(screen.getByRole("button", { name: "Apply tier" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(
      within(dialog).getByRole("button", { name: "Confirm switch" }),
    );

    await waitFor(() => {
      expect(applyRelayTeamTierMock).toHaveBeenCalledWith({
        tier_name: "economy",
        roles: {
          manager: {
            runtime_id: "rt-a",
            model: "alpha-lite",
            max_concurrent_tasks: 1,
          },
          lead: {
            runtime_id: "rt-a",
            model: "alpha-lite",
            max_concurrent_tasks: 1,
          },
          coder: {
            runtime_id: "rt-a",
            model: "alpha-lite",
            max_concurrent_tasks: 1,
          },
          reviewer: {
            runtime_id: "rt-a",
            model: "alpha-lite",
            max_concurrent_tasks: 1,
          },
        },
      });
    });
  });

  it("switches tier badge to custom when user adjusts a single role concurrency", async () => {
    const user = userEvent.setup();
    renderCard();

    await user.click(screen.getByRole("button", { name: /Flagship/i }));
    expect(
      screen.getByRole("button", { name: /Flagship/i }),
    ).toHaveAttribute("aria-pressed", "true");

    await user.click(
      screen.getByRole("button", { name: "Set Coder parallel tasks to 4" }),
    );
    expect(
      screen.getByRole("button", { name: /Flagship/i }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Custom")).toBeInTheDocument();
  });

  it("delivers success toast and onApplied even if unmounted before the request settles", async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    let resolveRequest!: (value: ApplyRelayTeamTierResponse) => void;
    applyRelayTeamTierMock.mockReturnValue(
      new Promise<ApplyRelayTeamTierResponse>((resolve) => {
        resolveRequest = resolve;
      }),
    );

    const { unmount } = renderCard({ onApplied });

    await user.click(screen.getByRole("button", { name: /Economy/i }));
    await user.click(screen.getByRole("button", { name: "Apply tier" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(
      within(dialog).getByRole("button", { name: "Confirm switch" }),
    );

    await waitFor(() => {
      expect(applyRelayTeamTierMock).toHaveBeenCalledTimes(1);
    });

    unmount();

    const response: ApplyRelayTeamTierResponse = {
      tier_name: "economy",
      updated_agents: relayAgents,
      agents: relayAgents,
    };
    await act(async () => {
      resolveRequest(response);
    });

    await waitFor(() => {
      expect(onApplied).toHaveBeenCalledWith(response);
      expect(toastSuccessMock).toHaveBeenCalledTimes(1);
    });
  });

  it("shows error toast when the request rejects after unmount", async () => {
    const user = userEvent.setup();
    let rejectRequest!: (err: Error) => void;
    applyRelayTeamTierMock.mockReturnValue(
      new Promise<ApplyRelayTeamTierResponse>((_resolve, reject) => {
        rejectRequest = reject;
      }),
    );

    const { unmount } = renderCard();

    await user.click(screen.getByRole("button", { name: /Balanced/i }));
    await user.click(screen.getByRole("button", { name: "Apply tier" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(
      within(dialog).getByRole("button", { name: "Confirm switch" }),
    );

    await waitFor(() => {
      expect(applyRelayTeamTierMock).toHaveBeenCalledTimes(1);
    });

    unmount();

    await act(async () => {
      rejectRequest(new Error("reviewer model invalid"));
    });

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("reviewer model invalid");
    });
  });

  it("disables controls and explains restriction when canManage is false", () => {
    renderCard({ canManage: false });

    expect(
      screen.getByText("Only workspace owners and admins can switch team tiers."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Economy/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Apply tier" })).toBeDisabled();
  });

  it("clears model when balanced switches an agent from an offline runtime to an online runtime without models", async () => {
    const user = userEvent.setup();
    const emptyOnline = makeRuntime("rt-empty", "Empty Online", "codex", "online");
    const offlineCoder = makeRelayAgent(
      "ag-coder",
      "relay_coder",
      "Coder",
      "rt-off",
      "old-claude-model",
      1,
    );
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    queryClient.setQueryData(runtimeModelsKeys.forRuntime("rt-empty"), {
      supported: false,
      models: [],
    });
    applyRelayTeamTierMock.mockResolvedValue({
      tier_name: "balanced",
      updated_agents: [offlineCoder],
      agents: [offlineCoder],
    });

    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <RelayTeamTierCard
          agents={[offlineCoder]}
          runtimes={[runtimeOffline, emptyOnline]}
          canManage
          wsId="ws-1"
        />
      </QueryClientProvider>,
      { locale: "en" },
    );

    await user.click(screen.getByRole("button", { name: /Balanced/i }));
    await user.click(screen.getByRole("button", { name: "Apply tier" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(
      within(dialog).getByRole("button", { name: "Confirm switch" }),
    );

    await waitFor(() => {
      expect(applyRelayTeamTierMock).toHaveBeenCalledWith({
        tier_name: "balanced",
        roles: {
          coder: {
            runtime_id: "rt-empty",
            model: "",
            max_concurrent_tasks: 2,
          },
        },
      });
    });
  });

  it("renders Chinese copy under zh-Hans locale", () => {
    renderCard({}, "zh-Hans");

    expect(screen.getByText("8+2 团队火力档位切换")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /经济快跑/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /全能均衡/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /异构攻坚/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "应用档位" })).toBeInTheDocument();
  });
});
