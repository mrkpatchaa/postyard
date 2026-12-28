import { findOpener, returnFocus } from "@/lib/return-focus";

/** Whether a modal dialog or menu keeps the pointer off everything else. */
export function pageIsBlocked(): boolean {
  return document.body.style.pointerEvents === "none";
}

/** Whether a new message, a reply or a mail is open in a tray (`Tray.tsx`). */
export function trayIsOpen(): boolean {
  return document.querySelector(".tray-content") !== null;
}

/**
 * While the agent panel lies over the page: what is behind it cannot be
 * reached and Escape closes the panel. A window that opens later (a new
 * message, a dialog) comes above the panel and works as usual. Returns the
 * function that gives the page back; `closed` says whether the panel is gone,
 * and not only beside the page again on a wider screen.
 */
export function coverPage(
  root: HTMLElement,
  onEscape: () => void,
): (closed: boolean) => void {
  const opener = findOpener();
  const covered: Element[] = [];
  for (
    let el: Element = root;
    el.parentElement && el !== document.body;
    el = el.parentElement
  ) {
    for (const other of el.parentElement.children) {
      // Notices stay: the panel's own errors are shown there.
      if (other === el || other.matches("[inert],[aria-live],script,style"))
        continue;
      other.setAttribute("inert", "");
      other.setAttribute("data-covered", "");
      covered.push(other);
    }
  }
  if (!root.contains(document.activeElement)) {
    root.querySelector<HTMLElement>("[data-agent-panel]")?.focus();
  }

  // Before the listeners of the page and of an older window below the panel.
  function onKey(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.isComposing) return;
    const { target } = event;
    if (target !== document.body && !root.contains(target as Node)) return;
    event.preventDefault();
    event.stopPropagation();
    onEscape();
  }
  window.addEventListener("keydown", onKey, true);

  return (closed) => {
    window.removeEventListener("keydown", onKey, true);
    for (const el of covered) {
      el.removeAttribute("inert");
      el.removeAttribute("data-covered");
    }
    if (!closed) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && root.contains(active)) active.blur();
    returnFocus(opener);
  };
}
