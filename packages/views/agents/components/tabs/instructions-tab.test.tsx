// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Agent, AgentRelayPresetResponse } from "@multica/core/types";
import { renderWithI18n } from "../../../test/i18n";
import { InstructionsTab } from "./instructions-tab";

const { getAgentRelayPresetMock, resetAgentRelayPresetMock } = vi.hoisted(
  () => ({
    getAgentRelayPresetMock: vi.fn(),
    resetAgentRelayPresetMock: vi.fn(),
  }),
);

vi.mock("@multica/core/api", () => ({
  api: {
    getAgentRelayPreset: getAgentRelayPresetMock,
    resetAgentRelayPreset: resetAgentRelayPresetMock,
  },
}));

const baseAgent: Agent = {
  id: "agent-1",
  workspace_id: "ws-1",
  runtime_id: "runtime-1",
  name: "Reviewer",
  description: "",
  instructions: "Review carefully.",
  conversation_starters: [{ label: "Review a PR", prompt: "Review it." }],
  avatar_url: null,
  runtime_mode: "local",
  runtime_config: {},
  custom_args: [],
  visibility: "workspace",
  permission_mode: "public_to",
  invocation_targets: [{ target_type: "workspace", target_id: null }],
  status: "idle",
  max_concurrent_tasks: 1,
  model: "",
  owner_id: "user-1",
  skills: [],
  created_at: "2026-08-24T00:00:00Z",
  updated_at: "2026-08-24T00:00:00Z",
  archived_at: null,
  archived_by: null,
};

const relayCoderAgent: Agent = {
  ...baseAgent,
  id: "relay-coder-1",
  name: "Coder",
  system_key: "relay_coder",
  instructions: "My customized coder prompt.",
};

const officialPresetResponse: AgentRelayPresetResponse = {
  system_key: "relay_coder",
  preset_instructions: "Official coder preset instructions.",
  current_instructions: "My customized coder prompt.",
  matches_preset: false,
};

function tab(
  agent: Agent,
  onSave = vi.fn().mockResolvedValue(undefined),
  onPresetReset?: (updated: Agent) => void,
) {
  return (
    <InstructionsTab
      agent={agent}
      onSave={onSave}
      onPresetReset={onPresetReset}
    />
  );
}

async function typeInstructions(text: string) {
  const user = userEvent.setup();
  const field = screen.getByLabelText("Instructions");
  await user.clear(field);
  await user.type(field, text);
  return user;
}

