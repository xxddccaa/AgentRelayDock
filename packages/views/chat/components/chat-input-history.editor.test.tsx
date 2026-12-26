import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentWorkspace } from "@multica/core/platform";
import { renderWithI18n } from "../../test/i18n";

const chatStorage = vi.hoisted(() => ({
  values: new Map<string, string>(),
}));

vi.mock("@multica/core/api", () => ({
  api: { uploadFile: vi.fn() },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { info: vi.fn(), error: vi.fn(), success: vi.fn() }),
}));

vi.mock("../../voice", () => ({
  useComposerVoice: () => ({
    showStrip: false,
    rootRef: () => {},
    onFocusCapture: () => {},
  }),
  VoiceErrorRow: () => null,
  VoiceHud: () => null,
  VoiceMicButton: () => null,
  VoiceSetupDialog: () => null,
  VoiceStrip: () => null,
}));

vi.mock("../../projects/components/project-picker", () => ({
  ProjectPicker: () => null,
}));

vi.mock("@multica/core/chat", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/chat")>("@multica/core/chat");
  const store = actual.createChatStore({
    storage: {
      getItem: (key) => chatStorage.values.get(key) ?? null,
      setItem: (key, value) => {
        chatStorage.values.set(key, value);
      },
      removeItem: (key) => {
        chatStorage.values.delete(key);
      },
    },
  });
  return { ...actual, useChatStore: store };
});

import { ChatInput } from "./chat-input";
import { useChatStore } from "@multica/core/chat";

const flush = () => new Promise((resolve) => queueMicrotask(() => resolve(null)));

const clients: QueryClient[] = [];

beforeEach(async () => {
  chatStorage.values.clear();
  setCurrentWorkspace("acme", "ws_a");
  await flush();
  useChatStore.setState({
    activeSessionId: null,
    selectedAgentId: "agent-1",
    inputDrafts: {},
    inputDraftAttachments: {},
    inputHistory: [],
  });
});

afterEach(() => {
  clients.splice(0).forEach((client) => client.clear());
});

async function mountComposer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  clients.push(client);
  const view = renderWithI18n(
    <QueryClientProvider client={client}>
      <ChatInput onSend={vi.fn(async () => true)} agentName="Multica" />
    </QueryClientProvider>,
  );
  const dom = await waitFor(() => {
    const element = view.container.querySelector<HTMLElement & { editor: Editor }>(".ProseMirror");
    expect(element?.editor).toBeDefined();
    return element!;
  });
  return { ...view, dom, editor: dom.editor };
}

async function typeAtEnd(editor: Editor, text: string) {
  await act(async () => {
    const end = editor.state.doc.content.size - 1;
    editor.commands.setTextSelection(end);
    editor.view.dispatch(editor.state.tr.insertText(text));
    editor.commands.setTextSelection(end + text.length);
  });
}

function pressHistory(dom: HTMLElement, key: "ArrowUp" | "ArrowDown") {
  fireEvent.keyDown(dom, { key });
}

function pressUndo(dom: HTMLElement) {
  const modifier = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(dom, { key: "z", ...modifier });
}

function pressRedo(dom: HTMLElement) {
  const modifier = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(dom, { key: "z", shiftKey: true, ...modifier });
}

describe("ChatInput history undo isolation (real editor)", () => {
  it("keeps an Up/Down history round trip out of undo so Undo reverts the last typed edit", async () => {
    useChatStore.setState({
      inputHistory: ["recalled message"],
      inputDrafts: { __new__: "base" },
    });
    const { dom, editor } = await mountComposer();
    expect(editor.getText()).toBe("base");

    await typeAtEnd(editor, "!");
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!"));

    pressHistory(dom, "ArrowUp");
    await waitFor(() => expect(editor.getText()).toBe("recalled message"));

    pressHistory(dom, "ArrowDown");
    await waitFor(() => expect(editor.getText()).toBe("base!"));

    pressUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base"));
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base"));

    pressRedo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base!"));
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!"));
  });

  it("cannot undo a previous workspace's recalled document into the new workspace draft", async () => {
    useChatStore.setState({
      inputHistory: ["A recalled"],
      inputDrafts: { __new__: "A draft" },
    });
    const { dom, editor } = await mountComposer();
    expect(editor.getText()).toBe("A draft");

    pressHistory(dom, "ArrowUp");
    await waitFor(() => expect(editor.getText()).toBe("A recalled"));

    await act(async () => {
      setCurrentWorkspace("beta", "ws_b");
      await flush();
    });
    await waitFor(() => expect(editor.getText()).toBe(""));
    expect(useChatStore.getState().inputDrafts["__new__"] ?? "").toBe("");

    pressUndo(dom);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });

    expect(editor.getText()).toBe("");
    expect(useChatStore.getState().inputDrafts["__new__"] ?? "").toBe("");

    await typeAtEnd(editor, "B edit");
    pressUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe(""));
  });
});
