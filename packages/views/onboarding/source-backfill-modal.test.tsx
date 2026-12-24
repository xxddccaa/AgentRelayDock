import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { useDevPromptStore, useSessionPromptStore } from "@multica/core/session-prompt";
import enCommon from "../locales/en/common.json";
import enOnboarding from "../locales/en/onboarding.json";

const TEST_RESOURCES = { en: { common: enCommon, onboarding: enOnboarding } };

const { mockUser, mockSaveQuestionnaire, mockWorkspace, mockListIssues } =
  vi.hoisted(() => ({
    mockUser: { value: null as null | Record<string, unknown> },
    mockSaveQuestionnaire: vi.fn(),
    mockWorkspace: {
      value: { id: "ws-1", slug: "ws-1" } as null | { id: string; slug: string },
    },
    mockListIssues: vi.fn(),
  }));

vi.mock("@multica/core/auth", async () => {
  const actual =
    await vi.importActual<typeof import("@multica/core/auth")>(
      "@multica/core/auth",
    );
  const useAuthStore = Object.assign(
    (selector: (s: { user: unknown }) => unknown) =>
      selector({ user: mockUser.value }),
    { getState: () => ({ user: mockUser.value }) },
  );
  return { ...actual, useAuthStore };
});

vi.mock("@multica/core/onboarding", async () => {
  const actual =
    await vi.importActual<typeof import("@multica/core/onboarding")>(
      "@multica/core/onboarding",
    );
  return { ...actual, saveQuestionnaire: mockSaveQuestionnaire };
});

vi.mock("@multica/core/paths", async () => {
  const actual =
    await vi.importActual<typeof import("@multica/core/paths")>(
      "@multica/core/paths",
    );
  return { ...actual, useCurrentWorkspace: () => mockWorkspace.value };
});

vi.mock("@multica/core/api", async () => {
  const actual =
    await vi.importActual<typeof import("@multica/core/api")>(
      "@multica/core/api",
    );
  return {
    ...actual,
    api: {
      ...actual.api,
      listIssues: mockListIssues,
    },
  };
});

import { SourceBackfillModal } from "./source-backfill-modal";

function renderModal() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <SourceBackfillModal />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockSaveQuestionnaire.mockReset();
  mockListIssues.mockReset();
  mockListIssues.mockResolvedValue({ issues: [], total: 10 });
  mockWorkspace.value = { id: "ws-1", slug: "ws-1" };
  mockUser.value = {
    id: "u1",
    onboarded_at: "2026-01-01T00:00:00Z",
    onboarding_questionnaire: { source: [] },
  };
  useSessionPromptStore.setState({ prompted: false, surveyPending: false });
  useDevPromptStore.setState({ request: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SourceBackfillModal (disabled)", () => {
  it("never renders or queries issue counts for an eligible user", () => {
    const { container } = renderModal();
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText(/How did you hear about Multica/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockListIssues).not.toHaveBeenCalled();
    expect(mockSaveQuestionnaire).not.toHaveBeenCalled();
    expect(useSessionPromptStore.getState().surveyPending).toBe(false);
  });

  it("never opens after an entrance delay when reduced motion is off", async () => {
    vi.useFakeTimers();
    renderModal();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.queryByText(/How did you hear about Multica/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockListIssues).not.toHaveBeenCalled();
    expect(useSessionPromptStore.getState().surveyPending).toBe(false);
  });

  it("ignores dev toolbar survey triggers", () => {
    renderModal();
    act(() => useDevPromptStore.getState().trigger("survey"));
    expect(screen.queryByText(/How did you hear about Multica/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(useSessionPromptStore.getState().surveyPending).toBe(false);
  });
});
