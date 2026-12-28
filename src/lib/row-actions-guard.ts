const ACTIONS = ".gm-row-actions,.ol-row-hover";
const ROW = ".gm-row,.ol-row";

/**
 * A touch on a row brings up the row's buttons under the finger, and its click
 * would then land on one of them, for example "Delete". That click goes to the
 * row. A touch that starts on a button works at once. Returns the clean-up.
 */
export function guardRowActions(): () => void {
  let touched: Element | null = null;

  function onDown(event: PointerEvent) {
    touched =
      event.pointerType === "touch" && event.target instanceof Element
        ? event.target
        : null;
  }
  function onClick(event: MouseEvent) {
    const start = touched;
    touched = null;
    // 0: from the keyboard or from a script.
    if (!start || event.detail === 0 || !(event.target instanceof Element))
      return;
    const actions = event.target.closest(ACTIONS);
    if (!actions || actions.contains(start)) return;
    event.preventDefault();
    event.stopPropagation();
    actions.closest<HTMLElement>(ROW)?.click();
  }
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("click", onClick, true);
  return () => {
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("click", onClick, true);
  };
}