describe("InstructionsTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("saves only the instructions; starters live in General settings", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWithI18n(tab(baseAgent, onSave));

    expect(screen.queryByText("Conversation starters")).toBeNull();
    expect(getAgentRelayPresetMock).not.toHaveBeenCalled();
    const user = await typeInstructions("Updated instructions.");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledWith({
      instructions: "Updated instructions.",
    });
  });

  it("discards unsaved edits back to the saved instructions", async () => {
    renderWithI18n(tab(baseAgent));

    const user = await typeInstructions("Scratch that.");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Discard" }));

    expect(screen.getByLabelText("Instructions")).toHaveValue(
      "Review carefully.",
    );
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("counts characters and previews an empty prompt without an editor", async () => {
    renderWithI18n(tab({ ...baseAgent, instructions: "" }));

    expect(screen.getByText("0 characters")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("tab", { name: "Preview" }));

    expect(screen.queryByLabelText("Instructions")).toBeNull();
    expect(screen.getByText("Nothing to preview yet.")).toBeInTheDocument();
  });

  it("preserves an unsaved edit when the server copy changes", async () => {
    const { rerender } = renderWithI18n(tab(baseAgent));
    await typeInstructions("Local draft.");

    rerender(tab({ ...baseAgent, instructions: "Server-side change." }));

    expect(screen.getByLabelText("Instructions")).toHaveValue("Local draft.");
  });

  it("adopts a server change while the editor is clean", () => {
    const { rerender } = renderWithI18n(tab(baseAgent));

    rerender(tab({ ...baseAgent, instructions: "Server-side change." }));

    expect(screen.getByLabelText("Instructions")).toHaveValue(
      "Server-side change.",
    );
  });

  it("keeps submitted edits when an optimistic update rolls back", async () => {
    let rejectSave!: (reason?: unknown) => void;
    const onSave = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectSave = reject;
        }),
    );
    const { rerender } = renderWithI18n(tab(baseAgent, onSave));
    const user = await typeInstructions("Inspect the patch.");
    await user.click(screen.getByRole("button", { name: "Save" }));

    rerender(tab({ ...baseAgent, instructions: "Inspect the patch." }, onSave));
    rerender(tab(baseAgent, onSave));
    await act(async () => rejectSave(new Error("Update failed")));

    expect(screen.getByLabelText("Instructions")).toHaveValue(
      "Inspect the patch.",
    );
  });

  it("shows customized badge and toggles official preset comparison for 8+2 roles", async () => {
    getAgentRelayPresetMock.mockResolvedValue(officialPresetResponse);
    renderWithI18n(tab(relayCoderAgent));

    expect(await screen.findByText("Customized")).toBeInTheDocument();
    expect(getAgentRelayPresetMock).toHaveBeenCalledWith("relay-coder-1", "en");

    const user = userEvent.setup();
    const compareBtn = screen.getByRole("button", {
      name: "Compare with preset",
    });
    expect(compareBtn).toHaveAttribute("aria-expanded", "false");
    await user.click(compareBtn);

    expect(compareBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Current instructions")).toBeInTheDocument();
    expect(screen.getByText("Official preset")).toBeInTheDocument();
    expect(
      screen.getByText("Official coder preset instructions."),
    ).toBeInTheDocument();
  });

  it("shows matching badge and disables restore when instructions match the official preset", async () => {
    getAgentRelayPresetMock.mockResolvedValue({
      ...officialPresetResponse,
      current_instructions: officialPresetResponse.preset_instructions,
      matches_preset: true,
    });
    renderWithI18n(
      tab({
        ...relayCoderAgent,
        instructions: officialPresetResponse.preset_instructions,
      }),
    );

    expect(
      await screen.findByText("Matches official preset"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Restore official preset" }),
    ).toBeDisabled();
  });

  it("confirms reset, restores the official preset, and supports undoing in the same session", async () => {
    const updatedAgent: Agent = {
      ...relayCoderAgent,
      instructions: officialPresetResponse.preset_instructions,
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onPresetReset = vi.fn();
    getAgentRelayPresetMock.mockResolvedValue(officialPresetResponse);
    resetAgentRelayPresetMock.mockResolvedValue(updatedAgent);

    renderWithI18n(tab(relayCoderAgent, onSave, onPresetReset));

    expect(await screen.findByText("Customized")).toBeInTheDocument();
    const user = userEvent.setup();

    await user.click(
      screen.getByRole("button", { name: "Restore official preset" }),
    );
    expect(
      screen.getByText("Restore official preset?"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Restore preset" }));

    await waitFor(() => {
      expect(resetAgentRelayPresetMock).toHaveBeenCalledWith("relay-coder-1", {
        language: "en",
      });
    });
    expect(onPresetReset).toHaveBeenCalledWith(updatedAgent);
    expect(screen.getByLabelText("Instructions")).toHaveValue(
      officialPresetResponse.preset_instructions,
    );
    expect(screen.getByText("Matches official preset")).toBeInTheDocument();

    const undoBtn = screen.getByRole("button", { name: "Undo restore" });
    await user.click(undoBtn);

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        instructions: "My customized coder prompt.",
      });
    });
    expect(screen.getByLabelText("Instructions")).toHaveValue(
      "My customized coder prompt.",
    );
    expect(screen.getByText("Customized")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo restore" })).toBeNull();
  });

  it("renders Chinese relay preset labels and passes zh-Hans to the API", async () => {
    getAgentRelayPresetMock.mockResolvedValue(officialPresetResponse);
    renderWithI18n(tab(relayCoderAgent), { locale: "zh-Hans" });

    expect(await screen.findByText("已自定义")).toBeInTheDocument();
    expect(getAgentRelayPresetMock).toHaveBeenCalledWith(
      "relay-coder-1",
      "zh-Hans",
    );
    expect(
      screen.getByRole("button", { name: "查看官方预设对比" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "一键恢复官方预设" }),
    ).toBeInTheDocument();
  });

  it("degrades silently when the preset endpoint returns an error", async () => {
    getAgentRelayPresetMock.mockRejectedValue(new Error("404"));
    renderWithI18n(tab(relayCoderAgent));

    await waitFor(() => {
      expect(getAgentRelayPresetMock).toHaveBeenCalled();
    });
    expect(screen.queryByText("Official 8+2 preset")).toBeNull();
    expect(screen.getByLabelText("Instructions")).toHaveValue(
      "My customized coder prompt.",
    );
  });
});
