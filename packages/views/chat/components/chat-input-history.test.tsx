import { createRef, forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import { setCurrentWorkspace } from "@multica/core/platform";
import {
  attachmentToDraftUpload,
  clearRegisteredWorkspaceDrafts,
  resetAllRegisteredDrafts,
} from "@multica/core/drafts";
import type { Attachment } from "@multica/core/types";
import enCommon from "../../locales/en/common.json";
import enChat from "../../locales/en/chat.json";
import enEditor from "../../locales/en/editor.json";
import enIssues from "../../locales/en/issues.json";

const editorProps = vi.hoisted(() => ({
  last: null as null | Record<string, unknown>,
}));
const editorState = vi.hoisted(() => ({
  cleared: 0,
  focused: 0,
  adopted: [] as string[],
  deferUpdates: false,
  activeUploads: false,
  useRealEditor: false,
}));
const chatStorage = vi.hoisted(() => ({
  values: new Map<string, string>(),
  throwOnHistoryWrite: false,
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

vi.mock("../../editor", async () => {
  const actualContentEditor = await vi.importActual<typeof import("../../editor/content-editor")>(
    "../../editor/content-editor",
  );
  type LegacyContentEditorProps = {
    value?: string;
    defaultValue?: string;
    onUpdate?: (md: string) => void;
    placeholder?: string;
    onHistoryKey?: (
      direction: "prev" | "next",
      info: { isEmpty: boolean; atStart: boolean; atEnd: boolean },
    ) => boolean;
  };
  const LegacyContentEditor = forwardRef(function MockContentEditor(
    props: LegacyContentEditorProps,
    ref: React.Ref<unknown>,
  ) {
    const { value, defaultValue, onUpdate, placeholder, onHistoryKey } = props;
    editorProps.last = props as unknown as Record<string, unknown>;
    const initial = value ?? defaultValue ?? "";
    const textRef = useRef(initial);
    const [text, setTextState] = useState(initial);
    const lastValueRef = useRef(value);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const pendingUpdateRef = useRef<string | null>(null);

    const setText = (next: string) => {
      textRef.current = next;
      lastValueRef.current = next;
      setTextState(next);
    };

    useEffect(() => {
      if (value !== undefined && value !== lastValueRef.current) {
        lastValueRef.current = value;
        if (editorState.activeUploads) return;
        textRef.current = value;
        setTextState(value);
      }
    }, [value]);

    useImperativeHandle(ref, () => ({
      getMarkdown: () => textRef.current,
      clearContent: () => {
        pendingUpdateRef.current = null;
        editorState.cleared += 1;
        setText("");
      },
      blur: () => {},
      focus: (position?: string) => {
        editorState.focused += 1;
        if (position === "end") {
          const element = textareaRef.current;
          if (element) element.setSelectionRange(element.value.length, element.value.length);
        }
      },
      hasActiveUploads: () => editorState.activeUploads,
      flushPendingUpdate: () => {
        const pending = pendingUpdateRef.current;
        pendingUpdateRef.current = null;
        return pending;
      },
      adoptContent: (markdown: string) => {
        pendingUpdateRef.current = null;
        editorState.adopted.push(markdown);
        setText(markdown);
      },
      insertUploadPlaceholder: () => true,
      settleUploadPlaceholder: () => false,
      insertMarkdownAtEnd: (markdown: string) => {
        const next = textRef.current ? `${textRef.current}\n\n${markdown}` : markdown;
        setText(next);
        onUpdate?.(next);
        return true;
      },
    }));

    return (
      <textarea
        ref={textareaRef}
        data-testid="editor"
        value={text}
        placeholder={placeholder}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          if (editorState.deferUpdates) {
            pendingUpdateRef.current = next;
            return;
          }
          pendingUpdateRef.current = null;
          onUpdate?.(next);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          if (
            event.altKey ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.repeat ||
            event.nativeEvent.isComposing
          ) {
            return;
          }
          const target = event.currentTarget;
          if (target.selectionStart !== target.selectionEnd) return;
          const isEmpty = target.value.trim().length === 0;
          const singleLine = !target.value.includes("\n");
          const atStart = isEmpty || singleLine || target.selectionStart === 0;
          const atEnd = isEmpty || singleLine || target.selectionEnd === target.value.length;
          const handled = onHistoryKey?.(
            event.key === "ArrowUp" ? "prev" : "next",
            { isEmpty, atStart, atEnd },
          );
          if (handled) event.preventDefault();
        }}
      />
    );
  });
  const ContentEditor = forwardRef(function MockOrRealContentEditor(
    props: React.ComponentProps<typeof actualContentEditor.ContentEditor>,
    ref: React.Ref<import("../../editor/content-editor").ContentEditorRef>,
  ) {
    if (editorState.useRealEditor) {
      return <actualContentEditor.ContentEditor {...props} ref={ref} />;
    }
    return (
      <LegacyContentEditor
        {...(props as unknown as LegacyContentEditorProps)}
        ref={ref as unknown as React.Ref<unknown>}
      />
    );
  });
  return {
    ...(await vi.importActual<typeof import("../../editor/use-upload-gate")>(
      "../../editor/use-upload-gate",
    )),
    ...(await vi.importActual<typeof import("../../editor/use-composer-submit")>(
      "../../editor/use-composer-submit",
    )),
    useFileDropZone: () => ({ isDragOver: false, dropZoneProps: { "data-testid": "drop-zone" } }),
    FileDropOverlay: () => null,
    ContentEditor,
  };
});

vi.mock("@multica/core/chat", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/chat")>("@multica/core/chat");
  const store = actual.createChatStore({
    storage: {
      getItem: (key) => chatStorage.values.get(key) ?? null,
      setItem: (key, value) => {
        if (chatStorage.throwOnHistoryWrite && key.startsWith("multica:chat:input-history")) {
          throw new Error("QuotaExceededError");
        }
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
import { useCommentDraftStore } from "@multica/core/issues/stores";
import { composeAnnotatedReply } from "@multica/core/drafts/reply-annotation";
import {
  ContentEditor as RealContentEditor,
  type ContentEditorRef,
} from "../../editor/content-editor";

type ChatInputOnSend = React.ComponentProps<typeof ChatInput>["onSend"];

const INPUT_HISTORY_STORAGE_PREFIX = "multica:chat:input-history";
const flush = () => new Promise((resolve) => queueMicrotask(() => resolve(null)));

const TEST_RESOURCES = {
  en: { common: enCommon, chat: enChat, editor: enEditor, issues: enIssues },
};
const queryClients: QueryClient[] = [];

function makeQueryClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  queryClients.push(client);
  return client;
}

beforeEach(async () => {
  editorProps.last = null;
  editorState.cleared = 0;
  editorState.focused = 0;
  editorState.adopted = [];
  editorState.deferUpdates = false;
  editorState.activeUploads = false;
  editorState.useRealEditor = false;
  chatStorage.values.clear();
  chatStorage.throwOnHistoryWrite = false;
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
  queryClients.splice(0).forEach((client) => client.clear());
});

function renderInput(props: Partial<React.ComponentProps<typeof ChatInput>> = {}) {
  const onSend = props.onSend ?? vi.fn(async () => true);
  const view = render(
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <ChatInput onSend={onSend} agentName="Multica" {...props} />
    </I18nProvider>,
  );
  return { onSend, ...view };
}

function editor() {
  return screen.getByTestId("editor") as HTMLTextAreaElement;
}

function sendButton() {
  return screen.getByRole("button", { name: /^Send/ });
}

function pressHistoryKey(key: "ArrowUp" | "ArrowDown") {
  return fireEvent.keyDown(editor(), { key });
}

function setUploading(active: boolean) {
  act(() => {
    editorState.activeUploads = active;
    const onUploadingChange = editorProps.last?.onUploadingChange as
      | ((uploading: boolean) => void)
      | undefined;
    onUploadingChange?.(active);
  });
}

async function sendFromComposer(text: string) {
  fireEvent.change(editor(), { target: { value: text } });
  await waitFor(() => expect(sendButton()).not.toBeDisabled());
  await act(async () => {
    fireEvent.click(sendButton());
    await Promise.resolve();
  });
  await waitFor(() => expect(editor().value).toBe(""));
}

async function waitForEditorDom(container: HTMLElement) {
  return waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor: Editor }>(".ProseMirror");
    expect(element?.editor).toBeDefined();
    return element!;
  });
}

function renderRealInput(props: Partial<React.ComponentProps<typeof ChatInput>> = {}) {
  editorState.useRealEditor = true;
  const onSend = props.onSend ?? vi.fn<ChatInputOnSend>(async () => true);
  const client = makeQueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <ChatInput onSend={onSend} agentName="Multica" {...props} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { onSend, ...view };
}

async function mountRealComposer(props: Partial<React.ComponentProps<typeof ChatInput>> = {}) {
  const view = renderRealInput(props);
  const dom = await waitForEditorDom(view.container);
  return { ...view, dom, editor: dom.editor };
}

async function typeInRealEditor(editor: Editor, text: string) {
  await act(async () => {
    const end = editor.state.doc.content.size - 1;
    editor.commands.setTextSelection(end);
    editor.view.dispatch(editor.state.tr.insertText(text));
    editor.commands.setTextSelection(end + text.length);
  });
}

async function typeAtStartInRealEditor(editor: Editor, text: string) {
  await act(async () => {
    editor.commands.setTextSelection(1);
    editor.view.dispatch(editor.state.tr.insertText(text));
  });
}

async function replaceInRealEditor(editor: Editor, text: string) {
  await act(async () => {
    const end = editor.state.doc.content.size - 1;
    editor.commands.setTextSelection({ from: 1, to: end });
    editor.view.dispatch(editor.state.tr.insertText(text));
  });
}

function pressRealHistory(dom: HTMLElement, key: "ArrowUp" | "ArrowDown") {
  fireEvent.keyDown(dom, { key });
}

function pressRealUndo(dom: HTMLElement) {
  const modifier = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(dom, { key: "z", ...modifier });
}

function pressRealRedo(dom: HTMLElement) {
  const modifier = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(dom, { key: "z", shiftKey: true, ...modifier });
}

async function waitForDebounce(ms = 150) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function makeAttachment(id: string): Attachment {
  return {
    id,
    workspace_id: "ws_a",
    issue_id: null,
    comment_id: null,
    chat_session_id: null,
    chat_message_id: null,
    uploader_type: "member",
    uploader_id: "user-1",
    filename: `${id}.png`,
    url: `/uploads/${id}.png`,
    download_url: `/api/attachments/${id}/download`,
    markdown_url: `/api/attachments/${id}/download`,
    content_type: "image/png",
    size_bytes: 1,
    created_at: new Date(0).toISOString(),
  };
}

describe("ChatInput workspace input history", () => {
  it("records a sent message and recalls it with ArrowUp", async () => {
    renderInput();

    await sendFromComposer("first message");
    await waitFor(() => {
      expect(useChatStore.getState().inputHistory).toEqual(["first message"]);
    });
    expect(editor().value).toBe("");

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("first message");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBeUndefined();
  });

  it("browses newest to oldest, stashes the draft, and restores it on the way down", async () => {
    renderInput();

    await sendFromComposer("oldest");
    await sendFromComposer("middle");
    await sendFromComposer("newest");
    expect(useChatStore.getState().inputHistory).toEqual(["newest", "middle", "oldest"]);

    fireEvent.change(editor(), { target: { value: "unsent draft" } });

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newest");
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("middle");
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("oldest");

    expect(pressHistoryKey("ArrowUp")).toBe(true);
    expect(editor().value).toBe("oldest");

    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("middle");
    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("newest");
    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("unsent draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("unsent draft");

    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("unsent draft");
  });

  it("keeps a history recall visible after flushing typing and restores the flushed draft on ArrowDown", () => {
    useChatStore.setState({ inputHistory: ["older history"] });
    renderInput();

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "fresh draft" } });
    expect(useChatStore.getState().inputDrafts["__new__"]).toBeUndefined();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("older history");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("fresh draft");

    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("fresh draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("fresh draft");
    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("fresh draft");
  });

  it("ends history browsing when a failed-send restore is applied", async () => {
    useChatStore.setState({ inputHistory: ["recalled history"] });
    const onSend = vi.fn<ChatInputOnSend>(async () => true);
    const onRestoreDraftApplied = vi.fn();
    const { rerender } = renderInput({ onSend });

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("recalled history");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBeUndefined();

    rerender(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <ChatInput
          onSend={onSend}
          agentName="Multica"
          restoreDraftRequest={{ id: "restore-1", content: "restored failed send" }}
          onRestoreDraftApplied={onRestoreDraftApplied}
        />
      </I18nProvider>,
    );

    await waitFor(() => expect(editor().value).toBe("restored failed send"));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("restored failed send");
    expect(onRestoreDraftApplied).toHaveBeenCalledTimes(1);

    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("restored failed send");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("restored failed send");
  });

  it("keeps a failed-send restore pending when a recalled item has a pending edit", async () => {
    useChatStore.setState({ inputHistory: ["recalled history"] });
    const onSend = vi.fn<ChatInputOnSend>(async () => true);
    const onRestoreDraftApplied = vi.fn();
    const { rerender } = renderInput({ onSend });

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("recalled history");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBeUndefined();

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "recalled history edited" } });
    expect(useChatStore.getState().inputDrafts["__new__"]).toBeUndefined();

    rerender(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <ChatInput
          onSend={onSend}
          agentName="Multica"
          restoreDraftRequest={{ id: "restore-1", content: "restored failed send" }}
          onRestoreDraftApplied={onRestoreDraftApplied}
        />
      </I18nProvider>,
    );

    await act(async () => {
      await flush();
    });

    expect(editor().value).toBe("recalled history edited");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("recalled history edited");
    expect(onRestoreDraftApplied).not.toHaveBeenCalled();

    // Replaying the pending debounce callback must not overwrite the edit or
    // find that the restore was already consumed.
    const lateOnUpdate = editorProps.last?.onUpdate as ((md: string) => void) | undefined;
    act(() => {
      lateOnUpdate?.("recalled history edited");
    });
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("recalled history edited");
    expect(onRestoreDraftApplied).not.toHaveBeenCalled();
  });

  it("exits history browsing when the user edits the recalled text", async () => {
    useChatStore.setState({ inputHistory: ["newer", "older"] });
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newer");

    fireEvent.change(editor(), { target: { value: "newer, edited" } });

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newer");
    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("newer, edited");
  });

  it("shares the pool across sessions and resets browsing on a session switch", async () => {
    useChatStore.getState().setActiveSession("session-a");
    renderInput();

    await sendFromComposer("older");
    await sendFromComposer("newest");

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newest");
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("older");

    act(() => {
      useChatStore.getState().setActiveSession("session-b");
    });
    await waitFor(() => expect(editor().value).toBe(""));

    expect(useChatStore.getState().inputDrafts["session-a"]).toBeUndefined();
    expect(useChatStore.getState().inputDrafts["session-b"]).toBeUndefined();
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newest");
    expect(useChatStore.getState().inputDrafts["session-a"]).toBeUndefined();
    expect(useChatStore.getState().inputDrafts["session-b"]).toBeUndefined();
  });

  it("keeps an empty draft slot empty when switching sessions during history browsing", async () => {
    useChatStore.setState({
      inputDrafts: { __new__: "", "session-b": "B draft" },
      inputHistory: ["recalled history"],
    });
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("recalled history");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("");

    // Switching to another empty draft must replace the recalled document even
    // though the controlled draft value did not change.
    act(() => {
      useChatStore.getState().setActiveSession("session-a");
    });
    await waitFor(() => expect(editor().value).toBe(""));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("");
    expect(useChatStore.getState().inputDrafts["session-a"]).toBeUndefined();
    expect(sendButton()).toBeDisabled();

    act(() => {
      useChatStore.getState().setActiveSession("session-b");
    });
    await waitFor(() => expect(editor().value).toBe("B draft"));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("");
    expect(useChatStore.getState().inputDrafts["session-b"]).toBe("B draft");

    act(() => {
      useChatStore.getState().setActiveSession(null);
    });
    await waitFor(() => expect(editor().value).toBe(""));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("");
    expect(sendButton()).toBeDisabled();
  });

  it("isolates history browsing across a workspace switch on the same mounted composer", async () => {
    useChatStore.setState({
      inputDrafts: { __new__: "A unsent draft" },
      inputHistory: ["A history"],
    });
    chatStorage.values.set(
      "multica:chat:drafts:beta",
      JSON.stringify({ __new__: "B original draft" }),
    );
    chatStorage.values.set(
      `${INPUT_HISTORY_STORAGE_PREFIX}:beta`,
      JSON.stringify(["B history"]),
    );
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("A history");

    await act(async () => {
      setCurrentWorkspace("beta", "ws_b");
      await flush();
    });
    await waitFor(() => expect(editor().value).toBe("B original draft"));
    expect(useChatStore.getState().inputHistory).toEqual(["B history"]);

    // The previous workspace's stashed draft must not restore into this one.
    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("B original draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("B history");
    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("B original draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");
  });

  it("preserves an unedited draft across a workspace round trip while browsing history", async () => {
    const draftsA = JSON.stringify({ __new__: "A original draft" });
    const draftsB = JSON.stringify({ __new__: "B original draft" });
    chatStorage.values.set("multica:chat:drafts:acme", draftsA);
    chatStorage.values.set(
      `${INPUT_HISTORY_STORAGE_PREFIX}:acme`,
      JSON.stringify(["A history"]),
    );
    chatStorage.values.set("multica:chat:drafts:beta", draftsB);
    chatStorage.values.set(
      `${INPUT_HISTORY_STORAGE_PREFIX}:beta`,
      JSON.stringify(["B history"]),
    );
    useChatStore.setState({
      inputDrafts: { __new__: "A original draft" },
      inputHistory: ["A history"],
    });
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("A history");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("A original draft");
    expect(chatStorage.values.get("multica:chat:drafts:acme")).toBe(draftsA);

    await act(async () => {
      setCurrentWorkspace("beta", "ws_b");
      await flush();
    });
    await waitFor(() => expect(editor().value).toBe("B original draft"));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");
    expect(useChatStore.getState().inputHistory).toEqual(["B history"]);
    expect(chatStorage.values.get("multica:chat:drafts:acme")).toBe(draftsA);
    expect(chatStorage.values.get("multica:chat:drafts:beta")).toBe(draftsB);

    await act(async () => {
      setCurrentWorkspace("acme", "ws_a");
      await flush();
    });
    await waitFor(() => expect(editor().value).toBe("A original draft"));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("A original draft");
    expect(useChatStore.getState().inputHistory).toEqual(["A history"]);
    expect(chatStorage.values.get("multica:chat:drafts:acme")).toBe(draftsA);
    expect(chatStorage.values.get("multica:chat:drafts:beta")).toBe(draftsB);
    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("A original draft");
  });

  it("preserves an unedited draft across unmount and remount while browsing history", () => {
    useChatStore.setState({
      inputDrafts: { __new__: "original draft" },
      inputHistory: ["recalled history"],
    });
    const first = renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("recalled history");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("original draft");

    first.unmount();
    renderInput();

    expect(editor().value).toBe("original draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("original draft");
  });

  it("does not restore browsed drafts after logout cleanup", async () => {
    useChatStore.getState().setInputDraft("__new__", "private draft");
    chatStorage.values.set(
      `${INPUT_HISTORY_STORAGE_PREFIX}:acme`,
      JSON.stringify(["private history"]),
    );
    useChatStore.setState({ inputHistory: ["private history"] });
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("private history");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("private draft");

    const adapter = {
      getItem: (key: string) => chatStorage.values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        chatStorage.values.set(key, value);
      },
      removeItem: (key: string) => {
        chatStorage.values.delete(key);
      },
      keys: () => [...chatStorage.values.keys()],
    };

    await act(async () => {
      resetAllRegisteredDrafts();
      clearRegisteredWorkspaceDrafts(adapter, "acme");
      setCurrentWorkspace(null, null);
      await flush();
    });
    await waitFor(() => expect(editor().value).toBe(""));
    expect(useChatStore.getState().inputDrafts).toEqual({});
    expect(useChatStore.getState().inputHistory).toEqual([]);
    expect(chatStorage.values.has("multica:chat:drafts:acme")).toBe(false);
    expect(chatStorage.values.has(`${INPUT_HISTORY_STORAGE_PREFIX}:acme`)).toBe(false);

    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(pressHistoryKey("ArrowUp")).toBe(true);
    expect(editor().value).toBe("");
    expect(chatStorage.values.has("multica:chat:drafts:acme")).toBe(false);
    expect(chatStorage.values.has(`${INPUT_HISTORY_STORAGE_PREFIX}:acme`)).toBe(false);
  });

  it("does not flush a previous workspace's pending edit into the next workspace", async () => {
    useChatStore.setState({
      inputDrafts: { __new__: "A draft" },
      inputHistory: ["A history"],
    });
    chatStorage.values.set(
      "multica:chat:drafts:beta",
      JSON.stringify({ __new__: "B original draft" }),
    );
    chatStorage.values.set(
      `${INPUT_HISTORY_STORAGE_PREFIX}:beta`,
      JSON.stringify(["B history"]),
    );
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("A history");

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "A edited" } });
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("A draft");

    await act(async () => {
      setCurrentWorkspace("beta", "ws_b");
      await flush();
    });
    await waitFor(() => expect(editor().value).toBe("B original draft"));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");

    // The first browse in B must start from B's loaded draft, not A's edit.
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("B history");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");
    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("B original draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");
  });

  it("does not file a workspace's delayed edit into the next workspace while an upload pins the editor", async () => {
    useChatStore.setState({
      inputDrafts: { __new__: "A original draft" },
      inputHistory: ["A history"],
    });
    chatStorage.values.set(
      "multica:chat:drafts:beta",
      JSON.stringify({ __new__: "B original draft" }),
    );
    chatStorage.values.set(
      `${INPUT_HISTORY_STORAGE_PREFIX}:beta`,
      JSON.stringify(["B history"]),
    );
    renderInput();
    expect(editor().value).toBe("A original draft");

    setUploading(true);
    await act(async () => {
      setCurrentWorkspace("beta", "ws_b");
      await flush();
    });
    // B's draft cannot be adopted while the upload pins A's document.
    expect(editor().value).toBe("A original draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");

    // A debounce fired after the switch still references the loaded A document.
    const lateOnUpdate = editorProps.last?.onUpdate as ((md: string) => void) | undefined;
    act(() => {
      lateOnUpdate?.("A late edit");
    });
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");

    setUploading(false);
    await waitFor(() => expect(editor().value).toBe("B original draft"));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");
  });

  it("does not flush a late send's pending edit into the next workspace while an upload pins the editor", async () => {
    useChatStore.setState({ inputDrafts: { __new__: "A original draft" } });
    chatStorage.values.set(
      "multica:chat:drafts:beta",
      JSON.stringify({ __new__: "B original draft" }),
    );
    chatStorage.values.set(
      `${INPUT_HISTORY_STORAGE_PREFIX}:beta`,
      JSON.stringify(["B history"]),
    );
    let finishSend!: () => void;
    const onSend = vi.fn<ChatInputOnSend>((_content, _ids, commitInput) =>
      new Promise<boolean>((resolve) => {
        finishSend = () => {
          commitInput?.({ clearEditor: false });
          resolve(true);
        };
      }),
    );
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "sent from A" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    setUploading(true);
    await act(async () => {
      setCurrentWorkspace("beta", "ws_b");
      await flush();
    });
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "A late flush" } });

    await act(async () => {
      finishSend();
      await flush();
    });
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");
    expect(useChatStore.getState().inputHistory).toEqual(["B history"]);

    setUploading(false);
    await waitFor(() => expect(editor().value).toBe("B original draft"));
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("B original draft");
  });

  it("still flushes a pinned edit to its source session when only the session changes", async () => {
    useChatStore.getState().setActiveSession("session-a");
    useChatStore.setState({
      inputDrafts: { "session-a": "A base", "session-b": "B draft" },
    });
    renderInput();
    expect(editor().value).toBe("A base");

    setUploading(true);
    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "A pinned edit" } });

    act(() => {
      useChatStore.getState().setActiveSession("session-b");
    });
    expect(editor().value).toBe("A pinned edit");
    expect(useChatStore.getState().inputDrafts["session-a"]).toBe("A base");

    setUploading(false);
    await waitFor(() => expect(editor().value).toBe("B draft"));
    expect(useChatStore.getState().inputDrafts["session-a"]).toBe("A pinned edit");
    expect(useChatStore.getState().inputDrafts["session-b"]).toBe("B draft");
  });

  it("keeps a stable history snapshot when another send is accepted mid-browse", () => {
    useChatStore.setState({ inputHistory: ["newer", "older"] });
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newer");

    act(() => {
      useChatStore.getState().addInputHistory("brand new");
    });
    expect(useChatStore.getState().inputHistory).toEqual(["brand new", "newer", "older"]);

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("older");
    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("newer");
    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("");

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("brand new");
  });

  it("does not consume arrows when no history exists", () => {
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(true);
    expect(pressHistoryKey("ArrowDown")).toBe(true);

    fireEvent.change(editor(), { target: { value: "typing" } });
    expect(pressHistoryKey("ArrowUp")).toBe(true);
    expect(editor().value).toBe("typing");
  });

  it("does not consume arrows while the composer is disabled", () => {
    useChatStore.setState({ inputHistory: ["previous"] });
    renderInput({ disabled: true });

    expect(pressHistoryKey("ArrowUp")).toBe(true);
    expect(editor().value).toBe("");
  });

  it("records only the typed body when a page context mention is sent", async () => {
    const page = {
      id: "issue-1",
      label: "MUL-1",
      description: "Fix [the] cache",
      type: "issue" as const,
      group: "current" as const,
    };
    const onSend = vi.fn(async () => true);
    renderInput({ onSend, pageContext: page });

    fireEvent.keyDown(editor(), { key: "Tab" });
    expect(document.querySelector('[data-slot="chat-page-context"]')).not.toBeNull();

    await sendFromComposer("why is this slow?");
    expect(onSend).toHaveBeenCalledWith(
      "[MUL-1](mention://issue/issue-1)\n\nwhy is this slow?",
      undefined,
      expect.any(Function),
      [],
    );
    expect(useChatStore.getState().inputHistory).toEqual(["why is this slow?"]);
  });

  it("records only the typed body when saved annotations are sent", async () => {
    const key = "chat:session-1" as const;
    const annotation = {
      id: "ann-1",
      sourceCommentId: "msg-1",
      sourceActorName: "Multica",
      quote: "Use the cache.",
      note: "Why not the DB?",
      start: 0,
      prefix: "",
      suffix: "",
    };
    const slot = { draftKey: key, composer: undefined, editAnnotation: () => true };
    useChatStore.getState().setActiveSession("session-1");
    useCommentDraftStore.setState({ drafts: {} });
    useCommentDraftStore.getState().addAnnotation(key, annotation);

    const onSend = vi.fn<ChatInputOnSend>(async () => true);
    renderInput({ onSend, annotations: slot });

    await sendFromComposer("Also check retries");
    expect(onSend.mock.calls[0]![0]).toBe(composeAnnotatedReply("Also check retries", [annotation]));
    expect(useChatStore.getState().inputHistory).toEqual(["Also check retries"]);
  });

  it("does not record a rejected send", async () => {
    const onSend = vi.fn(async () => false);
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "retry me" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(sendButton());
      await Promise.resolve();
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    expect(useChatStore.getState().inputHistory).toEqual([]);
    expect(editor().value).toBe("retry me");
  });

  it("does not record a late send into a workspace switched to mid-flight", async () => {
    let resolveSend!: (accepted: boolean) => void;
    const onSend = vi.fn<ChatInputOnSend>(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "from acme" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    setCurrentWorkspace("beta", "ws_b");
    await act(async () => {
      await flush();
    });
    await act(async () => {
      resolveSend(true);
      await flush();
    });

    expect(useChatStore.getState().inputHistory).toEqual([]);
    expect(chatStorage.values.has(`${INPUT_HISTORY_STORAGE_PREFIX}:acme`)).toBe(false);
    expect(chatStorage.values.has(`${INPUT_HISTORY_STORAGE_PREFIX}:beta`)).toBe(false);
  });

  it("does not write a late send after logout, including the bare key", async () => {
    let resolveSend!: (accepted: boolean) => void;
    const onSend = vi.fn<ChatInputOnSend>(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "sent before logout" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    setCurrentWorkspace(null, null);
    await act(async () => {
      await flush();
    });
    await act(async () => {
      resolveSend(true);
      await flush();
    });

    expect(useChatStore.getState().inputHistory).toEqual([]);
    expect(
      [...chatStorage.values.keys()].filter((key) =>
        key.startsWith(INPUT_HISTORY_STORAGE_PREFIX),
      ),
    ).toEqual([]);
  });

  it("keeps an uploaded attachment when browsing history and restores it on ArrowDown", async () => {
    const attachment = makeAttachment("att-1");
    const draft = "see ![shot.png](/api/attachments/att-1/download)";
    useChatStore.setState({
      inputDrafts: { __new__: draft },
      inputDraftAttachments: { __new__: [attachmentToDraftUpload(attachment)] },
      inputHistory: ["earlier message"],
    });
    const onSend = vi.fn<ChatInputOnSend>(async () => true);
    renderInput({ onSend });

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("earlier message");
    expect(useChatStore.getState().inputDraftAttachments["__new__"]).toHaveLength(1);

    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe(draft);
    expect(useChatStore.getState().inputDraftAttachments["__new__"]).toHaveLength(1);

    await act(async () => {
      fireEvent.click(sendButton());
      await flush();
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(
      draft,
      ["att-1"],
      expect.any(Function),
      [expect.objectContaining({ id: "att-1" })],
    );
    expect(useChatStore.getState().inputDraftAttachments["__new__"]).toBeUndefined();
  });

  it("preserves an edit to a recalled item before the debounced onUpdate fires", () => {
    useChatStore.setState({ inputHistory: ["newer", "older"] });
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newer");

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "newer edited" } });
    expect(useChatStore.getState().inputDrafts["__new__"]).toBeUndefined();

    // The key is not consumed: the pending edit commits and browsing exits.
    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("newer edited");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("newer edited");

    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("newer edited");
  });

  it("disables send when a cleared recalled item is flushed by ArrowDown before onUpdate", () => {
    useChatStore.setState({ inputHistory: ["newer", "older"] });
    renderInput();

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newer");
    expect(sendButton()).not.toBeDisabled();

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "" } });
    expect(sendButton()).not.toBeDisabled();

    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("");
    expect(sendButton()).toBeDisabled();

    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(sendButton()).toBeDisabled();
  });

  it("exits history browsing when a rejected send flushes a pending edit to a recalled item", async () => {
    useChatStore.setState({ inputHistory: ["newer", "older"] });
    const onSend = vi.fn<ChatInputOnSend>(async () => false);
    renderInput({ onSend });

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newer");

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "newer edited" } });

    const submitFromShortcut = editorProps.last?.onSubmit as (() => Promise<void>) | undefined;
    await act(async () => {
      await submitFromShortcut?.();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0]).toBe("newer edited");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("newer edited");

    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("newer edited");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("newer edited");
    expect(useChatStore.getState().inputHistory).toEqual(["newer", "older"]);
  });

  it("exits history browsing when a late send flushes a pending edit to a recalled item", async () => {
    useChatStore.setState({ inputHistory: ["newer", "older"] });
    let finishSend!: () => void;
    const onSend = vi.fn<ChatInputOnSend>((_content, _ids, commitInput) =>
      new Promise<boolean>((resolve) => {
        finishSend = () => {
          commitInput?.();
          resolve(true);
        };
      }),
    );
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "old message" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newer");

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "newer edited" } });

    await act(async () => {
      finishSend();
      await flush();
    });
    expect(editor().value).toBe("newer edited");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("newer edited");

    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("newer edited");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("newer edited");
  });

  it("preserves a late edit matching the original stash when a recalled send completes", async () => {
    useChatStore.setState({ inputHistory: ["send it"] });
    let finishSend!: () => void;
    const onSend = vi.fn<ChatInputOnSend>((_content, _ids, commitInput) =>
      new Promise<boolean>((resolve) => {
        finishSend = () => {
          commitInput?.();
          resolve(true);
        };
      }),
    );
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "send it!" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("send it");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("send it!");

    await act(async () => {
      fireEvent.click(sendButton());
      await Promise.resolve();
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toBe("send it");

    editorState.deferUpdates = true;
    fireEvent.change(editor(), { target: { value: "send it!" } });

    await act(async () => {
      finishSend();
      await flush();
    });

    expect(editor().value).toBe("send it!");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("send it!");
    expect(useChatStore.getState().inputHistory).toEqual(["send it"]);
    expect(pressHistoryKey("ArrowDown")).toBe(true);
    expect(editor().value).toBe("send it!");
  });

  it("does not reset another session's history browsing when a late send completes", async () => {
    useChatStore.setState({ inputHistory: ["newest"] });
    useChatStore.getState().setActiveSession("session-a");

    let finishSend!: () => void;
    const onSend = vi.fn<ChatInputOnSend>((_content, _ids, commitInput) =>
      new Promise<boolean>((resolve) => {
        finishSend = () => {
          commitInput?.({ clearEditor: false });
          resolve(true);
        };
      }),
    );
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "slow from A" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    act(() => {
      useChatStore.getState().setActiveSession("session-b");
    });
    await waitFor(() => expect(editor().value).toBe(""));

    fireEvent.change(editor(), { target: { value: "B unsent draft" } });
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newest");

    await act(async () => {
      finishSend();
      await flush();
    });

    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("B unsent draft");
    expect(useChatStore.getState().inputDrafts["session-b"]).toBe("B unsent draft");
  });

  it("preserves a draft stashed after an earlier send started", async () => {
    useChatStore.setState({ inputHistory: ["old template"] });
    let finishSend!: () => void;
    const onSend = vi.fn<ChatInputOnSend>((_content, _ids, commitInput) =>
      new Promise<boolean>((resolve) => {
        finishSend = () => {
          commitInput?.();
          resolve(true);
        };
      }),
    );
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "old message" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    fireEvent.change(editor(), { target: { value: "new draft" } });
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("old template");

    await act(async () => {
      finishSend();
      await flush();
    });
    expect(editor().value).toBe("old template");

    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("new draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("new draft");
  });

  it("preserves a restored draft when a recalled history item finishes sending", async () => {
    useChatStore.setState({
      inputDrafts: { __new__: "original draft" },
      inputHistory: ["recalled history"],
    });
    let finishSend!: () => void;
    const onSend = vi.fn<ChatInputOnSend>((_content, _ids, commitInput) =>
      new Promise<boolean>((resolve) => {
        finishSend = () => {
          commitInput?.();
          resolve(true);
        };
      }),
    );
    renderInput({ onSend });

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("recalled history");
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toBe("recalled history");

    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe("original draft");

    await act(async () => {
      finishSend();
      await flush();
    });
    expect(editor().value).toBe("original draft");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("original draft");
    expect(useChatStore.getState().inputHistory).toEqual(["recalled history"]);
  });

  it("preserves a stashed draft and its attachment when a pending new-chat send opens its session", async () => {
    const attachment = makeAttachment("att-1");
    const newDraft = "follow-up ![shot.png](/api/attachments/att-1/download)";
    useChatStore.setState({ inputHistory: ["old template"] });
    let finishSend!: () => void;
    let sendCount = 0;
    const onSend = vi.fn<ChatInputOnSend>((_content, _ids, commitInput) => {
      sendCount += 1;
      if (sendCount > 1) {
        commitInput?.();
        return true;
      }
      return new Promise<boolean>((resolve) => {
        finishSend = () => {
          // The real owner selects the created session before committing the send.
          useChatStore.getState().setActiveSession("session-1");
          commitInput?.({ extraDraftKeys: ["session-1"], clearEditor: true });
          resolve(true);
        };
      });
    });
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "initial message" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    act(() => {
      useChatStore.getState().setInputDraftAttachments("__new__", [
        attachmentToDraftUpload(attachment),
      ]);
    });
    fireEvent.change(editor(), { target: { value: newDraft } });
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("old template");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe(newDraft);
    expect(useChatStore.getState().inputDraftAttachments["__new__"]).toHaveLength(1);

    await act(async () => {
      finishSend();
      await flush();
    });

    expect(useChatStore.getState().activeSessionId).toBe("session-1");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe(newDraft);
    expect(useChatStore.getState().inputDrafts["session-1"]).toBeUndefined();
    expect(
      useChatStore
        .getState()
        .inputDraftAttachments["__new__"]?.map((upload) =>
          upload.status === "uploaded" ? upload.attachment.id : null,
        ),
    ).toEqual(["att-1"]);
    await waitFor(() => expect(editor().value).toBe(""));

    act(() => {
      useChatStore.getState().setActiveSession(null);
    });
    await waitFor(() => expect(editor().value).toBe(newDraft));

    await act(async () => {
      fireEvent.click(sendButton());
      await flush();
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![1]).toEqual(["att-1"]);
  });

  it("keeps a stashed draft's attachments when a late send recalls the same body", async () => {
    const attachment = makeAttachment("att-1");
    const newDraft = "fresh draft ![shot.png](/api/attachments/att-1/download)";
    useChatStore.setState({ inputHistory: ["old message"] });

    let finishSend!: () => void;
    let sendCount = 0;
    const onSend = vi.fn<ChatInputOnSend>((_content, _ids, commitInput) => {
      sendCount += 1;
      if (sendCount > 1) {
        commitInput?.();
        return true;
      }
      return new Promise<boolean>((resolve) => {
        finishSend = () => {
          commitInput?.();
          resolve(true);
        };
      });
    });
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "old message" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    act(() => {
      useChatStore.getState().setInputDraftAttachments("__new__", [
        attachmentToDraftUpload(attachment),
      ]);
    });
    fireEvent.change(editor(), { target: { value: newDraft } });
    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("old message");
    expect(useChatStore.getState().inputDraftAttachments["__new__"]).toHaveLength(1);

    await act(async () => {
      finishSend();
      await flush();
    });
    expect(editor().value).toBe("old message");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe(newDraft);
    expect(useChatStore.getState().inputDraftAttachments["__new__"]).toHaveLength(1);

    expect(pressHistoryKey("ArrowDown")).toBe(false);
    expect(editor().value).toBe(newDraft);
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe(newDraft);
    expect(
      useChatStore
        .getState()
        .inputDraftAttachments["__new__"]?.map((upload) =>
          upload.status === "uploaded" ? upload.attachment.id : null,
        ),
    ).toEqual(["att-1"]);

    await act(async () => {
      fireEvent.click(sendButton());
      await flush();
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![1]).toEqual(["att-1"]);
  });

  it("records the submitted body when a second shortcut is blocked by single-flight", async () => {
    let finishSend!: (accepted: boolean) => void;
    const onSend = vi.fn<ChatInputOnSend>(
      () =>
        new Promise<boolean>((resolve) => {
          finishSend = resolve;
        }),
    );
    renderInput({ onSend });

    fireEvent.change(editor(), { target: { value: "first body" } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    fireEvent.change(editor(), { target: { value: "second body" } });
    const submitFromShortcut = editorProps.last?.onSubmit as (() => Promise<void>) | undefined;
    await act(async () => {
      await submitFromShortcut?.();
    });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishSend(true);
      await flush();
    });

    expect(useChatStore.getState().inputHistory).toEqual(["first body"]);
  });

  it("still clears an accepted send when history persistence hits a quota error", async () => {
    chatStorage.throwOnHistoryWrite = true;
    renderInput();

    await sendFromComposer("saved without persistence");

    expect(editor().value).toBe("");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBeUndefined();
    expect(useChatStore.getState().inputHistory).toEqual(["saved without persistence"]);
    expect(
      [...chatStorage.values.keys()].some((key) =>
        key.startsWith(INPUT_HISTORY_STORAGE_PREFIX),
      ),
    ).toBe(false);
  });

  it("still clears an accepted send when the history writer throws", async () => {
    const addInputHistory = useChatStore.getState().addInputHistory;
    useChatStore.setState({
      addInputHistory: () => {
        throw new Error("history writer failed");
      },
    });
    try {
      renderInput();
      await sendFromComposer("still cleared");
      expect(editor().value).toBe("");
      expect(useChatStore.getState().inputDrafts["__new__"]).toBeUndefined();
    } finally {
      useChatStore.setState({ addInputHistory });
    }
  });
});

describe("ChatInput history undo isolation (real editor)", () => {
  it("keeps an Up/Down history round trip out of undo so Undo reverts the last typed edit", async () => {
    useChatStore.setState({
      inputHistory: ["recalled message"],
      inputDrafts: { __new__: "base" },
    });
    const { dom, editor } = await mountRealComposer();
    expect(editor.getText()).toBe("base");

    await typeInRealEditor(editor, "!");
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!"));

    pressRealHistory(dom, "ArrowUp");
    await waitFor(() => expect(editor.getText()).toBe("recalled message"));

    pressRealHistory(dom, "ArrowDown");
    await waitFor(() => expect(editor.getText()).toBe("base!"));

    pressRealUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base"));
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base"));

    pressRealRedo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base!"));
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!"));
  });

  it("restores the exact draft document before reapplying undo after history browsing", async () => {
    useChatStore.setState({
      inputHistory: ["recalled message"],
      inputDrafts: { __new__: "base" },
    });
    const { dom, editor } = await mountRealComposer();
    expect(editor.getText()).toBe("base");

    await typeAtStartInRealEditor(editor, " ");
    expect(editor.getText()).toBe(" base");

    pressRealHistory(dom, "ArrowUp");
    await waitFor(() => expect(editor.getText()).toBe("recalled message"));

    pressRealHistory(dom, "ArrowDown");
    await waitFor(() => expect(editor.getText()).toBe(" base"));

    pressRealUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base"));
    expect(editor.getText()).not.toBe("ase");
    await waitForDebounce(200);
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base");
  });

  it("ignores Undo and Redo while a history preview is displayed", async () => {
    useChatStore.setState({
      inputHistory: ["recalled message"],
      inputDrafts: { __new__: "base" },
    });
    const { dom, editor } = await mountRealComposer();

    await typeInRealEditor(editor, "!");
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!"));

    pressRealHistory(dom, "ArrowUp");
    await waitFor(() => expect(editor.getText()).toBe("recalled message"));

    pressRealUndo(dom);
    await waitForDebounce(200);
    expect(editor.getText()).toBe("recalled message");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!");

    pressRealRedo(dom);
    await waitForDebounce(200);
    expect(editor.getText()).toBe("recalled message");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!");

    pressRealHistory(dom, "ArrowDown");
    await waitFor(() => expect(editor.getText()).toBe("base!"));
    pressRealUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base"));
  });

  it("keeps an undone draft's redo stack out of a history preview", async () => {
    useChatStore.setState({
      inputHistory: ["recalled message"],
      inputDrafts: { __new__: "base" },
    });
    const { dom, editor } = await mountRealComposer();

    await typeInRealEditor(editor, "!");
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!"));

    pressRealUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base"));
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base"));

    pressRealHistory(dom, "ArrowUp");
    await waitFor(() => expect(editor.getText()).toBe("recalled message"));

    pressRealRedo(dom);
    await waitForDebounce(200);
    expect(editor.getText()).toBe("recalled message");
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base");

    pressRealHistory(dom, "ArrowDown");
    await waitFor(() => expect(editor.getText()).toBe("base"));
    pressRealRedo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base!"));
    await waitFor(() => expect(useChatStore.getState().inputDrafts["__new__"]).toBe("base!"));
  });

  it("resets undo history when switching to a different draft with identical text", async () => {
    useChatStore.setState({
      activeSessionId: "session-a",
      inputDrafts: {
        "session-a": "first draft only",
        "session-b": "shared",
      },
    });
    const { dom, editor } = await mountRealComposer();
    expect(editor.getText()).toBe("first draft only");

    await replaceInRealEditor(editor, "shared");
    await waitFor(() => expect(useChatStore.getState().inputDrafts["session-a"]).toBe("shared"));

    await act(async () => {
      useChatStore.getState().setActiveSession("session-b");
      await flush();
    });
    await waitFor(() => expect(useChatStore.getState().activeSessionId).toBe("session-b"));
    expect(editor.getText()).toBe("shared");

    pressRealUndo(dom);
    await waitForDebounce(200);
    expect(editor.getText()).toBe("shared");
    expect(useChatStore.getState().inputDrafts["session-b"]).toBe("shared");
    expect(useChatStore.getState().inputDrafts["session-a"]).toBe("shared");
  });

  it("cannot undo a previous workspace's recalled document into the new workspace draft", async () => {
    useChatStore.setState({
      inputHistory: ["A recalled"],
      inputDrafts: { __new__: "A draft" },
    });
    const { dom, editor } = await mountRealComposer();
    expect(editor.getText()).toBe("A draft");

    pressRealHistory(dom, "ArrowUp");
    await waitFor(() => expect(editor.getText()).toBe("A recalled"));

    await act(async () => {
      setCurrentWorkspace("beta", "ws_b");
      await flush();
    });
    await waitFor(() => expect(editor.getText()).toBe(""));
    expect(useChatStore.getState().inputDrafts["__new__"] ?? "").toBe("");

    pressRealUndo(dom);
    await waitForDebounce(200);

    expect(editor.getText()).toBe("");
    expect(useChatStore.getState().inputDrafts["__new__"] ?? "").toBe("");

    await typeInRealEditor(editor, "B edit");
    pressRealUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe(""));
  });

  it("keeps external value sync undoable for a non-chat controlled editor", async () => {
    const onUpdate = vi.fn();
    const client = makeQueryClient();
    const renderEditor = (value: string) => (
      <QueryClientProvider client={client}>
        <I18nProvider locale="en" resources={TEST_RESOURCES}>
          <RealContentEditor value={value} onUpdate={onUpdate} debounceMs={10} />
        </I18nProvider>
      </QueryClientProvider>
    );
    const { container, rerender } = render(renderEditor("base"));
    const dom = await waitForEditorDom(container);
    const editor = dom.editor;
    expect(editor.getText()).toBe("base");

    await typeInRealEditor(editor, "!");
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    await waitForDebounce(550);

    rerender(renderEditor("external change"));
    await waitFor(() => expect(editor.getText()).toBe("external change"));

    pressRealUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base!"));
  });

  it("keeps default adoptContent undoable for a non-chat editor", async () => {
    const ref = createRef<ContentEditorRef>();
    const client = makeQueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <I18nProvider locale="en" resources={TEST_RESOURCES}>
          <RealContentEditor ref={ref} defaultValue="base" onUpdate={vi.fn()} debounceMs={10} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const dom = await waitForEditorDom(container);
    const editor = dom.editor;
    expect(editor.getText()).toBe("base");

    await typeInRealEditor(editor, "!");
    await waitForDebounce(550);

    act(() => {
      ref.current?.adoptContent("conflict recovery");
    });
    await waitFor(() => expect(editor.getText()).toBe("conflict recovery"));

    pressRealUndo(dom);
    await waitFor(() => expect(editor.getText()).toBe("base!"));
  });

  it("resets undo history when a history restore target no longer matches the stashed draft", async () => {
    const ref = createRef<ContentEditorRef>();
    const client = makeQueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <I18nProvider locale="en" resources={TEST_RESOURCES}>
          <RealContentEditor ref={ref} defaultValue="base" onUpdate={vi.fn()} debounceMs={10} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const dom = await waitForEditorDom(container);
    const editor = dom.editor;
    expect(editor.getText()).toBe("base");

    await typeInRealEditor(editor, "!");
    await waitForDebounce(150);

    act(() => {
      ref.current?.adoptContent("recalled message", { history: "preview" });
    });
    await waitFor(() => expect(editor.getText()).toBe("recalled message"));

    act(() => {
      ref.current?.adoptContent("different target", { history: "restore" });
    });
    await waitFor(() => expect(editor.getText()).toBe("different target"));

    pressRealUndo(dom);
    await waitForDebounce(200);
    expect(editor.getText()).toBe("different target");
  });
});
