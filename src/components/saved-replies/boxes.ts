import type { Editor } from "@tiptap/react";
import { closeHistory } from "@tiptap/pm/history";
import { Fragment, Slice } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { insertIntoTextarea } from "./insert";

/** Where on screen to open the menu. */
export interface Anchor {
  left: number;
  top: number;
  bottom: number;
}

/** A place mail is written, as the saved replies menu sees it. */
export interface ReplyBox {
  /** Keys pressed inside it drive the open menu. */
  element: HTMLElement;
  isFocused(): boolean;
  /** The text before the cursor; null where `/` opens nothing. */
  before(): string | null;
  /** Where the character `length` before the cursor is. */
  anchor(length: number): Anchor;
  /** Replaces the `length` characters before the cursor, or the selection. */
  insert(text: string, length: number): void;
}

export function textareaBox(el: HTMLTextAreaElement): ReplyBox {
  return {
    element: el,
    isFocused: () => document.activeElement === el,
    before: () =>
      el.selectionStart === el.selectionEnd
        ? el.value.slice(0, el.selectionStart)
        : null,
    // The box is a few lines high: the menu goes next to it as a whole.
    anchor: () => el.getBoundingClientRect(),
    insert: (text, length) =>
      insertIntoTextarea(el, el.selectionStart - length, el.selectionEnd, text),
  };
}

export function editorBox(editor: Editor): ReplyBox {
  const { view } = editor;
  return {
    element: view.dom,
    isFocused: () => view.hasFocus(),
    before() {
      const { empty, $from } = view.state.selection;
      const { parent } = $from;
      if (!empty || !parent.isTextblock || parent.type.spec.code) return null;
      if ($from.marks().some((mark) => mark.type.spec.code)) return null;
      return parent.textBetween(0, $from.parentOffset, undefined, (leaf) =>
        leaf.type.name === "hardBreak" ? "\n" : "\ufffc",
      );
    },
    anchor(length) {
      try {
        return view.coordsAtPos(view.state.selection.from - length);
      } catch {
        return view.dom.getBoundingClientRect();
      }
    },
    // Text only, never parsed as HTML: a customer chooses their own name.
    // Its own Undo step, kept apart from what is typed before and after.
    insert(text, length) {
      view.focus();
      const { selection, schema, tr } = view.state;
      const from = selection.from - length;
      const { to } = selection;
      if (selection.$from.parent.type.spec.code) {
        tr.insertText(text, from, to);
      } else {
        const lines = text
          .split("\n")
          .map((line) =>
            schema.nodes.paragraph.create(
              null,
              line ? schema.text(line) : null,
            ),
          );
        tr.replace(from, to, new Slice(Fragment.from(lines), 1, 1));
      }
      tr.setSelection(
        TextSelection.near(tr.doc.resolve(tr.mapping.map(to)), -1),
      );
      view.dispatch(closeHistory(tr).scrollIntoView());
      view.dispatch(closeHistory(view.state.tr));
    },
  };
}
