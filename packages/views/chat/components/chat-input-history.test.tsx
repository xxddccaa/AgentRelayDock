import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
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

vi.mock("../../editor", async () => ({
  ...(await vi.importActual<typeof import("../../editor/use-upload-gate")>(
    "../../editor/use-upload-gate",
  )),
  ...(await vi.importActual<typeof import("../../editor/use-composer-submit")>(
    "../../editor/use-composer-submit",
  )),
  useFileDropZone: () => ({ isDragOver: false, dropZoneProps: { "data-testid": "drop-zone" } }),
  FileDropOverlay: () => null,
  ContentEditor: forwardRef(function MockContentEditor(
    props: {
      value?: string;
      defaultValue?: string;
      onUpdate?: (md: string) => void;
      placeholder?: string;
      onHistoryKey?: (
        direction: "prev" | "next",
        info: { isEmpty: boolean; atStart: boolean; atEnd: boolean },
      ) => boolean;
    },
    ref: React.Ref<unknown>,
  ) {
    const { value, defaultValue, onUpdate, placeholder, onHistoryKey } = props;
    editorProps.last = props as unknown as Record<string, unknown>;
    const initial = value ?? defaultValue ?? "";
    const textRef = useRef(initial);
    const [text, setTextState] = useState(initial);
    const lastValueRef = useRef(value);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    const setText = (next: string) => {
      textRef.current = next;
      lastValueRef.current = next;
      setTextState(next);
    };

    useEffect(() => {
      if (value !== undefined && value !== lastValueRef.current) {
        lastValueRef.current = value;
        textRef.current = value;
        setTextState(value);
      }
    }, [value]);

    useImperativeHandle(ref, () => ({
      getMarkdown: () => textRef.current,
      clearContent: () => {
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
      hasActiveUploads: () => false,
      flushPendingUpdate: () => null,
      adoptContent: (markdown: string) => {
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
  }),
}));

vi.mock("@multica/core/chat", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/chat")>("@multica/core/chat");
  const values = new Map<string, string>();
  const store = actual.createChatStore({
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
      removeItem: (key) => {
        values.delete(key);
      },
    },
  });
  return { ...actual, useChatStore: store };
});

import { ChatInput } from "./chat-input";
import { useChatStore } from "@multica/core/chat";
import { useCommentDraftStore } from "@multica/core/issues/stores";
import { composeAnnotatedReply } from "@multica/core/drafts/reply-annotation";

const TEST_RESOURCES = {
  en: { common: enCommon, chat: enChat, editor: enEditor, issues: enIssues },
};

beforeEach(() => {
  editorProps.last = null;
  editorState.cleared = 0;
  editorState.focused = 0;
  editorState.adopted = [];
  useChatStore.setState({
    activeSessionId: null,
    selectedAgentId: "agent-1",
    inputDrafts: {},
    inputDraftAttachments: {},
    inputHistory: [],
  });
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

async function sendFromComposer(text: string) {
  fireEvent.change(editor(), { target: { value: text } });
  await waitFor(() => expect(sendButton()).not.toBeDisabled());
  await act(async () => {
    fireEvent.click(sendButton());
    await Promise.resolve();
  });
  await waitFor(() => expect(editor().value).toBe(""));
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
    expect(useChatStore.getState().inputDrafts["__new__"]).toBe("first message");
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

    expect(pressHistoryKey("ArrowUp")).toBe(false);
    expect(editor().value).toBe("newest");
    expect(useChatStore.getState().inputDrafts["session-a"]).toBe("older");
    expect(useChatStore.getState().inputDrafts["session-b"]).toBe("newest");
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

    const onSend = vi.fn(async () => true);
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
});
