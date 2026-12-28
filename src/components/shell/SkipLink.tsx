/** The first stop of Tab: jumps over the menus to the element `pt-main`. */
export default function SkipLink() {
  return (
    <a
      href="#pt-main"
      className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-[70] focus:rounded-md focus:bg-card focus:px-3 focus:py-2 focus:text-text-primary"
    >
      Skip to content
    </a>
  );
}
