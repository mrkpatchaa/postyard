import { useState } from "react";

/**
 * The Undo of the last action of a list, for `z`. Every action takes the place
 * of the one before when it starts: with `arm`, or with `clear` when it has no
 * Undo.
 */
export function useLastUndo() {
  const [last] = useState(() => {
    let current: (() => void) | null = null;
    return {
      /**
       * `run` can wait for the action's answer. What this returns is for the
       * action's own button: whichever of the two is used first runs it, once.
       */
      arm(run: () => void): () => void {
        let used = false;
        const undo = () => {
          if (used) return;
          used = true;
          last.drop(undo);
          run();
        };
        current = undo;
        return undo;
      },
      /** That action has nothing to undo after all. A later one's stays. */
      drop(undo: (() => void) | null) {
        if (current === undo) current = null;
      },
      clear() {
        current = null;
      },
      /** False when there is nothing to undo. */
      run(): boolean {
        const undo = current;
        undo?.();
        return !!undo;
      },
    };
  });
  return last;
}

/** The button of a toast that undoes its own action. */
export const undoButton = (undo: () => void) => ({
  label: "Undo",
  onClick: (dismiss: () => void) => {
    dismiss();
    undo();
  },
});
