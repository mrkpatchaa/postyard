/** How long a row that moved up under the pointer ignores clicks. */
const BLOCK_MS = 500;

/**
 * Archive, trash and snooze take a row out of the list, and the next row
 * moves up under the pointer: the second click of a double click would act on
 * that other conversation. `arm()` when a row leaves the list; the rows ignore
 * clicks while `blocked()`.
 */
export function createRowClickGuard() {
  let until = -Infinity;
  const blocked = () => performance.now() < until;
  return {
    arm: () => {
      until = performance.now() + BLOCK_MS;
    },
    blocked,
    /** For the element around the rows. A key press has `detail` 0. */
    onClickCapture: (e: {
      detail: number;
      preventDefault: () => void;
      stopPropagation: () => void;
    }) => {
      if (e.detail === 0 || !blocked()) return;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}

export type RowClickGuard = ReturnType<typeof createRowClickGuard>;
