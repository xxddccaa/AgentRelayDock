import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension, type AnyExtension, type Content } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { FileCardSchema } from "../schema/file-card";
import { ImageSchema } from "../schema/image";
import {
  createInputHistoryShortcutExtension,
  type InputHistoryDirection,
  type InputHistoryKeyHandler,
  type InputHistoryKeyInfo,
} from "./input-history-shortcut";

function event(
  key: string,
  modifiers: Partial<Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat" | "isComposing">> = {},
): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
}

function press(editor: Editor, keyboardEvent: KeyboardEvent): boolean {
  let handled = false;
  editor.view.someProp("handleKeyDown", (handler) => {
    if (!handler(editor.view, keyboardEvent)) return false;
    handled = true;
    return true;
  });
  return handled;
}

const editors: Editor[] = [];

function makeEditor(
  content: Content,
  onHistoryKey?: InputHistoryKeyHandler,
  extraExtensions: AnyExtension[] = [],
) {
  const onHistoryKeyRef = { current: onHistoryKey };
  const editor = new Editor({
    element: document.createElement("div"),
    content: "",
    extensions: [
      StarterKit,
      Markdown,
      ImageSchema,
      FileCardSchema,
      createInputHistoryShortcutExtension(onHistoryKeyRef),
      ...extraExtensions,
    ],
  });
  if (typeof content === "string") {
    editor.commands.setContent(content, { contentType: "markdown" });
  } else {
    editor.commands.setContent(content);
  }
  editors.push(editor);
  return editor;
}

function blockPos(editor: Editor, blockIndex: number, atEnd: boolean): number {
  let found = -1;
  let current = 0;
  editor.state.doc.forEach((node, pos) => {
    if (current === blockIndex) found = atEnd ? pos + node.nodeSize - 1 : pos + 1;
    current += 1;
  });
  return found;
}

function textblockPos(editor: Editor, blockIndex: number, atEnd: boolean): number {
  let found = -1;
  let current = 0;
  editor.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (current === blockIndex) found = atEnd ? pos + node.nodeSize - 1 : pos + 1;
    current += 1;
    return false;
  });
  return found;
}

function historyHandler(
  calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }>,
): InputHistoryKeyHandler {
  return (direction, info) => {
    calls.push({ direction, info });
    return direction === "prev" ? info.isEmpty || info.atStart : info.isEmpty || info.atEnd;
  };
}

function recordingHandler(
  calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }>,
): InputHistoryKeyHandler {
  return (direction, info) => {
    calls.push({ direction, info });
    return false;
  };
}

afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
});

