import { fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import TiptapEditor from "@/components/TiptapEditor";

it.each([{ metaKey: true }, { ctrlKey: true }])(
  "leaves Enter with %o to the composer, and adds no line",
  async (modifier) => {
    const onUpdate = vi.fn();
    const onKeyDown = vi.fn();
    render(
      <div onKeyDown={onKeyDown}>
        <TiptapEditor content="<p>Hello</p>" onUpdate={onUpdate} />
      </div>,
    );
    const editor = await waitFor(() => {
      const found = document.querySelectorAll(".ProseMirror");
      expect(found.length).toBeGreaterThan(0);
      return found[found.length - 1];
    });
    const before = editor.innerHTML;
    fireEvent.keyDown(editor, { key: "Enter", keyCode: 13, ...modifier });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(editor.innerHTML).toBe(before);
    expect(onUpdate).not.toHaveBeenCalled();
  },
);
