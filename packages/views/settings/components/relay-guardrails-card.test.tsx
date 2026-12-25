import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SupportedLocale } from "@multica/core/i18n";
import { I18nProvider } from "@multica/core/i18n/react";
import type { Workspace } from "@multica/core/types";
import enCommon from "../../locales/en/common.json";
import enSettings from "../../locales/en/settings.json";
import zhCommon from "../../locales/zh-Hans/common.json";
import zhSettings from "../../locales/zh-Hans/settings.json";

const mockUpdateWorkspace = vi.hoisted(() => vi.fn());
const mockSetQueryData = vi.hoisted(() => vi.fn());
const mockCopyText = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
  }),
}));

vi.mock("@multica/core/api", () => ({
  api: {
    updateWorkspace: mockUpdateWorkspace,
  },
}));

vi.mock("@multica/core/workspace/queries", () => ({
  workspaceKeys: { list: () => ["workspaces"] },
}));

vi.mock("@multica/ui/lib/clipboard", () => ({
  copyText: mockCopyText,
}));

vi.mock("sonner", () => ({
  toast: {
    success: mockToastSuccess,
    error: mockToastError,
  },
}));

import { RelayGuardrailsCard } from "./relay-guardrails-card";

const TEST_RESOURCES = {
  en: { common: enCommon, settings: enSettings },
  "zh-Hans": { common: zhCommon, settings: zhSettings },
};

