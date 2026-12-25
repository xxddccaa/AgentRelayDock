// @vitest-environment jsdom

import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import { I18nProvider } from "@multica/core/i18n/react";
import {
  skillDetailOptions,
  workspaceKeys,
} from "@multica/core/workspace/queries";
import type { Skill } from "@multica/core/types";
import enCommon from "../../locales/en/common.json";
import enSkills from "../../locales/en/skills.json";
import zhCommon from "../../locales/zh-Hans/common.json";
import zhSkills from "../../locales/zh-Hans/skills.json";
import { PitfallLearnDialog } from "./pitfall-learn-dialog";

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/api", () => ({
  api: {
    createSkill: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

const RESOURCES = {
  en: { common: enCommon, skills: enSkills },
  "zh-Hans": { common: zhCommon, skills: zhSkills },
};

function makeSkill(overrides: Partial<Skill> = {}): Skill {
  return {
    id: "skill-101",
    workspace_id: "ws-1",
    name: "review-pitfalls",
    description: "Review checklist",
    content: "# review-pitfalls",
    config: {},
    files: [],
    created_by: "user-1",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    ...overrides,
  };
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
}

function renderDialog({
  locale = "en",
  qc = makeQueryClient(),
  onOpenChange = vi.fn(),
  onCreated = vi.fn(),
}: {
  locale?: "en" | "zh-Hans";
  qc?: QueryClient;
  onOpenChange?: (open: boolean) => void;
  onCreated?: (skill: Skill) => void;
} = {}) {
  const result = render(
    <QueryClientProvider client={qc}>
      <I18nProvider resources={RESOURCES} locale={locale}>
        <PitfallLearnDialog
          open
          onOpenChange={onOpenChange}
          onCreated={onCreated}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, qc, onOpenChange, onCreated };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("PitfallLearnDialog", () => {
  it("keeps en and zh-Hans pitfall_learn locale keys in parity", () => {
    const enKeys = Object.keys(enSkills.pitfall_learn).sort();
    const zhKeys = Object.keys(zhSkills.pitfall_learn).sort();
    expect(zhKeys).toEqual(enKeys);
  });

  it("extracts rules, redacts secrets, updates live preview, and toggles selection", async () => {
    const user = userEvent.setup();
    renderDialog();

    const saveButton = screen.getByRole("button", { name: "Save as skill" });
    expect(saveButton).toBeDisabled();

    await user.type(screen.getByLabelText("Skill name"), "review-pitfalls");
    fireEvent.change(screen.getByLabelText("Review feedback"), {
      target: {
        value:
          "- [A] Wait for server response before closing.\n- [B2] Remove sk-1234567890abcdef from /Users/alice/repo/a.ts",
      },
    });

    expect(screen.getByText("Extracted rules (2/2)")).toBeInTheDocument();
    const preview = screen.getByTestId("pitfall-skill-preview");
    expect(preview).toHaveTextContent("[A] Wait for server response before closing.");
    expect(preview).toHaveTextContent("[B2] Remove [REDACTED_TOKEN] from <home>/repo/a.ts");
    expect(preview).not.toHaveTextContent("sk-1234567890");
    expect(preview).not.toHaveTextContent("/Users/alice");
    expect(saveButton).toBeEnabled();

    const firstRuleCheckbox = screen.getByRole("checkbox", {
      name: /Wait for server response/,
    });
    await user.click(firstRuleCheckbox);
    expect(screen.getByText("Extracted rules (1/2)")).toBeInTheDocument();
    expect(preview).not.toHaveTextContent("Wait for server response");

    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByText("Extracted rules (0/2)")).toBeInTheDocument();
    expect(saveButton).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByText("Extracted rules (2/2)")).toBeInTheDocument();
    expect(saveButton).toBeEnabled();
  });

  it("waits for server confirmation before closing, seeding cache, invalidating queries, and toasting", async () => {
    const user = userEvent.setup();
    let finish!: (skill: Skill) => void;
    vi.mocked(api.createSkill).mockImplementation(
      () => new Promise<Skill>((resolve) => (finish = resolve)),
    );

    const qc = makeQueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();

    renderDialog({ qc, onOpenChange, onCreated });

    await user.type(screen.getByLabelText("Skill name"), "review-pitfalls");
    await user.type(screen.getByLabelText("Description"), "Pre-merge rules");
    fireEvent.change(screen.getByLabelText("Review feedback"), {
      target: { value: "- [A] Validate response schema before rendering." },
    });
    await user.click(screen.getByRole("button", { name: "Save as skill" }));

    await waitFor(() => expect(api.createSkill).toHaveBeenCalledTimes(1));
    expect(api.createSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "review-pitfalls",
        description: "Pre-merge rules",
        content: expect.stringContaining(
          "- [ ] [A] Validate response schema before rendering.",
        ),
      }),
    );

    // Must not close or seed cache before the server resolves (no optimistic create).
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(qc.getQueryData(skillDetailOptions("ws-1", "skill-101").queryKey)).toBeUndefined();
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();

    const created = makeSkill();
    await act(async () => finish(created));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onCreated).toHaveBeenCalledWith(created);
    expect(qc.getQueryData(skillDetailOptions("ws-1", "skill-101").queryKey)).toEqual(created);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: workspaceKeys.skills("ws-1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: workspaceKeys.agents("ws-1"),
    });
    expect(toast.success).toHaveBeenCalledWith("Pitfall skill saved");
  });

  it("keeps inputs and shows conflict hint when createSkill fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createSkill).mockRejectedValue(
      new Error("409: a skill with this name already exists"),
    );

    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    renderDialog({ onOpenChange, onCreated });

    await user.type(screen.getByLabelText("Skill name"), "existing-skill");
    fireEvent.change(screen.getByLabelText("Review feedback"), {
      target: { value: "- [B1] Avoid unguarded query writes." },
    });
    await user.click(screen.getByRole("button", { name: "Save as skill" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("a skill with this name already exists");
    expect(alert).toHaveTextContent("Try a different name and submit again.");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Skill name")).toHaveValue("existing-skill");
    expect(toast.error).toHaveBeenCalledWith(
      "409: a skill with this name already exists",
    );
  });

  it("still toasts and updates cache when unmounted before createSkill resolves", async () => {
    const user = userEvent.setup();
    let finish!: (skill: Skill) => void;
    vi.mocked(api.createSkill).mockImplementation(
      () => new Promise<Skill>((resolve) => (finish = resolve)),
    );

    const qc = makeQueryClient();
    const onCreated = vi.fn();
    const onOpenChange = vi.fn();

    function Host() {
      const [mounted, setMounted] = useState(true);
      return (
        <QueryClientProvider client={qc}>
          <I18nProvider resources={RESOURCES} locale="en">
            {mounted ? (
              <>
                <PitfallLearnDialog
                  open
                  onOpenChange={onOpenChange}
                  onCreated={onCreated}
                />
                <button type="button" onClick={() => setMounted(false)}>
                  Dismiss host
                </button>
              </>
            ) : (
              <span>Unmounted</span>
            )}
          </I18nProvider>
        </QueryClientProvider>
      );
    }

    render(<Host />);
    await user.type(screen.getByLabelText("Skill name"), "review-pitfalls");
    fireEvent.change(screen.getByLabelText("Review feedback"), {
      target: { value: "- [A] Persist errors on unmount." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save as skill" }));
    await waitFor(() => expect(api.createSkill).toHaveBeenCalledTimes(1));

    // Unmount dialog host before request settles (background button is aria-hidden while modal is open).
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss host", hidden: true }),
    );
    expect(screen.getByText("Unmounted")).toBeInTheDocument();

    const created = makeSkill();
    await act(async () => finish(created));

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Pitfall skill saved"),
    );
    expect(qc.getQueryData(skillDetailOptions("ws-1", "skill-101").queryKey)).toEqual(created);
    expect(onCreated).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("still reports error toast when unmounted before createSkill rejects", async () => {
    const user = userEvent.setup();
    let rejectRequest!: (err: Error) => void;
    vi.mocked(api.createSkill).mockImplementation(
      () =>
        new Promise<Skill>((_resolve, reject) => {
          rejectRequest = reject;
        }),
    );

    const qc = makeQueryClient();
    const { unmount } = renderDialog({ qc });

    await user.type(screen.getByLabelText("Skill name"), "review-pitfalls");
    fireEvent.change(screen.getByLabelText("Review feedback"), {
      target: { value: "- [A] Surface rejection even after unmount." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save as skill" }));
    await waitFor(() => expect(api.createSkill).toHaveBeenCalledTimes(1));

    unmount();

    await act(async () => rejectRequest(new Error("Server unavailable")));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Server unavailable"),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("renders Chinese copy and Chinese SKILL.md preview in zh-Hans locale", () => {
    renderDialog({ locale: "zh-Hans" });

    expect(
      screen.getByRole("heading", { name: "从评审沉淀避坑 Skill" }),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("评审返工记录"), {
      target: { value: "- [B2] 禁止提交本地凭据。" },
    });
    const preview = screen.getByTestId("pitfall-skill-preview");
    expect(preview).toHaveTextContent("## 核对清单");
    expect(preview).toHaveTextContent("- [ ] [B2] 禁止提交本地凭据。");
  });

  it("overrides DialogFooter negative margins and constrains horizontal overflow", () => {
    renderDialog();

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("min-w-0", "overflow-hidden");

    const scrollArea = dialog.querySelector(".overflow-y-auto");
    expect(scrollArea).not.toBeNull();
    expect(scrollArea).toHaveClass("min-w-0", "overflow-x-hidden");

    const preview = screen.getByTestId("pitfall-skill-preview");
    expect(preview).toHaveClass("min-w-0", "overflow-x-hidden", "break-words");

    const footer = dialog.querySelector('[data-slot="dialog-footer"]');
    expect(footer).not.toBeNull();
    expect(footer).toHaveClass("mx-0", "mb-0");
    expect(footer).not.toHaveClass("-mx-4");
    expect(footer).not.toHaveClass("-mb-4");
  });
});
