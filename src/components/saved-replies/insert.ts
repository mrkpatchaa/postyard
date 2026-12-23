/**
 * Replaces `from`–`to` of a text box as if it had been typed, so the
 * browser's own Undo takes it out again. `execCommand` is deprecated but is
 * the only way to do that; without it the text goes in and React is told.
 */
export function insertIntoTextarea(
  el: HTMLTextAreaElement,
  from: number,
  to: number,
  text: string,
): void {
  el.focus();
  el.setSelectionRange(from, to);
  if (document.execCommand?.("insertText", false, text)) return;
  el.setRangeText(text, from, to, "end");
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
