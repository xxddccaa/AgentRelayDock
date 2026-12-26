import type { RefObject } from "react";
import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { isImeComposing } from "@multica/core/utils";

export type InputHistoryDirection = "prev" | "next";

export interface InputHistoryKeyInfo {
  isEmpty: boolean;
  atStart: boolean;
  atEnd: boolean;
}

export type InputHistoryKeyHandler = (
  direction: InputHistoryDirection,
  info: InputHistoryKeyInfo,
) => boolean;

function hasAttachmentContent(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.attrs.uploading === true) {
      found = true;
      return false;
    }
    if (node.type.name === "image" && Boolean(node.attrs.src)) {
      found = true;
      return false;
    }
    if (node.type.name === "fileCard" && Boolean(node.attrs.filename || node.attrs.href)) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function isEmptyDocument(doc: ProseMirrorNode): boolean {
  return doc.textContent.trim().length === 0 && !hasAttachmentContent(doc);
}

function topLevelBlockIndex(doc: ProseMirrorNode, pos: number): number {
  const $pos = doc.resolve(pos);
  if ($pos.depth > 0) return $pos.index(0);
  let index = 0;
  let found = 0;
  doc.forEach((node, offset) => {
    if (pos >= offset && pos <= offset + node.nodeSize) found = index;
    index += 1;
  });
  return found;
}

function isAtBlockEdge(view: EditorView, doc: ProseMirrorNode, edge: "up" | "down"): boolean {
  const selection = view.state.selection;
  const pos = edge === "up" ? selection.from : selection.to;
  const blockIndex = topLevelBlockIndex(doc, pos);
  const edgeIndex = edge === "up" ? 0 : doc.childCount - 1;
  if (blockIndex !== edgeIndex) return false;
  try {
    return view.endOfTextblock(edge);
  } catch {
    return edge === "up"
      ? selection.from <= TextSelection.atStart(doc).from
      : selection.to >= TextSelection.atEnd(doc).to;
  }
}

function historyKeyInfo(view: EditorView): InputHistoryKeyInfo {
  const { doc } = view.state;
  const isEmpty = isEmptyDocument(doc);
  if (isEmpty) return { isEmpty, atStart: true, atEnd: true };
  return {
    isEmpty,
    atStart: isAtBlockEdge(view, doc, "up"),
    atEnd: isAtBlockEdge(view, doc, "down"),
  };
}

export function createInputHistoryShortcutExtension(
  onHistoryKeyRef: RefObject<InputHistoryKeyHandler | undefined>,
) {
  return Extension.create({
    name: "inputHistoryShortcut",
    // Below the @/ slash pickers (101) so an open menu keeps ArrowUp/ArrowDown;
    // same tier as the default keymap, placed late so it runs before it.
    priority: 100,
    addProseMirrorPlugins() {
      return [
        new Plugin({
          props: {
            handleKeyDown(view, event) {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return false;
              if (
                event.altKey ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.repeat ||
                view.composing ||
                isImeComposing(event)
              ) {
                return false;
              }
              if (!view.state.selection.empty) return false;
              const onHistoryKey = onHistoryKeyRef.current;
              if (!onHistoryKey) return false;
              const direction: InputHistoryDirection = event.key === "ArrowUp" ? "prev" : "next";
              if (!onHistoryKey(direction, historyKeyInfo(view))) return false;
              event.preventDefault();
              return true;
            },
          },
        }),
      ];
    },
  });
}