function makeWrapper(locale: SupportedLocale = "en") {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <I18nProvider locale={locale} resources={TEST_RESOURCES}>
        {children}
      </I18nProvider>
    );
  };
}

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    name: "Alpha",
    slug: "alpha",
    description: null,
    context: null,
    settings: {},
    repos: [],
    issue_prefix: "ALP",
    avatar_url: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("RelayGuardrailsCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCopyText.mockResolvedValue(true);
    mockUpdateWorkspace.mockImplementation(
      async (_id: string, payload: { settings: Record<string, unknown> }) =>
        makeWorkspace({ settings: payload.settings }),
    );
  });

  it("handles undefined, null, and non-object workspace.settings safely", () => {
    const cases: unknown[] = [undefined, null, "invalid", []];
    for (const settings of cases) {
      const { unmount } = render(
        <RelayGuardrailsCard
          workspace={makeWorkspace({ settings: settings as Record<string, unknown> })}
          canManage
        />,
        { wrapper: makeWrapper("en") },
      );
      expect(screen.getByTestId("relay-guardrails-card")).toBeInTheDocument();
      expect(screen.getByPlaceholderText("5")).toHaveValue(null);
      expect(screen.getByPlaceholderText("90")).toHaveValue(null);
      expect(screen.getByText("No protected paths configured.")).toBeInTheDocument();
      unmount();
    }
  });

  it("loads existing values and masks the saved webhook URL by default", () => {
    const workspace = makeWorkspace({
      settings: {
        theme: "dark",
        relay_guardrails: {
          max_cost_usd: 12.5,
          max_duration_minutes: 60,
          protected_paths: ["migrations/"],
          webhook_url: "https://hooks.example.com/secret/token?k=1",
        },
      },
    });
    render(<RelayGuardrailsCard workspace={workspace} canManage />, {
      wrapper: makeWrapper("en"),
    });

    expect(screen.getByLabelText("Per-relay cost ceiling (USD)")).toHaveValue(12.5);
    expect(screen.getByLabelText("Per-relay duration ceiling (minutes)")).toHaveValue(60);
    expect(screen.getByTestId("protected-path-item")).toHaveTextContent("migrations/");
    expect(screen.getByTestId("webhook-masked-value")).toHaveTextContent(
      "https://hooks.example.com/••••••",
    );
    expect(screen.queryByText(/secret\/token/)).toBeNull();
  });

  it("blocks negative budget and duration inputs from saving", async () => {
    const user = userEvent.setup();
    render(<RelayGuardrailsCard workspace={makeWorkspace()} canManage />, {
      wrapper: makeWrapper("en"),
    });

    const costInput = screen.getByLabelText("Per-relay cost ceiling (USD)");
    const durationInput = screen.getByLabelText("Per-relay duration ceiling (minutes)");
    const saveBtn = screen.getByRole("button", { name: "Save guardrails" });

    fireEvent.change(costInput, { target: { value: "-2" } });
    expect(costInput).toHaveAttribute("aria-invalid", "true");
    expect(saveBtn).toBeDisabled();

    fireEvent.change(costInput, { target: { value: "5" } });
    fireEvent.change(durationInput, { target: { value: "-10" } });
    expect(durationInput).toHaveAttribute("aria-invalid", "true");
    expect(saveBtn).toBeDisabled();

    await user.click(saveBtn);
    expect(mockUpdateWorkspace).not.toHaveBeenCalled();
  });

  it("supports adding, deduping, skipping blank, presets, and removing protected paths", async () => {
    const user = userEvent.setup();
    render(<RelayGuardrailsCard workspace={makeWorkspace()} canManage />, {
      wrapper: makeWrapper("en"),
    });

    const pathInput = screen.getByLabelText("Protected paths");
    const addBtn = screen.getByRole("button", { name: "Add protected path" });

    await user.type(pathInput, "   ");
    expect(addBtn).toBeDisabled();

    await user.clear(pathInput);
    await user.type(pathInput, "  secrets/  ");
    await user.click(addBtn);
    expect(screen.getAllByTestId("protected-path-item")).toHaveLength(1);
    expect(screen.getByText("secrets/")).toBeInTheDocument();

    // Duplicate input should not add another chip
    await user.type(pathInput, "secrets/");
    await user.click(addBtn);
    expect(screen.getAllByTestId("protected-path-item")).toHaveLength(1);

    // One-click presets
    await user.click(screen.getByRole("button", { name: "migrations/" }));
    await user.click(screen.getByRole("button", { name: "server/internal/auth/" }));
    await user.click(screen.getByRole("button", { name: "scripts/dock-engine.sh" }));
    expect(screen.getAllByTestId("protected-path-item")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "migrations/" })).toBeDisabled();

    // Remove a path
    await user.click(screen.getByRole("button", { name: "Remove path secrets/" }));
    expect(screen.getAllByTestId("protected-path-item")).toHaveLength(3);
    expect(screen.queryByText("secrets/")).toBeNull();
  });

  it("validates webhook URLs and merges settings safely on save without overwriting sibling keys", async () => {
    const user = userEvent.setup();
    const workspace = makeWorkspace({
      settings: {
        theme: "dark",
        feature_flags: { beta: true },
      },
    });
    render(<RelayGuardrailsCard workspace={workspace} canManage />, {
      wrapper: makeWrapper("en"),
    });

    const costInput = screen.getByLabelText("Per-relay cost ceiling (USD)");
    const durationInput = screen.getByLabelText("Per-relay duration ceiling (minutes)");
    const webhookInput = screen.getByLabelText("Notification Webhook URL");
    const saveBtn = screen.getByRole("button", { name: "Save guardrails" });

    await user.type(costInput, "5");
    await user.type(durationInput, "90");
    await user.click(screen.getByRole("button", { name: "migrations/" }));

    // Invalid http non-localhost webhook
    await user.type(webhookInput, "http://example.com/hook");
    expect(webhookInput).toHaveAttribute("aria-invalid", "true");
    expect(saveBtn).toBeDisabled();

    // Valid localhost http webhook
    await user.clear(webhookInput);
    await user.type(webhookInput, "http://127.0.0.1:8080/relay");
    expect(webhookInput).toHaveAttribute("aria-invalid", "false");
    expect(saveBtn).toBeEnabled();

    await user.click(saveBtn);

    await waitFor(() => {
      expect(mockUpdateWorkspace).toHaveBeenCalledWith("ws-1", {
        settings: {
          theme: "dark",
          feature_flags: { beta: true },
          relay_guardrails: {
            max_cost_usd: 5,
            max_duration_minutes: 90,
            protected_paths: ["migrations/"],
            webhook_url: "http://127.0.0.1:8080/relay",
          },
        },
      });
    });

    expect(mockSetQueryData).toHaveBeenCalledWith(["workspaces"], expect.any(Function));
    expect(mockToastSuccess).toHaveBeenCalledWith("Overnight relay guardrails saved.");
    // Masked again after save
    expect(screen.getByTestId("webhook-masked-value")).toHaveTextContent(
      "http://127.0.0.1:8080/••••••",
    );
  });

  it("shows an error toast when saving fails", async () => {
    const user = userEvent.setup();
    mockUpdateWorkspace.mockRejectedValueOnce(new Error("boom"));
    render(<RelayGuardrailsCard workspace={makeWorkspace()} canManage />, {
      wrapper: makeWrapper("en"),
    });

    await user.type(screen.getByLabelText("Per-relay cost ceiling (USD)"), "8");
    await user.click(screen.getByRole("button", { name: "Save guardrails" }));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("boom");
    });
  });

  it("copies recommended environment variables and reports success or failure", async () => {
    const user = userEvent.setup();
    const workspace = makeWorkspace({
      settings: {
        relay_guardrails: {
          max_cost_usd: 7,
          max_duration_minutes: 45,
          protected_paths: ["migrations/", "scripts/dock-engine.sh"],
          webhook_url: "https://hooks.example.com/relay",
        },
      },
    });
    render(<RelayGuardrailsCard workspace={workspace} canManage />, {
      wrapper: makeWrapper("en"),
    });

    await user.click(screen.getByRole("button", { name: "Copy env config" }));
    expect(mockCopyText).toHaveBeenCalledWith(
      [
        "export MULTICA_RELAY_MAX_COST_USD=7",
        "export MULTICA_RELAY_MAX_DURATION_MINUTES=45",
        "export MULTICA_RELAY_PROTECTED_PATHS='migrations/,scripts/dock-engine.sh'",
        "# webhook_url is read from workspace settings and pushed asynchronously on B2 blocks; env export is optional reference: export MULTICA_RELAY_WEBHOOK_URL='https://hooks.example.com/relay'",
      ].join("\n"),
    );
    expect(mockToastSuccess).toHaveBeenCalledWith("Copied relay environment config.");

    mockCopyText.mockResolvedValueOnce(false);
    await user.click(screen.getByRole("button", { name: /Copied|Copy env config/ }));
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("Copy failed. Check clipboard permissions.");
    });
  });

  it("renders read-only mode for regular members without edit controls", () => {
    const workspace = makeWorkspace({
      settings: {
        relay_guardrails: {
          max_cost_usd: 5,
          max_duration_minutes: 90,
          protected_paths: ["migrations/"],
          webhook_url: "https://hooks.example.com/private-hook",
        },
      },
    });
    render(<RelayGuardrailsCard workspace={workspace} canManage={false} />, {
      wrapper: makeWrapper("en"),
    });

    expect(screen.getByText("Read-only")).toBeInTheDocument();
    expect(screen.getByText("$5")).toBeInTheDocument();
    expect(screen.getByText("90 min")).toBeInTheDocument();
    expect(screen.getByText("migrations/")).toBeInTheDocument();
    expect(screen.getByTestId("webhook-masked-value")).toHaveTextContent(
      "https://hooks.example.com/••••••",
    );
    expect(screen.queryByRole("button", { name: "Save guardrails" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add protected path" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove path migrations/" })).toBeNull();
    expect(screen.queryByRole("button", { name: "scripts/dock-engine.sh" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy env config" })).toBeInTheDocument();
  });

  it("renders Chinese copy when locale starts with zh", () => {
    render(<RelayGuardrailsCard workspace={makeWorkspace()} canManage />, {
      wrapper: makeWrapper("zh-Hans"),
    });

    expect(screen.getByText("夜间无人值守安全锁")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存安全锁配置" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制环境变量配置" })).toBeInTheDocument();
  });
});