describe("input history shortcut extension", () => {
  it("registers at priority 100, below the suggestion pickers", () => {
    const extension = createInputHistoryShortcutExtension({ current: undefined });
    expect(extension.config.priority).toBe(100);
  });

  it("reports first-line and last-line edges on a multi-paragraph document", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor("one\n\ntwo\n\nthree", historyHandler(calls));

    editor.commands.setTextSelection(blockPos(editor, 0, false));
    const up = event("ArrowUp");
    expect(press(editor, up)).toBe(true);
    expect(up.defaultPrevented).toBe(true);
    expect(calls.at(-1)).toEqual({
      direction: "prev",
      info: { isEmpty: false, atStart: true, atEnd: false },
    });

    editor.commands.setTextSelection(blockPos(editor, 2, true));
    const down = event("ArrowDown");
    expect(press(editor, down)).toBe(true);
    expect(down.defaultPrevented).toBe(true);
    expect(calls.at(-1)).toEqual({
      direction: "next",
      info: { isEmpty: false, atStart: false, atEnd: true },
    });
  });

  it("does not intercept arrows in the middle of a multi-paragraph document", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor("one\n\ntwo\n\nthree", historyHandler(calls));

    editor.commands.setTextSelection(blockPos(editor, 1, false));
    const up = event("ArrowUp");
    expect(press(editor, up)).toBe(false);
    expect(up.defaultPrevented).toBe(false);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: false, atEnd: false });

    editor.commands.setTextSelection(blockPos(editor, 1, true));
    const down = event("ArrowDown");
    expect(press(editor, down)).toBe(false);
    expect(down.defaultPrevented).toBe(false);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: false, atEnd: false });
  });

  it("does not treat a middle list item as a document boundary", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor(
      {
        type: "doc",
        content: [{
          type: "bulletList",
          content: ["one", "two", "three"].map((text) => ({
            type: "listItem",
            content: [{ type: "paragraph", content: [{ type: "text", text }] }],
          })),
        }],
      },
      historyHandler(calls),
    );

    editor.commands.setTextSelection(textblockPos(editor, 1, false));
    const up = event("ArrowUp");
    expect(press(editor, up)).toBe(false);
    expect(up.defaultPrevented).toBe(false);
    expect(calls.at(-1)).toEqual({
      direction: "prev",
      info: { isEmpty: false, atStart: false, atEnd: false },
    });

    editor.commands.setTextSelection(textblockPos(editor, 1, true));
    const down = event("ArrowDown");
    expect(press(editor, down)).toBe(false);
    expect(down.defaultPrevented).toBe(false);
    expect(calls.at(-1)).toEqual({
      direction: "next",
      info: { isEmpty: false, atStart: false, atEnd: false },
    });

    editor.commands.setTextSelection(textblockPos(editor, 0, false));
    expect(press(editor, event("ArrowUp"))).toBe(true);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: true, atEnd: false });

    // Even at the last list row, the trailing editable paragraph comes later.
    editor.commands.setTextSelection(textblockPos(editor, 2, true));
    expect(press(editor, event("ArrowDown"))).toBe(false);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: false, atEnd: false });

    editor.commands.setTextSelection(textblockPos(editor, 3, true));
    expect(press(editor, event("ArrowDown"))).toBe(true);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: false, atEnd: true });
  });

  it("uses endOfTextblock for line edges inside one text block", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor(
      {
        type: "doc",
        content: [{
          type: "paragraph",
          content: [
            { type: "text", text: "line one" },
            { type: "hardBreak" },
            { type: "text", text: "line two" },
          ],
        }],
      },
      historyHandler(calls),
    );
    const endOfTextblock = vi.spyOn(editor.view, "endOfTextblock");

    endOfTextblock.mockImplementation((direction) => direction === "up");
    editor.commands.setTextSelection(1);
    expect(press(editor, event("ArrowUp"))).toBe(true);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: true, atEnd: false });

    endOfTextblock.mockImplementation((direction) => direction === "down");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(press(editor, event("ArrowDown"))).toBe(true);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: false, atEnd: true });
  });

  it("does not intercept arrows on a middle line of one text block", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor(
      {
        type: "doc",
        content: [{
          type: "paragraph",
          content: [
            { type: "text", text: "line one" },
            { type: "hardBreak" },
            { type: "text", text: "line two" },
            { type: "hardBreak" },
            { type: "text", text: "line three" },
          ],
        }],
      },
      historyHandler(calls),
    );
    vi.spyOn(editor.view, "endOfTextblock").mockReturnValue(false);

    editor.commands.setTextSelection(1);
    const up = event("ArrowUp");
    expect(press(editor, up)).toBe(false);
    expect(up.defaultPrevented).toBe(false);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: false, atEnd: false });
  });

  it("falls back to document selection boundaries when endOfTextblock throws", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor("first\n\nmiddle\n\nlast", historyHandler(calls));
    vi.spyOn(editor.view, "endOfTextblock").mockImplementation(() => {
      throw new Error("layout unavailable");
    });

    editor.commands.setTextSelection(blockPos(editor, 0, false));
    expect(press(editor, event("ArrowUp"))).toBe(true);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: true, atEnd: false });

    editor.commands.setTextSelection(blockPos(editor, 2, true));
    expect(press(editor, event("ArrowDown"))).toBe(true);
    expect(calls.at(-1)?.info).toEqual({ isEmpty: false, atStart: false, atEnd: true });
  });

  it("yields arrows to higher-priority mention and slash pickers", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    let pickerCalls = 0;
    const picker = Extension.create({
      name: "testHistoryPicker",
      priority: 101,
      addProseMirrorPlugins() {
        return [new Plugin({
          props: {
            handleKeyDown: (_view, keyboardEvent) => {
              if (keyboardEvent.key !== "ArrowUp" && keyboardEvent.key !== "ArrowDown") return false;
              pickerCalls += 1;
              return true;
            },
          },
        })];
      },
    });
    const editor = makeEditor("hello", historyHandler(calls), [picker]);
    editor.commands.setTextSelection(1);

    expect(press(editor, event("ArrowUp"))).toBe(true);
    expect(press(editor, event("ArrowDown"))).toBe(true);
    expect(pickerCalls).toBe(2);
    expect(calls).toEqual([]);
  });

  it("ignores modified, repeated, composing, and IME-commit arrows", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor("hello", historyHandler(calls));
    editor.commands.setTextSelection(1);

    const safariImeCommit = event("ArrowDown");
    Object.defineProperty(safariImeCommit, "keyCode", { value: 229 });
    const blocked = [
      event("ArrowUp", { altKey: true }),
      event("ArrowUp", { metaKey: true }),
      event("ArrowUp", { ctrlKey: true }),
      event("ArrowUp", { shiftKey: true }),
      event("ArrowDown", { shiftKey: true }),
      event("ArrowUp", { repeat: true }),
      event("ArrowUp", { isComposing: true }),
      safariImeCommit,
    ];

    for (const keyboardEvent of blocked) {
      expect(press(editor, keyboardEvent)).toBe(false);
      expect(keyboardEvent.defaultPrevented).toBe(false);
    }

    const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
    expect(press(editor, event("ArrowUp"))).toBe(false);
    composing.mockRestore();
    expect(calls).toEqual([]);
  });

  it("ignores arrows while the selection is not empty", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor("hello world", historyHandler(calls));
    editor.commands.setTextSelection({ from: 1, to: 6 });

    const up = event("ArrowUp");
    expect(press(editor, up)).toBe(false);
    expect(up.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
  });

  it("leaves native arrow behavior untouched without a handler", () => {
    const editor = makeEditor("hello");
    editor.commands.setTextSelection(1);

    const up = event("ArrowUp");
    expect(press(editor, up)).toBe(false);
    expect(up.defaultPrevented).toBe(false);
  });

  it("marks an empty document as empty on both edges", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor("", historyHandler(calls));

    const up = event("ArrowUp");
    expect(press(editor, up)).toBe(true);
    expect(up.defaultPrevented).toBe(true);
    expect(calls.at(-1)).toEqual({
      direction: "prev",
      info: { isEmpty: true, atStart: true, atEnd: true },
    });

    const down = event("ArrowDown");
    expect(press(editor, down)).toBe(true);
    expect(calls.at(-1)).toEqual({
      direction: "next",
      info: { isEmpty: true, atStart: true, atEnd: true },
    });
  });

  it("does not treat a document with attachment nodes as empty", () => {
    const calls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const editor = makeEditor(
      {
        type: "doc",
        content: [
          { type: "paragraph" },
          { type: "image", attrs: { src: "https://cdn.example/a.png", alt: "a" } },
        ],
      },
      recordingHandler(calls),
    );
    editor.commands.setTextSelection(blockPos(editor, 0, false));

    expect(press(editor, event("ArrowUp"))).toBe(false);
    expect(calls.at(-1)?.info.isEmpty).toBe(false);

    const uploadingCardCalls: Array<{ direction: InputHistoryDirection; info: InputHistoryKeyInfo }> = [];
    const cardEditor = makeEditor(
      {
        type: "doc",
        content: [
          { type: "paragraph" },
          { type: "fileCard", attrs: { filename: "a.pdf", href: "", uploading: true } },
        ],
      },
      recordingHandler(uploadingCardCalls),
    );
    cardEditor.commands.setTextSelection(blockPos(cardEditor, 0, false));

    expect(press(cardEditor, event("ArrowUp"))).toBe(false);
    expect(uploadingCardCalls.at(-1)?.info.isEmpty).toBe(false);
  });
});
