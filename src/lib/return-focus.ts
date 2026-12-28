/**
 * The control last clicked or pressed, until the next key. A click does not
 * always move the focus to its button (never in Safari), so the focused
 * element alone does not say what opened a window.
 */
let pressed: Element | null = null;
const CONTROL =
  'button,a[href],input,select,textarea,summary,[role^="menuitem"],[role="button"],[role="option"],[tabindex="0"]';

if (typeof document !== "undefined") {
  document.addEventListener("keydown", () => (pressed = null), true);
  document.addEventListener(
    "click",
    (e) => {
      pressed = e.target instanceof Element ? e.target.closest(CONTROL) : null;
    },
    true,
  );
}

/** What opens the window that is about to show. */
export function findOpener(): Element | null {
  let opener = pressed?.isConnected ? pressed : document.activeElement;
  // An item goes away with its menu: the menu's own button stays.
  for (;;) {
    const menu = opener?.closest('[role="menu"]');
    const button = document.getElementById(
      menu?.getAttribute("aria-labelledby") ?? "",
    );
    if (!button || button === opener) return opener;
    opener = button;
  }
}

/**
 * After a window closed: gives the focus back to the element that opened it.
 * When that is gone or hidden: to a heading of the page, else to its content.
 * Does nothing when something else has the focus already.
 */
export function returnFocus(opener: Element | null): void {
  const lost = () =>
    !document.activeElement || document.activeElement === document.body;
  if (!lost()) return;
  if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  const others = ["main h1", "main h2", "#pt-main", "main"].flatMap((where) => [
    ...document.querySelectorAll<HTMLElement>(where),
  ]);
  for (const el of others) {
    // The browser refuses the focus to what is not shown: then the next one.
    if (!lost()) return;
    if (!el.hasAttribute("tabindex")) el.tabIndex = -1;
    el.focus({ preventScroll: true });
  }
}
